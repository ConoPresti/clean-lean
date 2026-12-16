import OpenAI from 'openai';
import { CompletionRequest, CompletionResult, ProviderAdapter } from '../types';
import { fromStatus } from './errors';

/**
 * One adapter for every provider that speaks the OpenAI Chat Completions
 * format: OpenAI itself, Google Gemini's OpenAI endpoint, Mistral, gateways
 * such as OpenRouter or LiteLLM, and self-hosted vLLM servers.
 */
export class OpenAICompatibleAdapter implements ProviderAdapter {
	private readonly client: OpenAI;

	constructor(
		readonly name: string,
		baseURL: string,
		apiKey: string,
		private readonly supportsEffort: (model: string) => boolean = () => false,
	) {
		// Local servers often need no key, but the SDK requires a string.
		this.client = new OpenAI({ baseURL, apiKey: apiKey || 'not-needed' });
	}

	async complete(model: string, req: CompletionRequest): Promise<CompletionResult> {
		const messages: OpenAI.ChatCompletionMessageParam[] = [];
		if (req.system) {
			messages.push({ role: 'system', content: req.system });
		}
		for (const m of req.messages) {
			messages.push({ role: m.role, content: m.content });
		}
		let res: OpenAI.ChatCompletion;
		try {
			res = await this.client.chat.completions.create(
				{
					model,
					messages,
					// max_tokens is the field every compatible server accepts.
					max_tokens: req.maxOutputTokens ?? 16000,
					...(req.effort && this.supportsEffort(model) ? { reasoning_effort: req.effort } : {}),
				},
				{ signal: req.signal },
			);
		} catch (err) {
			if (err instanceof OpenAI.APIConnectionError) {
				throw fromStatus(this.name, undefined, err.message);
			}
			if (err instanceof OpenAI.APIError) {
				throw fromStatus(this.name, err.status, err.message);
			}
			throw err;
		}
		const choice = res.choices[0];
		return {
			text: choice?.message?.content ?? '',
			usage: {
				inputTokens: res.usage?.prompt_tokens ?? 0,
				outputTokens: res.usage?.completion_tokens ?? 0,
			},
			providerModel: res.model,
			stopReason: choice?.finish_reason ?? 'unknown',
		};
	}
}
