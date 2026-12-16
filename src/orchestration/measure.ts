import { appendFileSync, existsSync, readFileSync } from 'fs';
import { median, Observation, TokenRange } from './predict';
import { CallRecord } from './router';

/**
 * Measuring runs: what each proof attempt cost, whether Lean accepted it, and
 * how good the prediction made before it was. The prediction is itself
 * scored, so the system's own forecasts become one of the things evaluated.
 */

/** One proof attempt, written as a line of .clean-lean/cost-history.jsonl. */
export interface CostSample extends Observation {
	time: string;
	/** What produced the run, e.g. "regression". */
	source: string;
	/** The model asked for; differs from modelId when a fallback served the call. */
	requested: string;
	provider: string;
	file: string;
	line: number;
	name: string;
	/** Prediction made for the requested model before the call. */
	predicted: TokenRange;
	/** Predicted chance of passing, made before the call. */
	pPass: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	passed: boolean;
}

/** Read a JSON-lines file, skipping blank or broken lines. A missing file reads as empty. */
export function readJsonl<T>(path: string): T[] {
	if (!existsSync(path)) {
		return [];
	}
	return readFileSync(path, 'utf8')
		.split('\n')
		.flatMap(line => {
			if (!line.trim()) {
				return [];
			}
			try {
				return [JSON.parse(line) as T];
			} catch {
				return [];
			}
		});
}

/** An onSample handler that appends each sample as one JSON line. */
export function sampleLogger(path: string): (s: CostSample) => void {
	return s => appendFileSync(path, JSON.stringify(s) + '\n');
}

export interface ModelReport {
	modelId: string;
	runs: number;
	passed: number;
	passRate: number;
	totalUsd: number;
	/** Total spend over proofs that compiled; Infinity when none did. */
	usdPerSolved: number;
	medianTokens: number;
	/** Runs on this model that were asked for this model, so their prediction can be scored. */
	scored: number;
	/** Mean of ln(actual / predicted median): above 0 means predictions run low. */
	bias?: number;
	/** exp(median |ln(actual / predicted median)|): 1 is perfect, 2 means typically off by a factor of 2. */
	errorFactor?: number;
	/** Share of runs inside the predicted low-high band; about 0.68 when well calibrated. */
	bandCoverage?: number;
	/** Mean of (pPass - outcome)^2; 0.25 is what always guessing 0.5 scores, lower is better. */
	brier?: number;
}

/** Per-model cost, success and prediction quality, cheapest per solved proof first. */
export function summarize(samples: readonly CostSample[]): ModelReport[] {
	const byModel = groupBy(samples, s => s.modelId);
	const reports = [...byModel].map(([modelId, runs]): ModelReport => {
		const passed = runs.filter(r => r.passed).length;
		const totalUsd = runs.reduce((s, r) => s + r.costUsd, 0);
		// A fallback run was predicted for another model, so it does not score this one.
		const scored = runs.filter(r => r.requested === r.modelId && r.tokens > 0 && r.predicted?.median > 0);
		const logErr = scored.map(r => Math.log(r.tokens / r.predicted.median));
		return {
			modelId,
			runs: runs.length,
			passed,
			passRate: passed / runs.length,
			totalUsd,
			usdPerSolved: passed ? totalUsd / passed : Infinity,
			medianTokens: median(runs.map(r => r.tokens)),
			scored: scored.length,
			...(scored.length
				? {
					bias: logErr.reduce((s, x) => s + x, 0) / logErr.length,
					errorFactor: Math.exp(median(logErr.map(Math.abs))),
					bandCoverage: scored.filter(r => r.tokens >= r.predicted.low && r.tokens <= r.predicted.high).length / scored.length,
					brier: scored.reduce((s, r) => s + (r.pPass - (r.passed ? 1 : 0)) ** 2, 0) / scored.length,
				}
				: {}),
		};
	});
	return reports.sort((a, b) => a.usdPerSolved - b.usdPerSolved || b.passRate - a.passRate);
}

export interface CallReport {
	modelId: string;
	provider: string;
	calls: number;
	failed: number;
	totalUsd: number;
	medianLatencyMs: number;
}

/** Per-model reliability from the call log: how often each lab's model failed, how slow it was, what it cost. */
export function summarizeCalls(records: readonly CallRecord[]): CallReport[] {
	return [...groupBy(records, r => r.modelId)].map(([modelId, rs]) => ({
		modelId,
		provider: rs[0].provider,
		calls: rs.length,
		failed: rs.filter(r => !r.ok).length,
		totalUsd: rs.reduce((s, r) => s + r.costUsd, 0),
		medianLatencyMs: median(rs.map(r => r.latencyMs)),
	}));
}

function groupBy<T>(xs: readonly T[], key: (x: T) => string): Map<string, T[]> {
	const m = new Map<string, T[]>();
	for (const x of xs) {
		const k = key(x);
		const list = m.get(k);
		if (list) {
			list.push(x);
		} else {
			m.set(k, [x]);
		}
	}
	return m;
}
