// Cost prediction and measurement tests (node:test), no VS Code needed: npm run test:unit
import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runRegression } from '../../orchestration/lean';
import { CostSample, readJsonl, summarize, summarizeCalls } from '../../orchestration/measure';
import {
	BASE_TOKENS,
	calibrate,
	DEFAULT_OUTPUT_SHARE,
	estimateModel,
	heuristicTokens,
	MIN_SIGMA,
	Observation,
	outputShare,
	passProbability,
	predictTokens,
	PRIOR_SIGMA,
	usdPerToken,
} from '../../orchestration/predict';
import { ModelConfig, ModelRegistry } from '../../orchestration/registry';
import { CallRecord, Orchestrator } from '../../orchestration/router';
import { blankCommentsAndStrings, findSorries } from '../../orchestration/sorries';
import { CompletionRequest, CompletionResult, ProviderAdapter } from '../../orchestration/types';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);

const LEAN = `import Mathlib

/-- The sum of the first n odd numbers is n squared. -/
theorem sum_odd (n : ℕ) : ∑ i in Finset.range n, (2 * i + 1) = n ^ 2 := by
  induction n with
  | zero => simp
  | succ k ih => sorry

-- a helper, proved later: sorry
@[simp] private lemma helper (x : ℕ) : x + 0 = x := by
  sorry

example : ∀ x : ℕ, x ≤ x + 1 := by
  intro x
  cases x <;> sorry

noncomputable def f : ℕ → ℕ := fun _ => sorry

instance : Inhabited ℕ := ⟨sorry⟩
`;

test('findSorries gives the line and enclosing declaration of each sorry, skipping comments', () => {
	const found = findSorries(LEAN, 'Sample.lean');
	assert.deepEqual(
		found.map(s => [s.line, s.name]),
		[[7, 'sum_odd'], [11, 'helper'], [15, 'example'], [17, 'f'], [19, 'instance']],
	);
	assert.ok(found.every(s => s.file === 'Sample.lean' && s.fileLength === LEAN.length));
});

test('heuristics match the output of Patrick\'s lean_cost.py on the same file', () => {
	// python: [find_sorries("Sample.lean")] with the script from the Notion page
	const python = [258691.25, 165941.24999999997, 241441.25, 161691.25, 158441.24999999997];
	const ours = findSorries(LEAN).map(s => heuristicTokens(s.context, s.fileLength));
	ours.forEach((h, i) => close(h, python[i]));
});

test('nested block comments and strings do not hide or invent sorries', () => {
	const src = [
		'/- outer /- inner -/ still a comment: sorry -/',
		'def msg : String := "sorry -- not a comment"',
		'def q : Char := \'"\'',
		'theorem real : True := by',
		'  sorry',
	].join('\n');
	const blanked = blankCommentsAndStrings(src);
	assert.equal(blanked.length, src.length);
	assert.equal(blanked.split('\n').length, src.split('\n').length);
	assert.deepEqual(findSorries(src).map(s => [s.line, s.name]), [[5, 'real']]);
});

test('heuristicTokens is BASE * (1 + len/600 + 0.25 * hard + fileLen/40000)', () => {
	close(heuristicTokens('', 0), BASE_TOKENS);
	close(heuristicTokens('x'.repeat(600), 40_000), BASE_TOKENS * 3);
	close(heuristicTokens('∀ ∃ induction', 0), BASE_TOKENS * (1 + 13 / 600 + 0.75));
});

const obs = (modelId: string, heuristic: number, tokens: number, extra: Partial<Observation> = {}): Observation => ({ modelId, heuristic, tokens, ...extra });

