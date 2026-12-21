import { ModelConfig } from './registry'; // model prices live here
import { Usage } from './types'; // token counts from a call

// price of one model call
// input and output tokens times prices
// prices are per million tokens
// totals are checked against the budget
export function callCost(model: Pick<ModelConfig, 'inputPerMTok' | 'outputPerMTok'>, usage: Usage): number {
	// add both then scale per million
	return (usage.inputTokens * model.inputPerMTok + usage.outputTokens * model.outputPerMTok) / 1_000_000;
}
