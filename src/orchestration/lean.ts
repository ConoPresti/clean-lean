import { execFile } from 'child_process'; // runs the lean program
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'; // file and folder helpers
import { tmpdir } from 'os'; // system temp folder
import { basename, join } from 'path'; // build and split file paths
import { Orchestrator } from './router'; // sends calls to models

// Lean decides if a proof holds
// whichever lab wrote the proof
// so labs compare fairly

// result of compiling with Lean
export interface LeanCheck {
	passed: boolean; // true if compiled without sorry
	output: string; // what Lean printed
}

// settings for running Lean
export interface LeanOptions {
	leanPath?: string; // lean program default found on PATH
	timeoutMs?: number; // stop Lean after this long
}

// compile Lean code and report back
export function checkLean(source: string, opts: LeanOptions = {}): Promise<LeanCheck> {
	const dir = mkdtempSync(join(tmpdir(), 'clean-lean-')); // fresh temp folder
	const file = join(dir, 'Check.lean'); // file to compile
	writeFileSync(file, source); // write the code there
	return new Promise(resolve => { // finish when Lean finishes
		// run lean with 60 second limit
		execFile(opts.leanPath ?? 'lean', [file], { timeout: opts.timeoutMs ?? 60_000 }, (err, stdout, stderr) => {
			rmSync(dir, { recursive: true, force: true }); // delete the temp folder
			const output = `${stdout}${stderr}`.trim(); // all text Lean printed
			// Lean only warns about sorry
			// so we count it as failure
			const passed = !err && !/declaration uses 'sorry'/.test(output); // no error and no sorry warning
			resolve({ passed, output }); // hand back the result
		});
	});
}

// each theorem statement before its proof
// with spaces squeezed for comparing
export function statements(source: string): string[] {
	const re = /^(?:theorem|lemma)\s[\s\S]*?:=/gm; // each theorem or lemma header
	return (source.match(re) ?? []).map(s => s.replace(/\s+/g, ' ').trim()); // squeeze spaces in each match
}

// pull Lean code from model reply
// last lean block or whole reply
export function extractLean(reply: string): string {
	const blocks = [...reply.matchAll(/```(?:lean4?|)\s*\n([\s\S]*?)```/g)]; // every code block in the reply
	return (blocks.length ? blocks[blocks.length - 1][1] : reply).trim() + '\n'; // last block else all text
}

// reject answers that dodge the problem
// changed statements axioms or sorry fail
export function screenAnswer(problem: string, answer: string): string | undefined {
	const want = statements(problem); // statements the problem asks for
	const got = new Set(statements(answer)); // statements the answer has
	const changed = want.find(s => !got.has(s)); // first one that went missing
	if (changed) { // a statement was changed
		return `statement changed or missing: ${changed}`; // say which one
	}
	if (/\bsorry\b/.test(answer)) { // proof left unfinished
		return 'answer still contains sorry'; // not a real proof
	}
	if (/^\s*axiom\s/m.test(answer)) { // answer assumes new facts
		return 'answer adds an axiom'; // that would be cheating
	}
	return undefined; // answer looks fair
}

// one row of regression results
export interface RegressionRow {
	modelId: string; // model that was tested
	problem: string; // problem file name
	passed: boolean; // true if Lean accepted it
	costUsd: number; // price of the call
	detail: string; // Lean output or error text
}

// try every problem on every model
// and check each answer with Lean
export async function runRegression(
	orchestrator: Orchestrator, // sends the calls
	modelIds: string[], // models to test
	dir: string, // folder of problem files
	opts: LeanOptions = {}, // how to run Lean
): Promise<RegressionRow[]> { // one row per model and problem
	const problems = readdirSync(dir).filter(f => f.endsWith('.lean')).sort(); // lean files in name order
	const rows: RegressionRow[] = []; // results collected here
	for (const modelId of modelIds) { // each model in turn
		for (const file of problems) { // each problem in turn
			const problem = readFileSync(join(dir, file), 'utf8'); // problem text
			const name = basename(file, '.lean'); // file name without extension
			try {
				const res = await orchestrator.complete( // ask the model for a proof
					modelId, // model under test
					{
						// role and no extra libraries
						system: 'You are a Lean 4 prover. Use core Lean 4 only (no Mathlib).',
						messages: [{ // one user message
							role: 'user', // the request comes from us
							// fill every sorry keep statements same
							content: 'Replace every `sorry` in this Lean 4 file with a proof. Do not change any statement and do not add axioms. Reply with the complete file in one ```lean code block.\n\n```lean\n' + problem + '```',
						}],
						effort: 'low', // keep thinking cheap
						maxOutputTokens: 8000, // cap on reply length
					},
					`regression/${name}`, // agent name for the log
				);
				const answer = extractLean(res.text); // pull the code out
				const rejected = screenAnswer(problem, answer); // quick check for cheating
				// skip Lean if screening failed
				const check = rejected ? { passed: false, output: rejected } : await checkLean(answer, opts);
				orchestrator.markLeanResult(res.record.id, check.passed); // note the result in the log
				rows.push({ // add a result row
					modelId, // model we asked
					problem: name, // which problem
					passed: check.passed, // did it pass
					costUsd: res.record.costUsd, // what the call cost
					// say if a fallback model answered
					detail: res.record.modelId === modelId ? check.output : `served by fallback ${res.record.modelId}. ${check.output}`,
				});
			} catch (err) {
				// record the error as failed
				rows.push({ modelId, problem: name, passed: false, costUsd: 0, detail: err instanceof Error ? err.message : String(err) });
			}
		}
	}
	return rows; // all results
}
