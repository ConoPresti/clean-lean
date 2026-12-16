# Change Log

All notable changes to the "clean-lean" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

- Cost prediction per sorry and per model, calibrated from logged runs (port of Patrick's `lean_cost.py`), with the command "cLEAN: Estimate cost of sorries (no API calls)".
- The Lean regression set logs each prediction next to the actual cost and Lean's verdict in `.clean-lean/cost-history.jsonl`.
- "cLEAN: Show cost and prediction report": pass rate, dollars per solved proof, call failures and latency per model, and prediction error, band coverage and Brier score.
- Initial release