test('calibrate starts uncalibrated, then pools, then uses the model\'s own runs', () => {
	assert.deepEqual(calibrate([], 'm'), { mu: 0, sigma: PRIOR_SIGMA, runs: 0, basis: 'none' });

	const others = [obs('x', 100, 10), obs('x', 100, 10), obs('x', 100, 10)];
	const pooled = calibrate([...others, obs('m', 100, 1000)], 'm');
	assert.equal(pooled.basis, 'pooled');
	assert.equal(pooled.runs, 4);

	const own = calibrate([...others, obs('m', 100, 200), obs('m', 100, 200), obs('m', 100, 200)], 'm');
	assert.equal(own.basis, 'model');
	close(own.mu, Math.log(2));
	assert.equal(own.sigma, MIN_SIGMA); // identical runs still keep the floor
});

test('predictTokens gives a one-sigma band around the median and a larger mean', () => {
	const t = predictTokens(1000, { mu: Math.log(0.5), sigma: 1, runs: 5, basis: 'model' });
	close(t.median, 500);
	close(t.low, 500 / Math.E);
	close(t.high, 500 * Math.E);
	close(t.mean, 500 * Math.exp(0.5));
});

test('outputShare and usdPerToken blend input and output prices', () => {
	assert.equal(outputShare([], 'm'), DEFAULT_OUTPUT_SHARE);
	const h = [obs('m', 1, 100, { inputTokens: 90, outputTokens: 10 }), obs('m', 1, 100, { inputTokens: 70, outputTokens: 30 })];
	close(outputShare(h, 'm'), 0.2);
	close(usdPerToken({ inputPerMTok: 4, outputPerMTok: 20 }, 0.2), (0.8 * 4 + 0.2 * 20) / 1e6);
});

test('passProbability is Laplace-smoothed per model', () => {
	assert.deepEqual(passProbability([], 'm'), { p: 0.5, runs: 0 });
	const h = [obs('m', 1, 1, { passed: true }), obs('m', 1, 1, { passed: true }), obs('m', 1, 1, { passed: false }), obs('x', 1, 1, { passed: false })];
	assert.deepEqual(passProbability(h, 'm'), { p: 3 / 5, runs: 3 });
});

const model = (over: Partial<ModelConfig> = {}): ModelConfig => ({
	id: 'm', provider: 'p', model: 'm-1', inputPerMTok: 4, outputPerMTok: 20, contextTokens: 1, supportsTools: true, supportsEffort: true, ...over,
});

test('estimateModel totals expected values and divides by the chance of passing', () => {
	const sorries = findSorries(LEAN);
	const e = estimateModel(model(), sorries, []);
	assert.equal(e.items.length, 5);
	assert.equal(e.pPass, 0.5);
	const meanTotal = e.items.reduce((s, i) => s + i.tokens.mean, 0);
	close(e.totalTokens, meanTotal);
	close(e.totalUsd, meanTotal * usdPerToken(model(), DEFAULT_OUTPUT_SHARE));
	close(e.usdPerSolved, e.totalUsd / (0.5 * 5));
	assert.equal(estimateModel(model({ inputPerMTok: 0, outputPerMTok: 0 }), sorries, []).usdPerSolved, 0);
});

const sample = (over: Partial<CostSample>): CostSample => ({
	time: '2026-12-16T00:00:00Z', source: 'test', requested: 'm', modelId: 'm', provider: 'p', file: 'f.lean', line: 1, name: 't',
	heuristic: 1000, predicted: { low: 50, median: 100, high: 200, mean: 120 }, pPass: 0.5,
	inputTokens: 90, outputTokens: 10, tokens: 100, costUsd: 0.01, passed: true, ...over,
});

test('summarize scores cost per solved proof and the predictions made before each run', () => {
	const [r] = summarize([
		sample({ tokens: 100, passed: true, pPass: 0.8 }),
		sample({ tokens: 400, passed: false, pPass: 0.8 }),
		// Served by a fallback: counts as spend, not as a scored prediction.
		sample({ requested: 'other', tokens: 100000, passed: false }),
	]);
	assert.equal(r.runs, 3);
	assert.equal(r.passed, 1);
	close(r.usdPerSolved, 0.03);
	assert.equal(r.scored, 2);
	close(r.bias!, (Math.log(1) + Math.log(4)) / 2);
	close(r.errorFactor!, Math.exp(Math.log(4) / 2));
	assert.equal(r.bandCoverage, 0.5);
	close(r.brier!, (0.2 ** 2 + 0.8 ** 2) / 2);
});

