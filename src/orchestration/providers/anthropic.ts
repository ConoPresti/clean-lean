import Anthropic from '@anthropic-ai/sdk'; // official Claude client library
// shared request and result types
import { CompletionRequest, CompletionResult, ProviderAdapter } from '../types';
import { fromStatus } from './errors'; // turns api errors into our errors

// adapter for the Claude messages api
// uses the official Anthropic library
export class AnthropicAdapter implements ProviderAdapter {
	private readonly client: Anthropic; // client that sends the requests

	// set up the client with key
	constructor(readonly name: string, apiKey: string, baseURL?: string) {
		this.client = new Anthropic({ apiKey, baseURL }); // key plus optional server address
	}

	// send one request to Claude
	async complete(model: string, req: CompletionRequest): Promise<CompletionResult> {
		let res: Anthropic.Message; // the reply from Claude
		try {
			res = await this.client.messages.create( // call the messages api
				{
					model, // which model to use
					max_tokens: req.maxOutputTokens ?? 16000, // reply length cap default 16000
					system: req.system, // optional instructions
					// copy each message across
					messages: req.messages.map(m => ({ role: m.role, content: m.content })),
					// add effort only when asked
					...(req.effort ? { output_config: { effort: req.effort } } : {}),
				},
				{ signal: req.signal }, // lets the caller cancel
			);
		} catch (err) { // the call failed
			if (err instanceof Anthropic.APIConnectionError) { // could not reach the server
				throw fromStatus(this.name, undefined, err.message); // no status so treat as retryable
			}
			if (err instanceof Anthropic.APIError) { // server answered with an error
				throw fromStatus(this.name, err.status, err.message); // status decides if retry helps
			}
			throw err; // unknown error so pass it on
		}
		if (res.stop_reason === 'refusal') { // model refused to answer
			// another lab may answer instead
			// so let the router fall back
			throw fromStatus(this.name, undefined, 'model declined the request (stop_reason "refusal")');
		}
		const text = res.content // join the text parts of reply
			// keep only the text blocks
			.filter((b): b is Anthropic.TextBlock => b.type === 'text')
			.map(b => b.text) // take the text from each
			.join(''); // glue them into one string
		return { // reply in our shared shape
			text, // the joined reply text
			// count input including cached tokens
			usage: { inputTokens: inputTokens(res.usage), outputTokens: res.usage.output_tokens },
			providerModel: res.model, // model the api says it used
			stopReason: res.stop_reason ?? 'unknown', // why it stopped or unknown
		};
	}
}

// cached tokens are input tokens too
// so costs are not too low
function inputTokens(u: Anthropic.Usage): number {
	// plain input plus both cache counts
	return u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}
