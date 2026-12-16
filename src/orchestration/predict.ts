import { ModelConfig } from './registry';
import { Sorry } from './sorries';

/**
 * Predict the tokens, dollars and chance of success of filling a sorry, before
 * spending anything, and learn from each run that is logged.
 *
 * Ported from Patrick's lean_cost.py. A cheap heuristic gives a raw guess h
 * per sorry. Past runs give the log ratios r = ln(actual / h); with their mean
 * mu and spread sigma the prediction is h * exp(mu + k * sigma) for
 * k = -1, 0, 1. Changes from the script: calibration is kept per model (each
 * lab and model spends differently), dollars come from each model's prices in
 * config/models.json, totals use the expected value rather than the sum of
 * medians, and a pass probability is predicted too so that it can be scored.
 */

/** Patrick's uncalibrated starting guess: total tokens of an agent session on a small proof. */
export const BASE_TOKENS = 150_000;

/** Patrick's floor on sigma. Rerunning the same task alone moves ln(tokens) by about this much. */
export const MIN_SIGMA = 0.25;

/** sigma while there are too few runs to measure it. */
export const PRIOR_SIGMA = 1.0;

/** A model needs this many of its own runs before it stops borrowing the pooled calibration. */
export const MIN_MODEL_RUNS = 3;

/** Share of tokens that are output, assumed until a model has logged runs (agent sessions are mostly input). */
export const DEFAULT_OUTPUT_SHARE = 0.03;

const HARD = /[∀∃∑∏∫]|Tendsto|Continuous|induction|cases/g;

/** Patrick's heuristic: longer declarations, harder-looking ones and bigger files cost more. */
export function heuristicTokens(context: string, fileLength: number, base = BASE_TOKENS): number {
	const hard = context.match(HARD)?.length ?? 0;
	return base * (1 + context.length / 600 + 0.25 * hard + fileLength / 40_000);
}

/** What a logged run needs to contribute to predictions. */
export interface Observation {
	/** The model that actually served the run. */
	modelId: string;
	/** The heuristic guess h made for the run. */
	heuristic: number;
	/** Actual tokens used, input plus output. */
	tokens: number;
	inputTokens?: number;
	outputTokens?: number;
	/** Whether the Lean compiler accepted the result; left out when unknown. */
	passed?: boolean;
}

export interface Calibration {
	/** Mean of ln(actual / heuristic). */
	mu: number;
	/** Spread of ln(actual / heuristic). */
	sigma: number;
	/** Number of runs behind mu and sigma. */
	runs: number;
	/** "model": this model's own runs; "pooled": every model's runs; "none": no runs yet. */
	basis: 'model' | 'pooled' | 'none';
}

export function calibrate(history: readonly Observation[], modelId?: string): Calibration {
	const usable = history.filter(h => h.tokens > 0 && h.heuristic > 0);
	const own = usable.filter(h => h.modelId === modelId);
	const [runs, basis]: [Observation[], Calibration['basis']] =
		own.length >= MIN_MODEL_RUNS ? [own, 'model'] : usable.length ? [usable, 'pooled'] : [[], 'none'];
	const logs = runs.map(h => Math.log(h.tokens / h.heuristic));
	return {
		mu: logs.length ? mean(logs) : 0,
		sigma: logs.length > 2 ? Math.max(sampleStdev(logs), MIN_SIGMA) : PRIOR_SIGMA,
		runs: logs.length,
		basis,
	};
}

export interface TokenRange {
	/** One sigma below the median. */
	low: number;
	/** The typical run: h * exp(mu). */
	median: number;
	/** One sigma above the median. */
	high: number;
	/** Expected value h * exp(mu + sigma^2 / 2): what a total should add up, since a few runs cost far more than typical. */
	mean: number;
}

export function predictTokens(heuristic: number, c: Calibration): TokenRange {
	const at = (k: number) => heuristic * Math.exp(c.mu + k * c.sigma);
	return { low: at(-1), median: at(0), high: at(1), mean: heuristic * Math.exp(c.mu + (c.sigma * c.sigma) / 2) };
}

/** Share of a model's logged tokens that were output, or DEFAULT_OUTPUT_SHARE before it has runs. */
export function outputShare(history: readonly Observation[], modelId: string): number {
	let input = 0;
	let output = 0;
	for (const h of history) {
		if (h.modelId === modelId) {
			input += h.inputTokens ?? 0;
			output += h.outputTokens ?? 0;
		}
	}
	return input + output > 0 ? output / (input + output) : DEFAULT_OUTPUT_SHARE;
}

/** Blended price of one token: ((1 - f) * p_in + f * p_out) / 1e6, with f the output share. */
export function usdPerToken(model: Pick<ModelConfig, 'inputPerMTok' | 'outputPerMTok'>, share: number): number {
	return ((1 - share) * model.inputPerMTok + share * model.outputPerMTok) / 1_000_000;
}

/** Laplace-smoothed pass rate (s + 1) / (n + 2): 0.5 before any runs, never exactly 0 or 1. */
export function passProbability(history: readonly Observation[], modelId: string): { p: number; runs: number } {
	const own = history.filter(h => h.modelId === modelId && h.passed !== undefined);
	const passed = own.filter(h => h.passed).length;
	return { p: (passed + 1) / (own.length + 2), runs: own.length };
}

export interface SorryEstimate {
	sorry: Sorry;
	heuristic: number;
	tokens: TokenRange;
	/** Dollars for a typical (median) run. */
	usd: number;
}

export interface ModelEstimate {
	modelId: string;
	provider: string;
	calibration: Calibration;
	outputShare: number;
	usdPerToken: number;
	/** Predicted chance that one attempt compiles. */
	pPass: number;
	/** Runs behind pPass. */
	passRuns: number;
	items: SorryEstimate[];
	/** Expected total tokens: the sum of each sorry's mean. */
	totalTokens: number;
	totalUsd: number;
	/** Expected dollars per proof that compiles: totalUsd / (pPass * number of sorries). */
	usdPerSolved: number;
}

/** Estimate every sorry on one model. Makes no API calls. */
export function estimateModel(model: ModelConfig, sorries: readonly Sorry[], history: readonly Observation[]): ModelEstimate {
	const calibration = calibrate(history, model.id);
	const share = outputShare(history, model.id);
	const rate = usdPerToken(model, share);
	const { p, runs } = passProbability(history, model.id);
	const items = sorries.map(sorry => {
		const heuristic = heuristicTokens(sorry.context, sorry.fileLength);
		const tokens = predictTokens(heuristic, calibration);
		return { sorry, heuristic, tokens, usd: tokens.median * rate };
	});
	const totalTokens = items.reduce((s, i) => s + i.tokens.mean, 0);
	const totalUsd = totalTokens * rate;
	return {
		modelId: model.id,
		provider: model.provider,
		calibration,
		outputShare: share,
		usdPerToken: rate,
		pPass: p,
		passRuns: runs,
		items,
		totalTokens,
		totalUsd,
		usdPerSolved: items.length ? totalUsd / (p * items.length) : 0,
	};
}

export function mean(xs: readonly number[]): number {
	return xs.reduce((s, x) => s + x, 0) / xs.length;
}

export function median(xs: readonly number[]): number {
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Sample standard deviation (divides by n - 1), as Python's statistics.stdev. */
function sampleStdev(xs: readonly number[]): number {
	const m = mean(xs);
	return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}
