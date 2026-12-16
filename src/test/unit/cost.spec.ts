// tests for cost prediction and measuring
import * as assert from 'node:assert/strict'; // test assertions
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'; // temp files
import { tmpdir } from 'node:os'; // system temp folder
import { join } from 'node:path'; // build file paths
import { test } from 'node:test'; // node test runner
import { runRegression } from '../../orchestration/lean'; // regression runner
import { CostSample, readJsonl, summarize } from '../../orchestration/measure'; // logging and scoring
import {
	BASE_TOKENS, // rough token guess
	calibrate, // learns the correction
	DEFAULT_OUTPUT_SHARE, // output share before runs
	estimateModel, // estimate for one model
	heuristicTokens, // raw guess
	MIN_SIGMA, // smallest spread
	Observation, // one past run
	outputShare, // learned output share
	passProbability, // chance of passing
	predictTokens, // guess to range
	PRIOR_SIGMA, // spread before runs
	usdPerToken, // blended price
} from '../../orchestration/predict';
import { ModelConfig, ModelRegistry } from '../../orchestration/registry'; // model config
import { Orchestrator } from '../../orchestration/router'; // calls models
import { blankCommentsAndStrings, findSorries } from '../../orchestration/sorries'; // sorry finder
import { CompletionRequest, CompletionResult, ProviderAdapter } from '../../orchestration/types'; // provider types

// numbers equal up to rounding
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);

// sample lean file with five sorries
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
	const found = findSorries(LEAN, 'Sample.lean'); // scan the sample
	assert.deepEqual(
		found.map(s => [s.line, s.name]), // line and name pairs
		[[7, 'sum_odd'], [11, 'helper'], [15, 'example'], [17, 'f'], [19, 'instance']], // file order
	);
	assert.ok(found.every(s => s.file === 'Sample.lean' && s.fileLength === LEAN.length)); // file info kept
});

test('heuristicTokens gives the same numbers as the lean_cost.py sketch it starts from', () => {
	// numbers printed by the python sketch
	const python = [258691.25, 165941.24999999997, 241441.25, 161691.25, 158441.24999999997];
	const ours = findSorries(LEAN).map(s => heuristicTokens(s.context, s.fileLength)); // our guesses
	ours.forEach((h, i) => close(h, python[i])); // must match
});

test('nested block comments and strings do not hide or invent sorries', () => {
	const src = [
		'/- outer /- inner -/ still a comment: sorry -/', // nested comment
		'def msg : String := "sorry -- not a comment"', // string with sorry
		'def q : Char := \'"\'', // quote character literal
		'theorem real : True := by', // real declaration
		'  sorry', // the only real sorry
	].join('\n');
	const blanked = blankCommentsAndStrings(src); // hide comments and strings
	assert.equal(blanked.length, src.length); // same length
	assert.equal(blanked.split('\n').length, src.split('\n').length); // same lines
	assert.deepEqual(findSorries(src).map(s => [s.line, s.name]), [[5, 'real']]); // only the real one
});

test('heuristicTokens is BASE * (1 + len/600 + 0.25 * hard + fileLen/40000)', () => {
	close(heuristicTokens('', 0), BASE_TOKENS); // empty means base
	close(heuristicTokens('x'.repeat(600), 40_000), BASE_TOKENS * 3); // length and file size
	close(heuristicTokens('∀ ∃ induction', 0), BASE_TOKENS * (1 + 13 / 600 + 0.75)); // three hard symbols
});

// build one past run
const obs = (modelId: string, heuristic: number, tokens: number, extra: Partial<Observation> = {}): Observation => ({ modelId, heuristic, tokens, ...extra });

test('calibrate starts uncalibrated, then pools, then uses the model\'s own runs', () => {
	assert.deepEqual(calibrate([], 'm'), { mu: 0, sigma: PRIOR_SIGMA, runs: 0, basis: 'none' }); // no runs

	const others = [obs('x', 100, 10), obs('x', 100, 10), obs('x', 100, 10)]; // runs on another model
	const pooled = calibrate([...others, obs('m', 100, 1000)], 'm'); // only one own run
	assert.equal(pooled.basis, 'pooled'); // borrows all runs
	assert.equal(pooled.runs, 4); // four runs used

	const own = calibrate([...others, obs('m', 100, 200), obs('m', 100, 200), obs('m', 100, 200)], 'm'); // three own runs
	assert.equal(own.basis, 'model'); // uses its own
	close(own.mu, Math.log(2)); // runs used twice the guess
	assert.equal(own.sigma, MIN_SIGMA); // identical runs keep the floor
});

