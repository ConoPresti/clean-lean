# Lean regression set

A few small Lean 4 problems (core Lean only, no Mathlib) that every model in
`config/models.json` should be able to solve. Rerun the set whenever a model is
added, swapped, or its provider changes something, and compare pass rates and
cost per model.

Each file states one theorem and leaves its proof as `sorry`. A model passes a
problem when its answer keeps the statement unchanged, contains no `sorry` or
new `axiom`, and compiles with `lean`.

Run it from VS Code with **cLEAN: Run Lean regression set**. It needs `lean`
on your PATH (install with elan) and API keys in environment variables.
