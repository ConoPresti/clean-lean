// plain node tests no vscode needed
// run with npm script test unit
import * as assert from 'node:assert/strict'; // strict checks for test results
import { join } from 'node:path'; // build file paths safely
import { test } from 'node:test'; // built in node test runner
import { callCost } from '../../orchestration/cost'; // price of one call
import { extractLean, screenAnswer } from '../../orchestration/lean'; // lean answer helpers
import { createAdapter } from '../../orchestration/providers'; // makes real provider clients
import { ModelRegistry, RegistryConfig, validate } from '../../orchestration/registry'; // model list and checks
// the call router and its errors
import { BudgetExceededError, CallRecord, Orchestrator } from '../../orchestration/router';
import { fanOut, planSwarm } from '../../orchestration/swarm'; // many calls and swarm layout
// shared request and reply types
import { CompletionRequest, CompletionResult, ProviderAdapter, ProviderError } from '../../orchestration/types';

// shipped models config at repo root
// tests run three folders below it
const repoConfig = join(__dirname, '..', '..', '..', 'config', 'models.json');

// small fake config for the tests
function config(): RegistryConfig {
	return {
		providers: { // two made up providers
			a: { kind: 'anthropic', apiKeyEnv: 'A_KEY' }, // provider a speaks anthropic style
			// provider b speaks openai style
			b: { kind: 'openai-compatible', baseUrl: 'http://b.test/v1', apiKeyEnv: 'B_KEY' },
		},
		models: [ // two models backing each other up
			// big model on a with backup
			{ id: 'big', provider: 'a', model: 'a-big', inputPerMTok: 4, outputPerMTok: 20, contextTokens: 1, supportsTools: true, supportsEffort: true, fallbacks: ['other'] },
			// cheaper model on b with backup
			{ id: 'other', provider: 'b', model: 'b-mid', inputPerMTok: 1, outputPerMTok: 5, contextTokens: 1, supportsTools: true, supportsEffort: false, fallbacks: ['big'] },
		],
		swarm: { // three managers with 100 workers each
			confirmation: 'big', // final checker runs on big
			subManagers: [ // middle layer of managers
				{ name: 'M1', model: 'big', workerModel: 'other', workers: 100 }, // big manager other workers
				{ name: 'M2', model: 'other', workerModel: 'other', workers: 100 }, // everything on other
				{ name: 'M3', model: 'other', workerModel: 'big', workers: 100 }, // other manager big workers
			],
		},
	};
}

// pretend provider that records each call
class FakeAdapter implements ProviderAdapter {
	calls: Array<{ model: string; req: CompletionRequest }> = []; // every call it received
	// name plus what each call returns
	constructor(readonly name: string, private readonly behave: () => CompletionResult) {}
	// handle one call like a provider
	async complete(model: string, req: CompletionRequest): Promise<CompletionResult> {
		this.calls.push({ model, req }); // remember this call
		return this.behave(); // answer or throw as told
	}
}

// fake good reply with fixed tokens
const ok = (text = 'hi'): CompletionResult => ({ text, usage: { inputTokens: 1_000_000, outputTokens: 100_000 }, providerModel: 'x', stopReason: 'end' });

// shipped config builds the full swarm
test('the shipped config/models.json is valid and its swarm has 304 agents', () => {
	const reg = ModelRegistry.fromFile(repoConfig); // load the real config
	const plan = planSwarm(reg); // lay out its swarm
	assert.equal(plan.workers, 300); // three managers times 100 workers
	assert.equal(plan.totalAgents, 304); // plus three managers and checker
	assert.ok(plan.providers.length >= 3); // at least three providers used
});

// validate catches names not defined
test('validate reports unknown providers, fallbacks and swarm models', () => {
	const c = config(); // fresh fake config
	c.models[0].fallbacks = ['nope']; // backup model that does not exist
	c.models[1].provider = 'zzz'; // provider that does not exist
	c.swarm!.confirmation = 'ghost'; // checker model that does not exist
	const problems = validate(c).join('\n'); // all problems as one text
	assert.match(problems, /unknown model "nope"/); // bad backup is reported
	assert.match(problems, /unknown provider "zzz"/); // bad provider is reported
	assert.match(problems, /swarm uses unknown model "ghost"/); // bad checker is reported
});

// backup chain visits each model once
test('chain follows fallbacks once each, even when they loop', () => {
	const reg = new ModelRegistry(config()); // registry from the fake config
	assert.deepEqual(reg.chain('big').map(m => m.id), ['big', 'other']); // stops instead of looping forever
});

// cost uses prices per million tokens
test('callCost is t_in * p_in + t_out * p_out per million tokens', () => {
	// 4 dollars in plus 2 out
	assert.equal(callCost({ inputPerMTok: 4, outputPerMTok: 20 }, { inputTokens: 1_000_000, outputTokens: 100_000 }), 6);
});

