import { ModelConfig } from './registry';
import { Usage } from './types';

/**
 * Cost of one call: c = t_in * p_in + t_out * p_out, with prices per million
 * tokens. Summed over every call this gives the spend checked against the
 * run budget B.
 */
export function callCost(model: Pick<ModelConfig, 'inputPerMTok' | 'outputPerMTok'>, usage: Usage): number {
	return (usage.inputTokens * model.inputPerMTok + usage.outputTokens * model.outputPerMTok) / 1_000_000;
}
