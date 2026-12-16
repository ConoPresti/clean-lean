import { appendFileSync } from 'fs';
import { callCost } from './cost';
import { createAdapter, Env } from './providers';
import { ModelRegistry } from './registry';
import { CompletionRequest, CompletionResult, ProviderAdapter, ProviderError } from './types';

/** One line of the call log: provider, model, tokens, cost, and pass or fail. */
export interface CallRecord {
	id: number;
	time: string;
	/** Which agent made the call, e.g. "M2/worker-17". */
	agent?: string;
	/** The model id the caller asked for. */
	requested: string;
	/** The model id that actually served the call (differs after a fallback). */
	modelId: string;
	provider: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	latencyMs: number;
	ok: boolean;
	error?: string;
	/** Set later by the Lean verifier: did the output compile? */
	leanPassed?: boolean;
}

export interface RoutedResult extends CompletionResult {
	record: CallRecord;
}

export interface OrchestratorOptions {
	env?: Env;
	/** Stop making calls once this much has been spent (USD). */
	budgetUsd?: number;
	/** Called for every attempt, including failed ones that fell back. */
	onCall?: (record: CallRecord) => void;
	/** Override adapter construction (used by tests and by harness adapters). */
	adapterFor?: (provider: string) => ProviderAdapter;
}

export class BudgetExceededError extends Error {
	constructor(readonly spentUsd: number, readonly budgetUsd: number) {
		super(`Budget of $${budgetUsd.toFixed(2)} reached ($${spentUsd.toFixed(4)} spent)`);
		this.name = 'BudgetExceededError';
	}
}

/**
 * Routes a call to a model by registry id and, when the provider fails with a
 * retryable error, walks that model's fallback chain across providers.
 */
export class Orchestrator {
	private readonly adapters = new Map<string, ProviderAdapter>();
	private readonly log: CallRecord[] = [];
	private nextId = 1;
	private spent = 0;

	constructor(readonly registry: ModelRegistry, private readonly opts: OrchestratorOptions = {}) {}

	get spentUsd(): number {
		return this.spent;
	}

	get records(): readonly CallRecord[] {
		return this.log;
	}

	async complete(modelId: string, req: CompletionRequest, agent?: string): Promise<RoutedResult> {
		const errors: string[] = [];
		for (const m of this.registry.chain(modelId)) {
			const budget = this.opts.budgetUsd;
			if (budget !== undefined && this.spent >= budget) {
				throw new BudgetExceededError(this.spent, budget);
			}
			const started = Date.now();
			const base = {
				id: this.nextId++,
				time: new Date(started).toISOString(),
				agent,
				requested: modelId,
				modelId: m.id,
				provider: m.provider,
				model: m.model,
			};
			try {
				const adapter = this.adapter(m.provider);
				const effort = m.supportsEffort ? req.effort : undefined;
				const res = await adapter.complete(m.model, { ...req, effort });
				const costUsd = callCost(m, res.usage);
				this.spent += costUsd;
				const record: CallRecord = {
					...base,
					inputTokens: res.usage.inputTokens,
					outputTokens: res.usage.outputTokens,
					costUsd,
					latencyMs: Date.now() - started,
					ok: true,
				};
				this.record(record);
				return { ...res, record };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.record({
					...base,
					inputTokens: 0,
					outputTokens: 0,
					costUsd: 0,
					latencyMs: Date.now() - started,
					ok: false,
					error: message,
				});
				errors.push(`${m.id}: ${message}`);
				if (!(err instanceof ProviderError) || !err.retryable) {
					throw err;
				}
			}
		}
		throw new Error(`All models failed for "${modelId}":\n- ${errors.join('\n- ')}`);
	}

	/** Record the Lean compiler's verdict on a call's output. */
	markLeanResult(callId: number, passed: boolean): void {
		const r = this.log.find(x => x.id === callId);
		if (r) {
			r.leanPassed = passed;
		}
	}

	private adapter(provider: string): ProviderAdapter {
		let a = this.adapters.get(provider);
		if (!a) {
			a = this.opts.adapterFor?.(provider) ?? createAdapter(this.registry, provider, this.opts.env);
			this.adapters.set(provider, a);
		}
		return a;
	}

	private record(r: CallRecord): void {
		this.log.push(r);
		this.opts.onCall?.(r);
	}
}

/** An onCall handler that appends each record as one JSON line. */
export function jsonlLogger(path: string): (r: CallRecord) => void {
	return r => appendFileSync(path, JSON.stringify(r) + '\n');
}
