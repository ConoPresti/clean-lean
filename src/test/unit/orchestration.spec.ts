// Plain Node tests (node:test), no VS Code needed: npm run test:unit
import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { callCost } from '../../orchestration/cost';
import { extractLean, screenAnswer } from '../../orchestration/lean';
import { createAdapter } from '../../orchestration/providers';
import { ModelRegistry, RegistryConfig, validate } from '../../orchestration/registry';
import { BudgetExceededError, CallRecord, Orchestrator } from '../../orchestration/router';
import { fanOut, planSwarm } from '../../orchestration/swarm';
import { CompletionRequest, CompletionResult, ProviderAdapter, ProviderError } from '../../orchestration/types';

// Tests run from out/test/unit, so the repo root is three levels up.
const repoConfig = join(__dirname, '..', '..', '..', 'config', 'models.json');

function config(): RegistryConfig {
	return {
		providers: {
			a: { kind: 'anthropic', apiKeyEnv: 'A_KEY' },
			b: { kind: 'openai-compatible', baseUrl: 'http://b.test/v1', apiKeyEnv: 'B_KEY' },
		},
		models: [
			{ id: 'big', provider: 'a', model: 'a-big', inputPerMTok: 4, outputPerMTok: 20, contextTokens: 1, supportsTools: true, supportsEffort: true, fallbacks: ['other'] },
			{ id: 'other', provider: 'b', model: 'b-mid', inputPerMTok: 1, outputPerMTok: 5, contextTokens: 1, supportsTools: true, supportsEffort: false, fallbacks: ['big'] },
		],
		swarm: {
			confirmation: 'big',
			subManagers: [
				{ name: 'M1', model: 'big', workerModel: 'other', workers: 100 },
				{ name: 'M2', model: 'other', workerModel: 'other', workers: 100 },
				{ name: 'M3', model: 'other', workerModel: 'big', workers: 100 },
			],
		},
	};
}

class FakeAdapter implements ProviderAdapter {
	calls: Array<{ model: string; req: CompletionRequest }> = [];
	constructor(readonly name: string, private readonly behave: () => CompletionResult) {}
	async complete(model: string, req: CompletionRequest): Promise<CompletionResult> {
		this.calls.push({ model, req });
		return this.behave();
	}
}

const ok = (text = 'hi'): CompletionResult => ({ text, usage: { inputTokens: 1_000_000, outputTokens: 100_000 }, providerModel: 'x', stopReason: 'end' });

test('the shipped config/models.json is valid and its swarm has 304 agents', () => {
	const reg = ModelRegistry.fromFile(repoConfig);
	const plan = planSwarm(reg);
	assert.equal(plan.workers, 300);
	assert.equal(plan.totalAgents, 304);
	assert.ok(plan.providers.length >= 3);
});

test('validate reports unknown providers, fallbacks and swarm models', () => {
	const c = config();
	c.models[0].fallbacks = ['nope'];
	c.models[1].provider = 'zzz';
	c.swarm!.confirmation = 'ghost';
	const problems = validate(c).join('\n');
	assert.match(problems, /unknown model "nope"/);
	assert.match(problems, /unknown provider "zzz"/);
	assert.match(problems, /swarm uses unknown model "ghost"/);
});

test('chain follows fallbacks once each, even when they loop', () => {
	const reg = new ModelRegistry(config());
	assert.deepEqual(reg.chain('big').map(m => m.id), ['big', 'other']);
});

test('callCost is t_in * p_in + t_out * p_out per million tokens', () => {
	assert.equal(callCost({ inputPerMTok: 4, outputPerMTok: 20 }, { inputTokens: 1_000_000, outputTokens: 100_000 }), 6);
});

