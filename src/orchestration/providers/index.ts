import { ModelRegistry } from '../registry'; // list of providers and models
import { ProviderAdapter } from '../types'; // shape every adapter follows
import { AnthropicAdapter } from './anthropic'; // adapter for Claude
import { missingKey } from './errors'; // error for a missing key
import { OpenAICompatibleAdapter } from './openaiCompatible'; // adapter for OpenAI style apis

// environment variables by name
export type Env = Record<string, string | undefined>;

// build the adapter for one provider
// reading its key from the environment
export function createAdapter(registry: ModelRegistry, providerName: string, env: Env = process.env): ProviderAdapter {
	const p = registry.provider(providerName); // look up its settings
	const key = env[p.apiKeyEnv] ?? ''; // its key or empty if unset
	if (!key && !p.keyOptional) { // no key and one is needed
		throw missingKey(providerName, p.apiKeyEnv); // stop with a clear error
	}
	switch (p.kind) { // pick adapter by provider kind
		case 'anthropic': // Claude through its own api
			return new AnthropicAdapter(providerName, key, p.baseUrl); // build the Claude adapter
		case 'openai-compatible': { // OpenAI style servers
			const effort = new Set( // model ids that accept effort
				// models from this provider with effort
				registry.models.filter(m => m.provider === providerName && m.supportsEffort).map(m => m.model),
			);
			// build adapter that knows effort models
			return new OpenAICompatibleAdapter(providerName, p.baseUrl!, key, model => effort.has(model));
		}
	}
}

export { AnthropicAdapter, OpenAICompatibleAdapter }; // let callers use adapters directly