test('predictTokens gives a one-sigma band around the median and a larger mean', () => {
	const t = predictTokens(1000, { mu: Math.log(0.5), sigma: 1, runs: 5, basis: 'model' }); // half the guess
	close(t.median, 500); // typical run
	close(t.low, 500 / Math.E); // one spread down
	close(t.high, 500 * Math.E); // one spread up
	close(t.mean, 500 * Math.exp(0.5)); // mean above median
});

test('outputShare and usdPerToken blend input and output prices', () => {
	assert.equal(outputShare([], 'm'), DEFAULT_OUTPUT_SHARE); // default before runs
	const h = [obs('m', 1, 100, { inputTokens: 90, outputTokens: 10 }), obs('m', 1, 100, { inputTokens: 70, outputTokens: 30 })]; // two runs
	close(outputShare(h, 'm'), 0.2); // forty of two hundred
	close(usdPerToken({ inputPerMTok: 4, outputPerMTok: 20 }, 0.2), (0.8 * 4 + 0.2 * 20) / 1e6); // blended price
});

test('passProbability is Laplace-smoothed per model', () => {
	assert.deepEqual(passProbability([], 'm'), { p: 0.5, runs: 0 }); // half before runs
	const h = [obs('m', 1, 1, { passed: true }), obs('m', 1, 1, { passed: true }), obs('m', 1, 1, { passed: false }), obs('x', 1, 1, { passed: false })]; // mixed results
	assert.deepEqual(passProbability(h, 'm'), { p: 3 / 5, runs: 3 }); // other model ignored
});

// build a model config
const model = (over: Partial<ModelConfig> = {}): ModelConfig => ({
	id: 'm', provider: 'p', model: 'm-1', inputPerMTok: 4, outputPerMTok: 20, contextTokens: 1, supportsTools: true, supportsEffort: true, ...over,
});

test('estimateModel totals expected values and divides by the chance of passing', () => {
	const sorries = findSorries(LEAN); // five sorries
	const e = estimateModel(model(), sorries, []); // no history
	assert.equal(e.items.length, 5); // one per sorry
	assert.equal(e.pPass, 0.5); // half before runs
	const meanTotal = e.items.reduce((s, i) => s + i.tokens.mean, 0); // sum of means
	close(e.totalTokens, meanTotal); // total uses means
	close(e.totalUsd, meanTotal * usdPerToken(model(), DEFAULT_OUTPUT_SHARE)); // dollars from price
	close(e.usdPerSolved, e.totalUsd / (0.5 * 5)); // divided by expected passes
	assert.equal(estimateModel(model({ inputPerMTok: 0, outputPerMTok: 0 }), sorries, []).usdPerSolved, 0); // free model costs nothing
});

// build a logged attempt
const sample = (over: Partial<CostSample>): CostSample => ({
	time: '2026-12-16T00:00:00Z', source: 'test', requested: 'm', modelId: 'm', provider: 'p', file: 'f.lean', line: 1, name: 't',
	heuristic: 1000, predicted: { low: 50, median: 100, high: 200, mean: 120 }, pPass: 0.5,
	inputTokens: 90, outputTokens: 10, tokens: 100, costUsd: 0.01, passed: true, ...over,
});

test('summarize scores cost per solved proof and the predictions made before each run', () => {
	const [r] = summarize([
		sample({ tokens: 100, passed: true, pPass: 0.8 }), // on target and passed
		sample({ tokens: 400, passed: false, pPass: 0.8 }), // four times over and failed
		sample({ requested: 'other', tokens: 100000, passed: false }), // fallback run not scored
	]);
	assert.equal(r.runs, 3); // all three counted
	assert.equal(r.passed, 1); // one passed
	close(r.usdPerSolved, 0.03); // three cents per solve
	assert.equal(r.scored, 2); // fallback left out
	close(r.bias!, (Math.log(1) + Math.log(4)) / 2); // average log miss
	close(r.errorFactor!, Math.exp(Math.log(4) / 2)); // typical miss size
	assert.equal(r.bandCoverage, 0.5); // one of two in range
	close(r.brier!, (0.2 ** 2 + 0.8 ** 2) / 2); // pass guess error
});