test('router falls back to another provider on a retryable error and logs both attempts', async () => {
	const failing = new FakeAdapter('a', () => {
		throw new ProviderError('rate limited', 'a', true, 429);
	});
	const working = new FakeAdapter('b', () => ok('from b'));
	const records: CallRecord[] = [];
	const orch = new Orchestrator(new ModelRegistry(config()), {
		adapterFor: p => (p === 'a' ? failing : working),
		onCall: r => records.push(r),
	});
	const res = await orch.complete('big', { messages: [{ role: 'user', content: 'x' }], effort: 'high' }, 'M1');
	assert.equal(res.text, 'from b');
	assert.equal(res.record.modelId, 'other');
	assert.equal(res.record.costUsd, 1.5);
	assert.deepEqual(records.map(r => [r.modelId, r.ok]), [['big', false], ['other', true]]);
	// "other" does not support effort, so the router drops it.
	assert.equal(working.calls[0].req.effort, undefined);
	assert.equal(failing.calls[0].req.effort, 'high');
});

test('router does not fall back on a bad request', async () => {
	const bad = new FakeAdapter('a', () => {
		throw new ProviderError('bad request', 'a', false, 400);
	});
	const orch = new Orchestrator(new ModelRegistry(config()), { adapterFor: () => bad });
	await assert.rejects(orch.complete('big', { messages: [] }), /bad request/);
	assert.equal(bad.calls.length, 1);
});

test('router stops once the budget is spent', async () => {
	const orch = new Orchestrator(new ModelRegistry(config()), { budgetUsd: 5, adapterFor: p => new FakeAdapter(p, () => ok()) });
	await orch.complete('big', { messages: [] }); // $6
	await assert.rejects(orch.complete('big', { messages: [] }), BudgetExceededError);
});

test('a missing API key falls through to the next provider', async () => {
	const reg = new ModelRegistry(config());
	assert.throws(() => createAdapter(reg, 'a', {}), (e: unknown) => e instanceof ProviderError && e.retryable);
	const orch = new Orchestrator(reg, {
		env: {},
		adapterFor: p => (p === 'b' ? new FakeAdapter('b', () => ok('b')) : createAdapter(reg, p, {})),
	});
	const res = await orch.complete('big', { messages: [] });
	assert.equal(res.record.provider, 'b');
});

test('planSwarm warns when a sub-manager shares the confirmation manager provider', () => {
	const plan = planSwarm(new ModelRegistry(config()));
	assert.equal(plan.totalAgents, 304);
	assert.ok(plan.warnings.some(w => w.startsWith('M1 ')));
});

test('fanOut respects the concurrency limit and returns errors per task', async () => {
	let inFlight = 0;
	let peak = 0;
	let n = 0;
	const adapter: ProviderAdapter = {
		name: 'b',
		async complete() {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise(r => setTimeout(r, 5));
			inFlight--;
			if (++n === 3) {
				throw new ProviderError('bad', 'b', false, 400);
			}
			return ok();
		},
	};
	const orch = new Orchestrator(new ModelRegistry(config()), { adapterFor: () => adapter });
	const tasks = Array.from({ length: 10 }, () => ({ messages: [] }));
	const out = await fanOut(orch, 'other', tasks, { concurrency: 3 });
	assert.equal(out.length, 10);
	assert.equal(out.filter(r => r instanceof Error).length, 1);
	assert.ok(peak <= 3);
});

test('screenAnswer rejects changed statements, sorry and axioms', () => {
	const problem = 'theorem t (n : Nat) : n + 0 = n := by\n  sorry\n';
	assert.equal(screenAnswer(problem, 'theorem t (n : Nat) : n + 0 = n := by\n  simp\n'), undefined);
	assert.match(screenAnswer(problem, 'theorem t (n : Nat) : n = n := by rfl')!, /statement changed/);
	assert.match(screenAnswer(problem, problem)!, /sorry/);
	assert.match(screenAnswer(problem, 'axiom cheat : False\ntheorem t (n : Nat) : n + 0 = n := by\n  simp\n')!, /axiom/);
});

test('extractLean takes the last lean code block', () => {
	assert.equal(extractLean('first\n```lean\nA\n```\nthen\n```lean\nB\n```'), 'B\n');
	assert.equal(extractLean('no fences'), 'no fences\n');
});
