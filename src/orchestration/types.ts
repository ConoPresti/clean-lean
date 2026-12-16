/**
 * Provider-neutral types for multi-provider orchestration.
 *
 * Every lab (Anthropic, OpenAI, Google, Mistral, a gateway, or a self-hosted
 * open-weight prover) is reached through a ProviderAdapter that takes the same
 * request shape and returns the same result shape, so the router, the swarm
 * and the logs never depend on one provider's API.
 */

export type Role = 'user' | 'assistant';

export interface ChatMessage {
	role: Role;
	content: string;
}

/** Reasoning effort, mapped by each adapter to its provider's own setting. */
export type Effort = 'low' | 'medium' | 'high';

export interface CompletionRequest {
	system?: string;
	messages: ChatMessage[];
	maxOutputTokens?: number;
	effort?: Effort;
	signal?: AbortSignal;
}

/** Token counts normalized across providers. */
export interface Usage {
	inputTokens: number;
	outputTokens: number;
}

export interface CompletionResult {
	text: string;
	usage: Usage;
	/** The model id the provider reports it actually used. */
	providerModel: string;
	stopReason: string;
}

/**
 * The one interface every provider implements. It is deliberately small: one
 * model turn in, one model turn out. Whether the agent loop around it is our
 * own or an existing harness (Claude Code, Mistral Vibe) is left open; a
 * harness can be wrapped as another ProviderAdapter.
 */
export interface ProviderAdapter {
	readonly name: string;
	complete(model: string, request: CompletionRequest): Promise<CompletionResult>;
}

/** An error the router may answer by trying the next fallback model. */
export class ProviderError extends Error {
	constructor(
		message: string,
		readonly provider: string,
		readonly retryable: boolean,
		readonly status?: number,
	) {
		super(message);
		this.name = 'ProviderError';
	}
}
