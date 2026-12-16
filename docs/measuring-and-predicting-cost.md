# Measuring and predicting cost

Research notes on Patrick's discussion points from the 12/4/2026 whiteboard
session (Notion: "Meeting Notes 12/4/2026", section 4, and "Measuring &
Predicting Cost - Patrick"):

- **How is this measured?** What metric defines a good research run.
- **Prediction**: using the system to make predictions, possibly as the evaluation method.
- **Connect different models / labs**: running agents from more than one provider in the same system.

The points are split into five questions below, five bullets each. The last
section maps them to the code.

## 1. How do we measure whether a run was good?

- Lean is the referee: a proof counts only if it compiles with no `sorry` and no new `axiom`, whichever lab wrote it.
- The main quality number is the pass rate: the share of sorries a model closes.
- The main cost number is dollars per solved proof, $\text{CPS} = \frac{\sum_i c_i}{\#\text{passed}}$, which penalizes cheap models that rarely succeed.
- Always report a pass rate together with its budget: top agentic Lean provers have spent around 50 USD per Putnam problem, so a score means little without its cost.
- Also track each lab's reliability from the call log: failed calls, fallbacks and latency.

## 2. How do we predict what a run will cost before it starts?

- Start from a cheap guess $h$ per sorry: longer declarations, harder symbols ($\forall$, $\exists$, $\sum$, `induction`) and bigger files cost more.
- Correct the guess with past runs: $\hat t = h \cdot e^{\mu}$, where $\mu$ is the mean of $\ln(t_{\text{actual}} / h)$ over logged runs.
- Give a range, not one number: reruns of the same task typically differ by about 2x in tokens, so report $h\,e^{\mu \pm \sigma}$.
- Input tokens drive the bill in agent runs (well over 90% of tokens), because every turn resends the whole context.
- Models tend to underestimate their own token use, so calibrate from logged runs instead of trusting self-reports.

## 3. Can prediction itself be the evaluation method?

- Yes: predict the cost and the chance of passing before each run, then score the prediction once Lean gives its verdict.
- Score pass predictions with the Brier score $\frac{1}{n}\sum_i (p_i - o_i)^2$: always guessing 0.5 scores 0.25, and lower is better.
- Score cost predictions by how often the actual tokens land inside the predicted band: about 68% for a one-sigma band.
- Forecasting benchmarks such as ForecastBench use the same idea, since questions about the future cannot be in any model's training data.
- A system that predicts its own cost and success well is one we can trust with a budget.

## 4. How do we connect agents from different labs?

- Put every lab behind one small interface: one request in, one answer and its token counts out.
- Most labs and gateways (OpenAI, Gemini, Mistral, OpenRouter, LiteLLM, vLLM) accept the OpenAI chat format, so one adapter covers them; Claude has its own.
- Keep models, prices and fallbacks in one config file, so changing a model is a config change rather than a code change.
- Give each lab its own calibration: the same sorry costs a different number of tokens on different models.
- Put the confirmation manager on a different lab than its workers, so it is less likely to share their blind spots.

## 5. How do we pick the right model for each job?

- Rank models by expected dollars per solved proof, $\frac{\mathbb{E}[\text{cost}]}{P(\text{pass})}$, not by price per token.
- Routing picks one model before the call (RouteLLM); a cascade tries a cheap model first and escalates when it fails (FrugalGPT).
- Lean makes cascades cheap: the compiler spots a failed proof at almost no cost, so escalate only then.
- Spending more is not always better: in agent studies, higher token use did not reliably buy higher accuracy.
- A 2026 router for agentic Lean provers cut compute cost by roughly a quarter at the same solve rate on a PutnamBench subset.

## How this maps to the code

| Question | Where | What it does |
| --- | --- | --- |
| 1 | `src/orchestration/measure.ts` | `summarize` gives pass rate, dollars per solved proof and median tokens per model; `summarizeCalls` gives failures, spend and latency per model from the call log. |
| 2 | `src/orchestration/sorries.ts`, `src/orchestration/predict.ts` | Finds each sorry and its declaration, applies Patrick's heuristic, and calibrates it per model from past runs. |
| 3 | `src/orchestration/lean.ts`, `src/orchestration/measure.ts` | The regression runner records its prediction before each call next to the actual result; the report scores bias, error factor, band coverage and Brier score. |
| 4 | `config/models.json`, `src/orchestration/predict.ts` | Calibration and pass rates are kept per model id; dollars use each model's own prices. |
| 5 | `cLEAN: Estimate cost of sorries` | Ranks the chosen models by expected dollars per proof that compiles. Routing and cascades themselves are not built yet. |

### The prediction, in full

For a sorry with heuristic guess $h$ and logged runs $j$ with ratios
$r_j = \ln(t_j / h_j)$:

$$
\mu = \frac{1}{n}\sum_{j=1}^{n} r_j, \qquad \sigma = \max\big(\operatorname{sd}(r), 0.25\big)
$$

with $\sigma = 1$ while there are fewer than three runs. A model uses its own
runs once it has three, and the runs of all models before that. Then

$$
t_{\text{low}} = h\,e^{\mu - \sigma}, \quad t_{\text{median}} = h\,e^{\mu}, \quad t_{\text{high}} = h\,e^{\mu + \sigma}, \quad \mathbb{E}[t] = h\,e^{\mu + \sigma^2/2}.
$$

Totals add up $\mathbb{E}[t]$ rather than the medians, because a few runs cost
far more than the typical one and the sum of medians comes in low. Dollars use
the model's blended price $p = (1 - f)\,p_{\text{in}} + f\,p_{\text{out}}$, with
$f$ the model's logged output share (0.03 before it has runs). The chance of
passing is $\hat p = \frac{s + 1}{n + 2}$ for $s$ passes in $n$ runs.

### Changes from Patrick's script

- Nested block comments and string literals are blanked before searching, so a `sorry` in either is no longer counted.
- Calibration is per model, falling back to all models' runs, instead of one pool.
- Dollars come from each model's prices instead of the median dollars per token of past runs.
- Totals use the expected value, not the sum of medians.
- A pass probability is predicted and scored, and every prediction is logged next to its result.
- Not ported yet: the `--run` loop that calls `claude -p` on each sorry of a real project. Runs come from the Lean regression set for now.

### Known limits

- The bench problems are tiny, so a calibration learned on them will not transfer to Mathlib-sized proofs. Add harder problems to `bench/lean/` to calibrate for real work.
- The regression runner makes one model call per problem, while the base guess of 150,000 tokens assumes a multi-turn agent session, so the first predictions run high until a few runs are logged.
- Token prices of 0 (self-hosted models, free tiers) leave out GPU and plan costs.

## Sources

- [How Do AI Agents Spend Your Money? Analyzing and Predicting Token Consumption in Agentic Coding Tasks](https://arxiv.org/abs/2604.22750), 2026: run-to-run variance, input share of tokens, self-prediction bias.
- [ForecastBench: A Dynamic Benchmark of AI Forecasting Capabilities](https://arxiv.org/abs/2409.19839), ICLR 2025: forecasting as a contamination-free evaluation, Brier scoring.
- [FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance](https://arxiv.org/abs/2305.05176), 2023: cascades.
- [RouteLLM: Learning to Route LLMs with Preference Data](https://arxiv.org/abs/2406.18665), 2024: routing.
- [A Unified Approach to Routing and Cascading for LLMs](https://arxiv.org/abs/2410.10347), 2024.
- [Optimizing the Cost-Quality Tradeoff of Agentic Theorem Provers in Lean](https://arxiv.org/abs/2606.04883), 2026: cost-aware routing for Lean provers, and the per-problem dollar figures it cites.
- Claude Code docs: [cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking) and [headless mode](https://code.claude.com/docs/en/headless).
