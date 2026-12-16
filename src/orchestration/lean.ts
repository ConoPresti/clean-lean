import { execFile } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { CostSample } from './measure';
import { calibrate, heuristicTokens, Observation, passProbability, predictTokens } from './predict';
import { Orchestrator } from './router';
import { findSorries } from './sorries';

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
	/** Typical tokens predicted before the call. */
	predictedTokens: number;
	/** Tokens actually used, input plus output; 0 when the call failed. */
	tokens: number;
	detail: string;
}

export interface RegressionOptions extends LeanOptions {
	/** Past runs to predict from. Each new run is appended, so later problems learn from earlier ones. */
	history?: Observation[];
	/** Called with each finished attempt, e.g. to append it to the cost history file. */
	onSample?: (sample: CostSample) => void;
}

/**
 * Run every problem in `dir` against every model id and verify each answer
 * with Lean. Before each call the cost and the chance of passing are
 * predicted; after it the actual cost and Lean's verdict are recorded next to
 * the prediction.
 */
export async function runRegression(
	orchestrator: Orchestrator,
	modelIds: string[],
	dir: string,
	opts: RegressionOptions = {},
): Promise<RegressionRow[]> {
	const problems = readdirSync(dir).filter(f => f.endsWith('.lean')).sort();
	const history = opts.history ?? [];
	const rows: RegressionRow[] = [];
	for (const modelId of modelIds) {
		for (const file of problems) {
			const problem = readFileSync(join(dir, file), 'utf8');
			const name = basename(file, '.lean');
			const sorries = findSorries(problem, file);
			const heuristic = sorries.reduce((s, x) => s + heuristicTokens(x.context, x.fileLength), 0);
			const predicted = predictTokens(heuristic, calibrate(history, modelId));
			const pPass = passProbability(history, modelId).p;
			let sample: CostSample | undefined;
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
				const r = res.record;
				sample = {
					time: r.time,
					source: 'regression',
					requested: modelId,
					modelId: r.modelId,
					provider: r.provider,
					file,
					line: sorries[0]?.line ?? 0,
					name: sorries[0]?.name ?? name,
					heuristic,
					predicted,
					pPass,
					inputTokens: r.inputTokens,
					outputTokens: r.outputTokens,
					tokens: r.inputTokens + r.outputTokens,
					costUsd: r.costUsd,
					passed: check.passed,
				};
				rows.push({
					modelId,
					problem: name,
					passed: check.passed,
					costUsd: r.costUsd,
					predictedTokens: predicted.median,
					tokens: sample.tokens,
					detail: r.modelId === modelId ? check.output : `served by fallback ${r.modelId}. ${check.output}`,
				});
			} catch (err) {
				rows.push({
					modelId,
					problem: name,
					passed: false,
					costUsd: 0,
					predictedTokens: predicted.median,
					tokens: 0,
					detail: err instanceof Error ? err.message : String(err),
				});
			}
			// Outside the try, so a failure to write the log is not reported as a failed proof.
			if (sample) {
				history.push(sample);
				opts.onSample?.(sample);
			}
		}
	}
	return rows;
}
