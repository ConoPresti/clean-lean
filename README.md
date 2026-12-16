# cLEAN

A VS Code extension for running Lean 4 proving agents across more than one AI
lab. This first piece is the multi-provider layer from the "Multiple Provider
Orchestration" page: one config file of models, one adapter per API style,
fallbacks across providers, a call log, the 12/4 swarm wired to models, and a
small Lean regression set to check models with.

## Layout

| Path | What it does |
| --- | --- |
| `config/models.json` | The model registry: providers, pinned model ids, prices, context size, tool and effort support, fallbacks, and the swarm layout. Change models here, not in code. |
| `src/orchestration/types.ts` | Provider-neutral request and result types and the `ProviderAdapter` interface. |
| `src/orchestration/providers/anthropic.ts` | Native Claude adapter (official `@anthropic-ai/sdk`). |
| `src/orchestration/providers/openaiCompatible.ts` | One adapter for every OpenAI-style API (official `openai` SDK): OpenAI, Gemini's OpenAI endpoint, Mistral, OpenRouter, LiteLLM, self-hosted vLLM. |
| `src/orchestration/registry.ts` | Loads and validates the config; resolves fallback chains. |
| `src/orchestration/router.ts` | `Orchestrator`: calls a model by id, falls back on retryable errors, keeps a run budget, logs every call. |
| `src/orchestration/cost.ts` | Per-call cost, $c = t_{in} p_{in} + t_{out} p_{out}$. |
| `src/orchestration/swarm.ts` | Builds the confirmation manager, sub-managers M1..Mk and worker pools from config; `fanOut` runs a worker pool with a concurrency limit. |
| `src/orchestration/lean.ts` | Checks answers with the Lean compiler and runs the regression set, logging a cost prediction before each call next to the result. |
| `src/orchestration/sorries.ts` | Finds each `sorry` in a Lean file and the declaration it sits in. |
| `src/orchestration/predict.ts` | Predicts tokens, dollars and the chance of passing per sorry and per model, calibrated from past runs. |
| `src/orchestration/measure.ts` | Scores runs: pass rate, dollars per solved proof, and how good the predictions were. |
| `bench/lean/` | The Lean regression problems. |

## Commands

- **cLEAN: Show model registry and swarm**: lists models, prices, fallbacks, which API keys are set, and the swarm tree (no API calls).
- **cLEAN: Test provider connections**: one short call per chosen model (costs a little).
- **cLEAN: Run Lean regression set**: sends each problem to each chosen model and checks the answers with `lean`.
- **cLEAN: Estimate cost of sorries (no API calls)**: for the open Lean file, predicts tokens (with a range), dollars and the chance of passing for each sorry on each chosen model, and ranks the models by expected dollars per proof that compiles.
- **cLEAN: Show cost and prediction report**: from the cost history, each model's pass rate, dollars per solved proof, and how far off the predictions were.

## API keys

Keys are read from environment variables named in `config/models.json`
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `MISTRAL_API_KEY`,
`OPENROUTER_API_KEY`). They are never written to config or logs. Set them in
the shell you launch VS Code from. A provider whose key is missing is skipped
and its fallbacks are tried.

## Settings

- `cleanLean.modelsConfig`: path of the registry, relative to the workspace (default `config/models.json`).
- `cleanLean.budgetUsd`: stop calling models once a run has spent this much (0 means no limit).
- `cleanLean.leanPath`: path to `lean` if it is not on PATH.

Every call is appended to `.clean-lean/calls.jsonl` in the workspace: agent,
provider, model, tokens, cost, latency, success, and whether Lean accepted the
answer.

## Measuring and predicting cost

Each proof attempt in the regression set is appended to
`.clean-lean/cost-history.jsonl` with the prediction made before the call,
the tokens and dollars it actually used, and Lean's verdict. Predictions start
from a heuristic guess $h$ per sorry (longer, harder-looking declarations in
bigger files cost more) and are corrected by past runs of the same model: with
$\mu$ and $\sigma$ the mean and spread of $\ln(t_{\text{actual}} / h)$, the
typical run is $h e^{\mu}$ and the range is $h e^{\mu \pm \sigma}$. Totals add
up the expected value $h e^{\mu + \sigma^2/2}$, since a few runs cost far more
than the typical one. Dollars use each model's input and output prices, and
the chance of passing is $(s + 1) / (n + 2)$ for $s$ passes in $n$ runs. Until
a model has three runs it borrows the calibration of all models, and with no
runs at all the estimate is marked as an uncalibrated guess.

The report scores the predictions: bias, typical error factor, how often the
actual tokens fell inside the range (about 68% when calibrated), and the Brier
score $\frac{1}{n}\sum_i (p_i - o_i)^2$ of the predicted chance of passing
(0.25 is a coin flip).

The regression problems are small, so a calibration learned on them will not
carry over to Mathlib-sized proofs, and the starting guess assumes a
multi-turn agent session, so the first predictions for one-call regression
runs come out high until a few runs are logged.

## Keeping models current

1. Update a model's id, price, and `verifiedOn` in `config/models.json` from its `source` page.
2. Run **Show model registry** to catch config errors.
3. Run **Run Lean regression set** on the changed model and compare with earlier results.

## Development

```sh
npm install
npm run test:unit   # orchestration tests, no VS Code or API keys needed
npm run compile     # type check, lint, bundle
```
