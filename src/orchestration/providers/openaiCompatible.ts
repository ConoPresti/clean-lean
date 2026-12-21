import OpenAI from 'openai'; // official OpenAI client library
// shared request and result types
import { CompletionRequest, CompletionResult, ProviderAdapter } from '../types';
import { fromStatus } from './errors'; // turns api errors into our errors

// one adapter for OpenAI style apis
// works for OpenAI Gemini and Mistral
// plus gateways like OpenRouter or LiteLLM
// and self hosted vLLM servers
export class OpenAICompatibleAdapter implements ProviderAdapter {
	private readonly client: OpenAI; // client that sends the requests

	// set up client for one server
	constructor(
		readonly name: string, // provider name used in errors
		baseURL: string, // address of the api server
		apiKey: string, // key which may be empty
		// which models accept an effort level
		private readonly supportsEffort: (model: string) => boolean = () => false,
	) {
		// local servers often need no key
		// but the library wants some string
		this.client = new OpenAI({ baseURL, apiKey: apiKey || 'not-needed' });
	}

	// send one request to the server
	async complete(model: string, req: CompletionRequest): Promise<CompletionResult> {
		const messages: OpenAI.ChatCompletionMessageParam[] = []; // messages in OpenAI format
		if (req.system) { // add instructions if given
			messages.push({ role: 'system', content: req.system }); // system message goes first
		}
		for (const m of req.messages) { // then copy each chat message
			messages.push({ role: m.role, content: m.content }); // same role and text
		}
		let res: OpenAI.ChatCompletion; // the reply from the server
		try {
			res = await this.client.chat.completions.create( // call the chat completions api
				{
					model, // which model to use
					messages, // the conversation to send
					// every compatible server accepts max tokens
					max_tokens: req.maxOutputTokens ?? 16000, // reply length cap default 16000
					// send effort only if supported
					...(req.effort && this.supportsEffort(model) ? { reasoning_effort: req.effort } : {}),
				},
				{ signal: req.signal }, // lets the caller cancel
			);
		} catch (err) { // the call failed
			if (err instanceof OpenAI.APIConnectionError) { // could not reach the server
				throw fromStatus(this.name, undefined, err.message); // no status so treat as retryable
			}
			if (err instanceof OpenAI.APIError) { // server answered with an error
				throw fromStatus(this.name, err.status, err.message); // status decides if retry helps
			}
			throw err; // unknown error so pass it on
		}
		const choice = res.choices[0]; // first answer the server gave
		return { // reply in our shared shape
			text: choice?.message?.content ?? '', // answer text or empty if none
			usage: { // token counts zero when missing
				inputTokens: res.usage?.prompt_tokens ?? 0, // tokens we sent in
				outputTokens: res.usage?.completion_tokens ?? 0, // tokens the model wrote back
			},
			providerModel: res.model, // model the server says it used
			stopReason: choice?.finish_reason ?? 'unknown', // why it stopped or unknown
		};
	}
}
