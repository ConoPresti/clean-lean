// predict tokens dollars and pass chance
// guess then learn from past runs
import { ModelConfig } from './registry'; // model prices from config
import { Sorry } from './sorries'; // a sorry found in a file

export const BASE_TOKENS = 150_000; // rough token guess per proof

export const MIN_SIGMA = 0.25; // reruns alone vary this much

export const PRIOR_SIGMA = 1.0; // wide spread before enough runs

export const MIN_MODEL_RUNS = 3; // own runs needed per model

export const DEFAULT_OUTPUT_SHARE = 0.03; // agent runs are mostly input

const HARD = /[∀∃∑∏∫]|Tendsto|Continuous|induction|cases/g; // symbols that suggest harder proofs

// raw guess from size and difficulty
export function heuristicTokens(context: string, fileLength: number, base = BASE_TOKENS): number {
	const hard = context.match(HARD)?.length ?? 0; // count hard looking symbols
	return base * (1 + context.length / 600 + 0.25 * hard + fileLength / 40_000); // bigger and harder costs more
}

export interface Observation { // what one past run tells us
	modelId: string; // model that served the run
	heuristic: number; // raw guess made for it
	tokens: number; // tokens it really used
	inputTokens?: number; // tokens sent to the model
	outputTokens?: number; // tokens the model wrote
	passed?: boolean; // did lean accept the proof
}

export interface Calibration { // how to correct the raw guess
	mu: number; // average log miss
	sigma: number; // spread of the log misses
	runs: number; // runs behind these numbers
	basis: 'model' | 'pooled' | 'none'; // own runs all runs or none
}

// learn the correction from past runs
export function calibrate(history: readonly Observation[], modelId?: string): Calibration {
	const usable = history.filter(h => h.tokens > 0 && h.heuristic > 0); // runs we can learn from
	const own = usable.filter(h => h.modelId === modelId); // runs on this model
	const [runs, basis]: [Observation[], Calibration['basis']] =
		own.length >= MIN_MODEL_RUNS ? [own, 'model'] : usable.length ? [usable, 'pooled'] : [[], 'none']; // own runs then pooled then none
	const logs = runs.map(h => Math.log(h.tokens / h.heuristic)); // how far off each guess was
	return {
		mu: logs.length ? mean(logs) : 0, // average miss or none yet
		sigma: logs.length > 2 ? Math.max(sampleStdev(logs), MIN_SIGMA) : PRIOR_SIGMA, // spread with a floor
		runs: logs.length, // how many runs
		basis, // where the numbers came from
	};
}

export interface TokenRange { // predicted tokens for one sorry
	low: number; // one spread below typical
	median: number; // the typical run
	high: number; // one spread above typical
	mean: number; // average run used for totals
}

// turn the guess into a range
export function predictTokens(heuristic: number, c: Calibration): TokenRange {
	const at = (k: number) => heuristic * Math.exp(c.mu + k * c.sigma); // guess shifted k spreads
	return { low: at(-1), median: at(0), high: at(1), mean: heuristic * Math.exp(c.mu + (c.sigma * c.sigma) / 2) }; // rare big runs raise the mean
}

// share of tokens that are output
export function outputShare(history: readonly Observation[], modelId: string): number {
	let input = 0; // input tokens seen
	let output = 0; // output tokens seen
	for (const h of history) { // each past run
		if (h.modelId === modelId) { // only this model
			input += h.inputTokens ?? 0; // add its input
			output += h.outputTokens ?? 0; // add its output
		}
	}
	return input + output > 0 ? output / (input + output) : DEFAULT_OUTPUT_SHARE; // default before any runs
}

// price of one blended token
export function usdPerToken(model: Pick<ModelConfig, 'inputPerMTok' | 'outputPerMTok'>, share: number): number {
	return ((1 - share) * model.inputPerMTok + share * model.outputPerMTok) / 1_000_000; // mix input and output prices
}

// chance a proof passes per model
export function passProbability(history: readonly Observation[], modelId: string): { p: number; runs: number } {
	const own = history.filter(h => h.modelId === modelId && h.passed !== undefined); // runs with a verdict
	const passed = own.filter(h => h.passed).length; // how many passed
	return { p: (passed + 1) / (own.length + 2), runs: own.length }; // starts at half never zero
}

export interface SorryEstimate { // estimate for one sorry
	sorry: Sorry; // the sorry itself
	heuristic: number; // raw guess
	tokens: TokenRange; // predicted tokens
	usd: number; // dollars for a typical run
}

export interface ModelEstimate { // estimate for one model
	modelId: string; // model id from config
	provider: string; // lab that serves it
	calibration: Calibration; // correction used
	outputShare: number; // share of output tokens
	usdPerToken: number; // blended price per token
	pPass: number; // chance one attempt passes
	passRuns: number; // runs behind that chance
	items: SorryEstimate[]; // one per sorry
	totalTokens: number; // expected tokens for all
	totalUsd: number; // expected dollars for all
	usdPerSolved: number; // expected dollars per passing proof
}

// estimate every sorry on one model
export function estimateModel(model: ModelConfig, sorries: readonly Sorry[], history: readonly Observation[]): ModelEstimate {
	const calibration = calibrate(history, model.id); // correction for this model
	const share = outputShare(history, model.id); // its output share
	const rate = usdPerToken(model, share); // its price per token
	const { p, runs } = passProbability(history, model.id); // its pass chance
	const items = sorries.map(sorry => { // each sorry
		const heuristic = heuristicTokens(sorry.context, sorry.fileLength); // raw guess
		const tokens = predictTokens(heuristic, calibration); // corrected range
		return { sorry, heuristic, tokens, usd: tokens.median * rate }; // typical dollars
	});
	const totalTokens = items.reduce((s, i) => s + i.tokens.mean, 0); // add up the means
	const totalUsd = totalTokens * rate; // dollars for all
	return {
		modelId: model.id, // which model
		provider: model.provider, // which lab
		calibration, // correction used
		outputShare: share, // output share used
		usdPerToken: rate, // price used
		pPass: p, // pass chance
		passRuns: runs, // runs behind it
		items, // per sorry estimates
		totalTokens, // expected tokens
		totalUsd, // expected dollars
		usdPerSolved: items.length ? totalUsd / (p * items.length) : 0, // dollars per passing proof
	};
}

// average of a list
export function mean(xs: readonly number[]): number {
	return xs.reduce((s, x) => s + x, 0) / xs.length; // sum over count
}

// middle value of a list
export function median(xs: readonly number[]): number {
	const s = [...xs].sort((a, b) => a - b); // sorted copy
	const mid = Math.floor(s.length / 2); // middle index
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2; // odd or even length
}

// sample standard deviation like python
function sampleStdev(xs: readonly number[]): number {
	const m = mean(xs); // the average
	return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1)); // spread around it
}
