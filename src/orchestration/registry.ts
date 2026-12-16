import { readFileSync } from 'fs';

/**
 * The model registry: one config file (config/models.json) that lists every
 * provider and model, so adding or swapping a model is a config change, not a
 * code change.
 */

export type ProviderKind = 'anthropic' | 'openai-compatible';

export interface ProviderConfig {
	kind: ProviderKind;
	/** Required for openai-compatible providers; optional override for anthropic. */
	baseUrl?: string;
	/** Name of the environment variable that holds the key. Keys never go in config. */
	apiKeyEnv: string;
	/** Local gateways and self-hosted servers often run without a key. */
	keyOptional?: boolean;
}

export interface ModelConfig {
	/** Our own stable name for the model, used by roles and fallbacks. */
	id: string;
	provider: string;
	/** The provider's model id, pinned to a version where the provider offers one. */
	model: string;
	inputPerMTok: number;
	outputPerMTok: number;
	contextTokens: number;
	supportsTools: boolean;
	supportsEffort: boolean;
	/** Model ids to try, in order, when this one fails with a retryable error. */
	fallbacks?: string[];
	notes?: string;
	source?: string;
	verifiedOn?: string;
}

export interface SubManagerConfig {
	name: string;
	model: string;
	workerModel: string;
	workers: number;
}

export interface SwarmConfig {
	confirmation: string;
	subManagers: SubManagerConfig[];
}

export interface RegistryConfig {
	providers: Record<string, ProviderConfig>;
	models: ModelConfig[];
	swarm?: SwarmConfig;
}

export class ModelRegistry {
	private readonly byId = new Map<string, ModelConfig>();

	constructor(readonly config: RegistryConfig) {
		const problems = validate(config);
		if (problems.length) {
			throw new Error(`Invalid model registry:\n- ${problems.join('\n- ')}`);
		}
		for (const m of config.models) {
			this.byId.set(m.id, m);
		}
	}

	static fromFile(path: string): ModelRegistry {
		return new ModelRegistry(JSON.parse(readFileSync(path, 'utf8')) as RegistryConfig);
	}

	get models(): ModelConfig[] {
		return this.config.models;
	}

	get swarm(): SwarmConfig | undefined {
		return this.config.swarm;
	}

	model(id: string): ModelConfig {
		const m = this.byId.get(id);
		if (!m) {
			throw new Error(`Unknown model id "${id}"`);
		}
		return m;
	}

	provider(name: string): ProviderConfig {
		const p = this.config.providers[name];
		if (!p) {
			throw new Error(`Unknown provider "${name}"`);
		}
		return p;
	}

	/** The model followed by its fallbacks, depth-first, each id at most once. */
	chain(id: string): ModelConfig[] {
		const seen = new Set<string>();
		const out: ModelConfig[] = [];
		const visit = (mid: string) => {
			if (seen.has(mid)) {
				return;
			}
			seen.add(mid);
			const m = this.model(mid);
			out.push(m);
			for (const f of m.fallbacks ?? []) {
				visit(f);
			}
		};
		visit(id);
		return out;
	}
}

export function validate(config: RegistryConfig): string[] {
	const problems: string[] = [];
	const ids = new Set<string>();
	for (const [name, p] of Object.entries(config.providers ?? {})) {
		if (p.kind !== 'anthropic' && p.kind !== 'openai-compatible') {
			problems.push(`provider "${name}" has unknown kind "${p.kind}"`);
		}
		if (p.kind === 'openai-compatible' && !p.baseUrl) {
			problems.push(`provider "${name}" needs a baseUrl`);
		}
		if (!p.apiKeyEnv) {
			problems.push(`provider "${name}" needs apiKeyEnv`);
		}
	}
	for (const m of config.models ?? []) {
		if (ids.has(m.id)) {
			problems.push(`duplicate model id "${m.id}"`);
		}
		ids.add(m.id);
		if (!config.providers?.[m.provider]) {
			problems.push(`model "${m.id}" uses unknown provider "${m.provider}"`);
		}
		if (!(m.inputPerMTok >= 0 && m.outputPerMTok >= 0)) {
			problems.push(`model "${m.id}" needs non-negative prices`);
		}
	}
	for (const m of config.models ?? []) {
		for (const f of m.fallbacks ?? []) {
			if (!ids.has(f)) {
				problems.push(`model "${m.id}" falls back to unknown model "${f}"`);
			}
		}
	}
	const swarm = config.swarm;
	if (swarm) {
		const refs = [swarm.confirmation, ...swarm.subManagers.flatMap(s => [s.model, s.workerModel])];
		for (const r of refs) {
			if (!ids.has(r)) {
				problems.push(`swarm uses unknown model "${r}"`);
			}
		}
		for (const s of swarm.subManagers) {
			if (!Number.isInteger(s.workers) || s.workers < 0) {
				problems.push(`sub-manager "${s.name}" needs a whole number of workers`);
			}
		}
	}
	return problems;
}
