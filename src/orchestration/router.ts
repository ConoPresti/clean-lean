import { appendFileSync } from 'fs'; // adds lines to a log file
import { callCost } from './cost'; // works out what a call costs
import { createAdapter, Env } from './providers'; // builds a client for each provider
import { ModelRegistry } from './registry'; // list of models and their fallbacks
// shared request and result shapes
import { CompletionRequest, CompletionResult, ProviderAdapter, ProviderError } from './types';

// one line of the call log
export interface CallRecord {
	id: number; // call number counting from one
	time: string; // when the call started
	agent?: string; // agent name such as worker 17
	requested: string; // model id the caller asked for
	modelId: string; // model that answered after any fallback
	provider: string; // company that hosts the model
	model: string; // model name the provider uses
	inputTokens: number; // tokens we sent in
	outputTokens: number; // tokens the model wrote back
	costUsd: number; // price of the call in dollars
	latencyMs: number; // how long the call took
	ok: boolean; // true when the call worked
	error?: string; // error message when it failed
	leanPassed?: boolean; // set later if Lean compiled it
}

// model reply plus its log record
export interface RoutedResult extends CompletionResult {
	record: CallRecord; // the log line for this call
}

// settings for the orchestrator
export interface OrchestratorOptions {
	env?: Env; // variables holding the api keys
	budgetUsd?: number; // stop calling after this many dollars
	onCall?: (record: CallRecord) => void; // runs for every attempt even failures
	adapterFor?: (provider: string) => ProviderAdapter; // custom clients for tests or harnesses
}

// thrown once the budget is used
export class BudgetExceededError extends Error {
	constructor(readonly spentUsd: number, readonly budgetUsd: number) { // keeps the amounts spent and allowed
		// message shows limit and amount spent
		super(`Budget of $${budgetUsd.toFixed(2)} reached ($${spentUsd.toFixed(4)} spent)`);
		this.name = 'BudgetExceededError'; // name shown in error output
	}
}

// sends each call to its model
// retryable errors move to backup models
export class Orchestrator {
	private readonly adapters = new Map<string, ProviderAdapter>(); // one client per provider reused
	private readonly log: CallRecord[] = []; // every call made so far
	private nextId = 1; // number for the next call
	private spent = 0; // dollars spent so far

	// needs the model list and options
	constructor(readonly registry: ModelRegistry, private readonly opts: OrchestratorOptions = {}) {}

	// total dollars spent so far
	get spentUsd(): number {
		return this.spent; // just report the running total
	}

	// every call record so far
	get records(): readonly CallRecord[] {
		return this.log; // callers can only read it
	}

	// run one request with fallback models
	async complete(modelId: string, req: CompletionRequest, agent?: string): Promise<RoutedResult> {
		const errors: string[] = []; // failures collected for the final error
		for (const m of this.registry.chain(modelId)) { // the model then its fallbacks
			const budget = this.opts.budgetUsd; // spending limit if any
			if (budget !== undefined && this.spent >= budget) { // limit set and already reached
				throw new BudgetExceededError(this.spent, budget); // stop before spending more
			}
			const started = Date.now(); // start time to measure speed
			const base = { // fields shared by success and failure
				id: this.nextId++, // take the next call number
				time: new Date(started).toISOString(), // start time as readable text
				agent, // who made the call
				requested: modelId, // model the caller asked for
				modelId: m.id, // model tried on this attempt
				provider: m.provider, // lab that hosts that model
				model: m.model, // provider name for the model
			};
			try {
				const adapter = this.adapter(m.provider); // client for this provider
				const effort = m.supportsEffort ? req.effort : undefined; // only send effort if supported
				const res = await adapter.complete(m.model, { ...req, effort }); // make the real call
				const costUsd = callCost(m, res.usage); // price from token counts
				this.spent += costUsd; // add to the running total
				const record: CallRecord = { // log line for a good call
					...base, // shared fields from above
					inputTokens: res.usage.inputTokens, // tokens we sent
					outputTokens: res.usage.outputTokens, // tokens we got back
					costUsd, // what this call cost
					latencyMs: Date.now() - started, // time the call took
					ok: true, // the call worked
				};
				this.record(record); // save it and tell listeners
				return { ...res, record }; // reply plus its log line
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err); // error as plain text
				this.record({ // log the failed attempt too
					...base, // shared fields from above
					inputTokens: 0, // nothing counted on failure
					outputTokens: 0, // nothing came back
					costUsd: 0, // no cost recorded on failure
					latencyMs: Date.now() - started, // time until it failed
					ok: false, // the call failed
					error: message, // keep the reason
				});
				errors.push(`${m.id}: ${message}`); // remember which model failed and why
				if (!(err instanceof ProviderError) || !err.retryable) { // only some errors allow fallback
					throw err; // give up on other errors
				}
			}
		}
		// every model failed so list why
		throw new Error(`All models failed for "${modelId}":\n- ${errors.join('\n- ')}`);
	}

	// save whether Lean accepted the output
	markLeanResult(callId: number, passed: boolean): void {
		const r = this.log.find(x => x.id === callId); // find the matching call
		if (r) { // ignore unknown call numbers
			r.leanPassed = passed; // store the Lean result
		}
	}

	// client for a provider made once
	private adapter(provider: string): ProviderAdapter {
		let a = this.adapters.get(provider); // reuse one made before
		if (!a) { // first call to this provider
			// test hook or the real builder
			a = this.opts.adapterFor?.(provider) ?? createAdapter(this.registry, provider, this.opts.env);
			this.adapters.set(provider, a); // keep it for later calls
		}
		return a; // the client to use
	}

	// keep a record and tell listeners
	private record(r: CallRecord): void {
		this.log.push(r); // add to the call log
		this.opts.onCall?.(r); // pass it to the listener
	}
}

// write each call as JSON line
export function jsonlLogger(path: string): (r: CallRecord) => void {
	return r => appendFileSync(path, JSON.stringify(r) + '\n'); // one JSON line per call
}
