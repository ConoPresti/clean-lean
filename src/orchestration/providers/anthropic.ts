import Anthropic from '@anthropic-ai/sdk';
import { CompletionRequest, CompletionResult, ProviderAdapter } from '../types';
import { fromStatus } from './errors';

/** Native adapter for the Claude Messages API, through the official SDK. */
export class AnthropicAdapter implements ProviderAdapter {
	private readonly client: Anthropic;

	constructor(readonly name: string, apiKey: string, baseURL?: string) {
		this.client = new Anthropic({ apiKey, baseURL });
	}

	async complete(model: string, req: CompletionRequest): Promise<CompletionResult> {
		let res: Anthropic.Message;
		try {
			res = await this.client.messages.create(
				{
					model,
					max_tokens: req.maxOutputTokens ?? 16000,
					system: req.system,
					messages: req.messages.map(m => ({ role: m.role, content: m.content })),
					...(req.effort ? { output_config: { effort: req.effort } } : {}),
				},
				{ signal: req.signal },
			);
		} catch (err) {
			if (err instanceof Anthropic.APIConnectionError) {
				throw fromStatus(this.name, undefined, err.message);
			}
			if (err instanceof Anthropic.APIError) {
				throw fromStatus(this.name, err.status, err.message);
			}
			throw err;
		}
		if (res.stop_reason === 'refusal') {
			// Another lab may answer; let the router fall back.
			throw fromStatus(this.name, undefined, 'model declined the request (stop_reason "refusal")');
		}
		const text = res.content
			.filter((b): b is Anthropic.TextBlock => b.type === 'text')
			.map(b => b.text)
			.join('');
		return {
			text,
			usage: { inputTokens: inputTokens(res.usage), outputTokens: res.usage.output_tokens },
			providerModel: res.model,
			stopReason: res.stop_reason ?? 'unknown',
		};
	}
}

/** Cache reads and writes are input too; count them so costs are not understated. */
function inputTokens(u: Anthropic.Usage): number {
	return u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}
