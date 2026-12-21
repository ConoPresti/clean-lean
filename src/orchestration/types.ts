// shared types used by every provider
// every lab takes one request shape
// and returns one result shape
// so nothing depends on one provider

// who wrote a chat message
export type Role = 'user' | 'assistant';

// one message in a conversation
export interface ChatMessage {
	role: Role; // user or assistant
	content: string; // the message text
}

// how hard the model should reason
// adapters map it to provider settings
export type Effort = 'low' | 'medium' | 'high';

// everything we send for one call
export interface CompletionRequest {
	system?: string; // optional instructions for the model
	messages: ChatMessage[]; // the conversation so far
	maxOutputTokens?: number; // cap on tokens in the reply
	effort?: Effort; // optional thinking effort level
	signal?: AbortSignal; // lets the caller cancel the call
}

// token counts in one shared form
export interface Usage {
	inputTokens: number; // tokens we sent in
	outputTokens: number; // tokens the model wrote back
}

// what one call gives back
export interface CompletionResult {
	text: string; // the reply text
	usage: Usage; // tokens used by this call
	// model the provider says it used
	providerModel: string;
	stopReason: string; // why the model stopped writing
}

// the one interface every provider implements
// kept small one turn each way
// harnesses like Claude Code fit too
export interface ProviderAdapter {
	readonly name: string; // name of this provider
	// send one request and await reply
	complete(model: string, request: CompletionRequest): Promise<CompletionResult>;
}

// error from a provider call
// router may try the next model
export class ProviderError extends Error {
	// build an error with its details
	constructor(
		message: string, // what went wrong
		readonly provider: string, // which provider failed
		readonly retryable: boolean, // true if another model might work
		readonly status?: number, // http status code if any
	) {
		super(message); // set the normal error message
		this.name = 'ProviderError'; // name shown in stack traces
	}
}
