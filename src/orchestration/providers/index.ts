import { ModelRegistry } from '../registry';
import { ProviderAdapter } from '../types';
import { AnthropicAdapter } from './anthropic';
import { missingKey } from './errors';
import { OpenAICompatibleAdapter } from './openaiCompatible';

export type Env = Record<string, string | undefined>;

/** Build the adapter for one configured provider, reading its key from the environment. */
export function createAdapter(registry: ModelRegistry, providerName: string, env: Env = process.env): ProviderAdapter {
	const p = registry.provider(providerName);
	const key = env[p.apiKeyEnv] ?? '';
	if (!key && !p.keyOptional) {
		throw missingKey(providerName, p.apiKeyEnv);
	}
	switch (p.kind) {
		case 'anthropic':
			return new AnthropicAdapter(providerName, key, p.baseUrl);
		case 'openai-compatible': {
			const effort = new Set(
				registry.models.filter(m => m.provider === providerName && m.supportsEffort).map(m => m.model),
			);
			return new OpenAICompatibleAdapter(providerName, p.baseUrl!, key, model => effort.has(model));
		}
	}
}

export { AnthropicAdapter, OpenAICompatibleAdapter };