test('summarize ranks models by cost per solved proof, with no solves last', () => {
	const order = summarize([
		sample({ modelId: 'none', requested: 'none', passed: false }),
		sample({ modelId: 'dear', requested: 'dear', costUsd: 1 }),
		sample({ modelId: 'cheap', requested: 'cheap', costUsd: 0.001 }),
	]).map(r => r.modelId);
	assert.deepEqual(order, ['cheap', 'dear', 'none']);
	assert.equal(summarize([sample({ passed: false })])[0].usdPerSolved, Infinity);
});

test('summarizeCalls reports failures, spend and latency per model', () => {
	const rec = (modelId: string, ok: boolean, latencyMs: number, costUsd: number): CallRecord => ({
		id: 1, time: '', requested: modelId, modelId, provider: 'p', model: modelId, inputTokens: 0, outputTokens: 0, costUsd, latencyMs, ok,
	});
	const [c] = summarizeCalls([rec('a', true, 100, 0.5), rec('a', false, 300, 0), rec('a', true, 200, 0.25)]);
	assert.deepEqual(c, { modelId: 'a', provider: 'p', calls: 3, failed: 1, totalUsd: 0.75, medianLatencyMs: 200 });
});

test('readJsonl skips blank and broken lines and reads a missing file as empty', () => {
	const dir = mkdtempSync(join(tmpdir(), 'clean-lean-test-'));
	try {
		const path = join(dir, 'h.jsonl');
		assert.deepEqual(readJsonl(path), []);
		writeFileSync(path, '{"a":1}\n\nnot json\n{"a":2}\n');
		assert.deepEqual(readJsonl<{ a: number }>(path), [{ a: 1 }, { a: 2 }]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('runRegression predicts before each call and logs the actual cost next to it', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'clean-lean-test-'));
	try {
		writeFileSync(join(dir, 'a.lean'), 'theorem a (n : Nat) : n + 0 = n := by\n  sorry\n');
		writeFileSync(join(dir, 'b.lean'), 'theorem b (n : Nat) : 0 + n = n := by\n  sorry\n');
		const reply = (src: string): CompletionResult => ({
			text: '```lean\n' + src + '```',
			usage: { inputTokens: 900, outputTokens: 100 },
			providerModel: 'x',
			stopReason: 'end',
		});
		const adapter: ProviderAdapter = {
			name: 'a',
			async complete(_model: string, req: CompletionRequest) {
				// Echo the statement back with a proof so the answer passes screening.
				const stmt = /theorem[\s\S]*?:=/.exec(req.messages[0].content)![0];
				return reply(`${stmt} by\n  simp\n`);
			},
		};
		const registry = new ModelRegistry({
			providers: { a: { kind: 'anthropic', apiKeyEnv: 'A_KEY' } },
			models: [model({ provider: 'a' })],
		});
		const orch = new Orchestrator(registry, { adapterFor: () => adapter });
		const logged: CostSample[] = [];
		const history: Observation[] = [];
		// No lean binary at this path, so the compile check fails; cost and prediction are still recorded.
		const rows = await runRegression(orch, ['m'], dir, { leanPath: join(dir, 'no-lean'), history, onSample: s => logged.push(s) });

		assert.equal(rows.length, 2);
		assert.equal(logged.length, 2);
		assert.equal(history.length, 2);
		const [first, second] = logged;
		assert.equal(first.tokens, 1000);
		assert.equal(first.name, 'a');
		assert.equal(first.passed, false);
		close(first.costUsd, (900 * 4 + 100 * 20) / 1e6);
		assert.equal(first.pPass, 0.5);
		// The second problem is predicted from the first run: much lower than the agent-scale guess.
		assert.ok(second.predicted.median < first.predicted.median / 10);
		assert.equal(second.pPass, 1 / 3);
		assert.equal(rows[1].predictedTokens, second.predicted.median);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