test('summarize ranks models by cost per solved proof, with no solves last', () => {
	const order = summarize([
		sample({ modelId: 'none', requested: 'none', passed: false }), // never solved
		sample({ modelId: 'dear', requested: 'dear', costUsd: 1 }), // expensive
		sample({ modelId: 'cheap', requested: 'cheap', costUsd: 0.001 }), // cheap
	]).map(r => r.modelId);
	assert.deepEqual(order, ['cheap', 'dear', 'none']); // cheapest first
	assert.equal(summarize([sample({ passed: false })])[0].usdPerSolved, Infinity); // no solves is infinite
});

test('readJsonl skips blank and broken lines and reads a missing file as empty', () => {
	const dir = mkdtempSync(join(tmpdir(), 'clean-lean-test-')); // temp folder
	try {
		const path = join(dir, 'h.jsonl'); // log path
		assert.deepEqual(readJsonl(path), []); // missing file is empty
		writeFileSync(path, '{"a":1}\n\nnot json\n{"a":2}\n'); // good blank bad good
		assert.deepEqual(readJsonl<{ a: number }>(path), [{ a: 1 }, { a: 2 }]); // only good lines
	} finally {
		rmSync(dir, { recursive: true, force: true }); // clean up
	}
});

test('runRegression predicts before each call and logs the actual cost next to it', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'clean-lean-test-')); // temp folder
	try {
		writeFileSync(join(dir, 'a.lean'), 'theorem a (n : Nat) : n + 0 = n := by\n  sorry\n'); // first problem
		writeFileSync(join(dir, 'b.lean'), 'theorem b (n : Nat) : 0 + n = n := by\n  sorry\n'); // second problem
		const reply = (src: string): CompletionResult => ({ // fake model reply
			text: '```lean\n' + src + '```', // answer in a lean block
			usage: { inputTokens: 900, outputTokens: 100 }, // fixed usage
			providerModel: 'x', // reported model
			stopReason: 'end', // finished normally
		});
		const adapter: ProviderAdapter = { // fake provider
			name: 'a',
			async complete(_model: string, req: CompletionRequest) {
				const stmt = /theorem[\s\S]*?:=/.exec(req.messages[0].content)![0]; // copy the statement back
				return reply(`${stmt} by\n  simp\n`); // with a simple proof
			},
		};
		const registry = new ModelRegistry({
			providers: { a: { kind: 'anthropic', apiKeyEnv: 'A_KEY' } }, // one provider
			models: [model({ provider: 'a' })], // one model
		});
		const orch = new Orchestrator(registry, { adapterFor: () => adapter }); // use the fake
		const logged: CostSample[] = []; // samples written
		const history: Observation[] = []; // history grows here
		// no lean here so checks fail
		const rows = await runRegression(orch, ['m'], dir, { leanPath: join(dir, 'no-lean'), history, onSample: s => logged.push(s) });

		assert.equal(rows.length, 2); // two problems
		assert.equal(logged.length, 2); // two samples
		assert.equal(history.length, 2); // history grew
		const [first, second] = logged; // both samples
		assert.equal(first.tokens, 1000); // input plus output
		assert.equal(first.name, 'a'); // first declaration
		assert.equal(first.passed, false); // lean was missing
		close(first.costUsd, (900 * 4 + 100 * 20) / 1e6); // dollars from prices
		assert.equal(first.pPass, 0.5); // half before runs
		assert.ok(second.predicted.median < first.predicted.median / 10); // learned from the first run
		assert.equal(second.pPass, 1 / 3); // one failure seen
		assert.equal(rows[1].predictedTokens, second.predicted.median); // row shows the prediction
	} finally {
		rmSync(dir, { recursive: true, force: true }); // clean up
	}
});
