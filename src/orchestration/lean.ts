import { execFile } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { Orchestrator } from './router';

/**
 * Lean is the shared ground truth: whichever lab wrote a proof, the Lean
 * compiler decides whether it holds, so results compare fairly across providers.
 */

export interface LeanCheck {
	passed: boolean;
	output: string;
}

export interface LeanOptions {
	/** The lean executable; defaults to "lean" on PATH. */
	leanPath?: string;
	timeoutMs?: number;
}

export function checkLean(source: string, opts: LeanOptions = {}): Promise<LeanCheck> {
	const dir = mkdtempSync(join(tmpdir(), 'clean-lean-'));
	const file = join(dir, 'Check.lean');
	writeFileSync(file, source);
	return new Promise(resolve => {
		execFile(opts.leanPath ?? 'lean', [file], { timeout: opts.timeoutMs ?? 60_000 }, (err, stdout, stderr) => {
			rmSync(dir, { recursive: true, force: true });
			const output = `${stdout}${stderr}`.trim();
			// Lean only warns about sorry, so treat that warning as a failure.
			const passed = !err && !/declaration uses 'sorry'/.test(output);
			resolve({ passed, output });
		});
	});
}

/** The text of each theorem statement, up to its ":=", with whitespace collapsed. */
export function statements(source: string): string[] {
	const re = /^(?:theorem|lemma)\s[\s\S]*?:=/gm;
	return (source.match(re) ?? []).map(s => s.replace(/\s+/g, ' ').trim());
}

/** Pull Lean code out of a model reply: the last ```lean block, or the whole reply. */
export function extractLean(reply: string): string {
	const blocks = [...reply.matchAll(/```(?:lean4?|)\s*\n([\s\S]*?)```/g)];
	return (blocks.length ? blocks[blocks.length - 1][1] : reply).trim() + '\n';
}

/** Reject answers that change the statements or add axioms or sorry before compiling. */
export function screenAnswer(problem: string, answer: string): string | undefined {
	const want = statements(problem);
	const got = new Set(statements(answer));
	const changed = want.find(s => !got.has(s));
	if (changed) {
		return `statement changed or missing: ${changed}`;
	}
	if (/\bsorry\b/.test(answer)) {
		return 'answer still contains sorry';
	}
	if (/^\s*axiom\s/m.test(answer)) {
		return 'answer adds an axiom';
	}
	return undefined;
}

export interface RegressionRow {
	modelId: string;
	problem: string;
	passed: boolean;
	costUsd: number;
	detail: string;
}

/** Run every problem in `dir` against every model id and verify each answer with Lean. */
export async function runRegression(
	orchestrator: Orchestrator,
	modelIds: string[],
	dir: string,
	opts: LeanOptions = {},
): Promise<RegressionRow[]> {
	const problems = readdirSync(dir).filter(f => f.endsWith('.lean')).sort();
	const rows: RegressionRow[] = [];
	for (const modelId of modelIds) {
		for (const file of problems) {
			const problem = readFileSync(join(dir, file), 'utf8');
			const name = basename(file, '.lean');
			try {
				const res = await orchestrator.complete(
					modelId,
					{
						system: 'You are a Lean 4 prover. Use core Lean 4 only (no Mathlib).',
						messages: [{
							role: 'user',
							content: 'Replace every `sorry` in this Lean 4 file with a proof. Do not change any statement and do not add axioms. Reply with the complete file in one ```lean code block.\n\n```lean\n' + problem + '```',
						}],
						effort: 'low',
						maxOutputTokens: 8000,
					},
					`regression/${name}`,
				);
				const answer = extractLean(res.text);
				const rejected = screenAnswer(problem, answer);
				const check = rejected ? { passed: false, output: rejected } : await checkLean(answer, opts);
				orchestrator.markLeanResult(res.record.id, check.passed);
				rows.push({
					modelId,
					problem: name,
					passed: check.passed,
					costUsd: res.record.costUsd,
					detail: res.record.modelId === modelId ? check.output : `served by fallback ${res.record.modelId}. ${check.output}`,
				});
			} catch (err) {
				rows.push({ modelId, problem: name, passed: false, costUsd: 0, detail: err instanceof Error ? err.message : String(err) });
			}
		}
	}
	return rows;
}