// rate limit moves to backup provider
test('router falls back to another provider on a retryable error and logs both attempts', async () => {
	const failing = new FakeAdapter('a', () => { // provider a always fails
		throw new ProviderError('rate limited', 'a', true, 429); // rate limit error worth retrying
	});
	const working = new FakeAdapter('b', () => ok('from b')); // provider b always works
	const records: CallRecord[] = []; // collects every logged call
	const orch = new Orchestrator(new ModelRegistry(config()), { // router using the fakes
		adapterFor: p => (p === 'a' ? failing : working), // pick fake by provider name
		onCall: r => records.push(r), // log each call here
	});
	// ask big with high effort
	const res = await orch.complete('big', { messages: [{ role: 'user', content: 'x' }], effort: 'high' }, 'M1');
	assert.equal(res.text, 'from b'); // answer came from b
	assert.equal(res.record.modelId, 'other'); // backup model answered
	assert.equal(res.record.costUsd, 1.5); // priced at the backup rates
	// failed and good tries both logged
	assert.deepEqual(records.map(r => [r.modelId, r.ok]), [['big', false], ['other', true]]);
	// router drops effort other cannot use
	assert.equal(working.calls[0].req.effort, undefined);
	assert.equal(failing.calls[0].req.effort, 'high'); // big still got the effort
});

// bad request is not retried elsewhere
test('router does not fall back on a bad request', async () => {
	const bad = new FakeAdapter('a', () => { // provider that rejects requests
		throw new ProviderError('bad request', 'a', false, 400); // error not worth retrying
	});
	// every provider uses the bad fake
	const orch = new Orchestrator(new ModelRegistry(config()), { adapterFor: () => bad });
	await assert.rejects(orch.complete('big', { messages: [] }), /bad request/); // error reaches the caller
	assert.equal(bad.calls.length, 1); // tried only once
});

// router refuses calls past the budget
test('router stops once the budget is spent', async () => {
	// 5 dollar cap with working fakes
	const orch = new Orchestrator(new ModelRegistry(config()), { budgetUsd: 5, adapterFor: p => new FakeAdapter(p, () => ok()) });
	await orch.complete('big', { messages: [] }); // costs 6 so now over budget
	// next call is refused
	await assert.rejects(orch.complete('big', { messages: [] }), BudgetExceededError);
});

// missing api key tries next provider
test('a missing API key falls through to the next provider', async () => {
	const reg = new ModelRegistry(config()); // registry from the fake config
	// no key gives a retryable error
	assert.throws(() => createAdapter(reg, 'a', {}), (e: unknown) => e instanceof ProviderError && e.retryable);
	const orch = new Orchestrator(reg, { // router with no keys set
		env: {}, // empty environment so no keys
		// fake b but real keyless a
		adapterFor: p => (p === 'b' ? new FakeAdapter('b', () => ok('b')) : createAdapter(reg, p, {})),
	});
	const res = await orch.complete('big', { messages: [] }); // big lives on provider a
	assert.equal(res.record.provider, 'b'); // provider b answered instead
});

// warn if manager shares checker provider
test('planSwarm warns when a sub-manager shares the confirmation manager provider', () => {
	const plan = planSwarm(new ModelRegistry(config())); // lay out the fake swarm
	assert.equal(plan.totalAgents, 304); // 300 workers plus four managers
	assert.ok(plan.warnings.some(w => w.startsWith('M1 '))); // M1 shares provider a
});

// parallel calls capped and errors kept
test('fanOut respects the concurrency limit and returns errors per task', async () => {
	let inFlight = 0; // calls running right now
	let peak = 0; // most calls running at once
	let n = 0; // calls finished so far
	const adapter: ProviderAdapter = { // fake provider that counts overlap
		name: 'b', // pretends to be provider b
		async complete() { // handle one call
			inFlight++; // one more running
			peak = Math.max(peak, inFlight); // remember the highest count
			await new Promise(r => setTimeout(r, 5)); // wait 5 ms so calls overlap
			inFlight--; // this call is done
			if (++n === 3) { // third call to finish
				throw new ProviderError('bad', 'b', false, 400); // fails with no retry
			}
			return ok(); // the rest succeed
		},
	};
	// router that always uses the fake
	const orch = new Orchestrator(new ModelRegistry(config()), { adapterFor: () => adapter });
	const tasks = Array.from({ length: 10 }, () => ({ messages: [] })); // ten empty requests
	const out = await fanOut(orch, 'other', tasks, { concurrency: 3 }); // run at most 3 at once
	assert.equal(out.length, 10); // one result per task
	assert.equal(out.filter(r => r instanceof Error).length, 1); // only one failed
	assert.ok(peak <= 3); // never more than 3 at once
});

// answer checker catches common cheats
test('screenAnswer rejects changed statements, sorry and axioms', () => {
	const problem = 'theorem t (n : Nat) : n + 0 = n := by\n  sorry\n'; // problem with a sorry gap
	// real proof of same statement passes
	assert.equal(screenAnswer(problem, 'theorem t (n : Nat) : n + 0 = n := by\n  simp\n'), undefined);
	// changed statement is rejected
	assert.match(screenAnswer(problem, 'theorem t (n : Nat) : n = n := by rfl')!, /statement changed/);
	assert.match(screenAnswer(problem, problem)!, /sorry/); // leaving the sorry is rejected
	// adding an axiom is rejected
	assert.match(screenAnswer(problem, 'axiom cheat : False\ntheorem t (n : Nat) : n + 0 = n := by\n  simp\n')!, /axiom/);
});

// pull lean code from a reply
test('extractLean takes the last lean code block', () => {
	// two lean blocks so last wins
	assert.equal(extractLean('first\n```lean\nA\n```\nthen\n```lean\nB\n```'), 'B\n');
	assert.equal(extractLean('no fences'), 'no fences\n'); // no block so use whole reply
});
