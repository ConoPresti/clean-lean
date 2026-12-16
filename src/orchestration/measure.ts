// measure runs and score the predictions
import { appendFileSync, existsSync, readFileSync } from 'fs'; // read and append log files
import { median, Observation, TokenRange } from './predict'; // shared prediction types

export interface CostSample extends Observation { // one logged proof attempt
	time: string; // when the call happened
	source: string; // what made the run
	requested: string; // model we asked for
	provider: string; // lab that served it
	file: string; // lean file attempted
	line: number; // line of its sorry
	name: string; // declaration attempted
	predicted: TokenRange; // prediction made before the call
	pPass: number; // predicted chance of passing
	inputTokens: number; // tokens sent
	outputTokens: number; // tokens written
	costUsd: number; // dollars spent
	passed: boolean; // did lean accept it
}

// read a file of json lines
export function readJsonl<T>(path: string): T[] {
	if (!existsSync(path)) { // no file yet
		return []; // means nothing logged
	}
	return readFileSync(path, 'utf8')
		.split('\n') // one record per line
		.flatMap(line => {
			if (!line.trim()) { // skip blank lines
				return [];
			}
			try {
				return [JSON.parse(line) as T]; // parse the record
			} catch {
				return []; // skip broken lines
			}
		});
}

// append each sample as a line
export function sampleLogger(path: string): (s: CostSample) => void {
	return s => appendFileSync(path, JSON.stringify(s) + '\n'); // one json line per sample
}

export interface ModelReport { // results for one model
	modelId: string; // which model
	runs: number; // attempts made
	passed: number; // attempts lean accepted
	passRate: number; // share that passed
	totalUsd: number; // dollars spent
	usdPerSolved: number; // dollars per passing proof
	medianTokens: number; // typical tokens per attempt
	scored: number; // runs whose prediction we score
	bias?: number; // above zero means guesses low
	errorFactor?: number; // typical miss as a multiple
	bandCoverage?: number; // share inside the predicted range
	brier?: number; // pass guess error lower better
}

// per model results cheapest first
export function summarize(samples: readonly CostSample[]): ModelReport[] {
	const byModel = groupBy(samples, s => s.modelId); // runs grouped by model
	const reports = [...byModel].map(([modelId, runs]): ModelReport => {
		const passed = runs.filter(r => r.passed).length; // passing attempts
		const totalUsd = runs.reduce((s, r) => s + r.costUsd, 0); // total spend
		const scored = runs.filter(r => r.requested === r.modelId && r.tokens > 0 && r.predicted?.median > 0); // skip fallback runs
		const logErr = scored.map(r => Math.log(r.tokens / r.predicted.median)); // log miss per run
		return {
			modelId, // which model
			runs: runs.length, // attempts
			passed, // passes
			passRate: passed / runs.length, // pass share
			totalUsd, // spend
			usdPerSolved: passed ? totalUsd / passed : Infinity, // infinite when none passed
			medianTokens: median(runs.map(r => r.tokens)), // typical tokens
			scored: scored.length, // scored runs
			...(scored.length
				? {
					bias: logErr.reduce((s, x) => s + x, 0) / logErr.length, // average log miss
					errorFactor: Math.exp(median(logErr.map(Math.abs))), // typical miss size
					bandCoverage: scored.filter(r => r.tokens >= r.predicted.low && r.tokens <= r.predicted.high).length / scored.length, // about two thirds is good
					brier: scored.reduce((s, r) => s + (r.pPass - (r.passed ? 1 : 0)) ** 2, 0) / scored.length, // coin flip scores a quarter
				}
				: {}), // nothing to score yet
		};
	});
	return reports.sort((a, b) => a.usdPerSolved - b.usdPerSolved || b.passRate - a.passRate); // cheapest per solve first
}

// group items by a key
function groupBy<T>(xs: readonly T[], key: (x: T) => string): Map<string, T[]> {
	const m = new Map<string, T[]>(); // key to items
	for (const x of xs) { // each item
		const k = key(x); // its key
		const list = m.get(k); // existing group
		if (list) { // group exists
			list.push(x); // add to it
		} else {
			m.set(k, [x]); // start a new group
		}
	}
	return m; // all groups
}
