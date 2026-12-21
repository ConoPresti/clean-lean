import { readFileSync } from 'fs'; // reads the config file from disk

// registry built from config models json
// one config file lists every model
// and every provider that serves them
// changing models needs no code change

// the two provider styles we support
export type ProviderKind = 'anthropic' | 'openai-compatible';

// settings for one provider
export interface ProviderConfig {
	kind: ProviderKind; // which api style it speaks
	// server address required for openai style
	// optional override for anthropic
	baseUrl?: string;
	// env variable that holds the key
	// keys never go in the config
	apiKeyEnv: string;
	// local servers often need no key
	keyOptional?: boolean;
}

// settings for one model
export interface ModelConfig {
	// our own stable name for it
	// roles and fallbacks refer to it
	id: string;
	provider: string; // name of the provider serving it
	// model id the provider uses
	// pinned to a version when possible
	model: string;
	inputPerMTok: number; // price per million input tokens
	outputPerMTok: number; // price per million output tokens
	contextTokens: number; // most tokens the model can read
	supportsTools: boolean; // true if it can call tools
	supportsEffort: boolean; // true if effort level is supported
	// backup models tried in order
	// only after an error worth retrying
	fallbacks?: string[];
	notes?: string; // free text notes for humans
	source?: string; // where these details came from
	verifiedOn?: string; // date the details were checked
}

// one sub manager in the swarm
export interface SubManagerConfig {
	name: string; // label for this sub manager
	model: string; // model id the sub manager runs
	workerModel: string; // model id its workers run
	workers: number; // how many workers it starts
}

// layout of the model swarm
export interface SwarmConfig {
	confirmation: string; // model id that confirms results
	subManagers: SubManagerConfig[]; // the sub managers and their workers
}

// the whole config file shape
export interface RegistryConfig {
	providers: Record<string, ProviderConfig>; // providers looked up by name
	models: ModelConfig[]; // every model we can use
	swarm?: SwarmConfig; // optional swarm layout
}

// loads config and answers model lookups
export class ModelRegistry {
	private readonly byId = new Map<string, ModelConfig>(); // models indexed by their id

	// check the config then index models
	constructor(readonly config: RegistryConfig) {
		const problems = validate(config); // list every config mistake
		if (problems.length) { // stop if anything is wrong
			// report all mistakes at once
			throw new Error(`Invalid model registry:\n- ${problems.join('\n- ')}`);
		}
		for (const m of config.models) { // go through every model
			this.byId.set(m.id, m); // remember it by its id
		}
	}

	// build a registry from json file
	static fromFile(path: string): ModelRegistry {
		// read file parse it and check
		return new ModelRegistry(JSON.parse(readFileSync(path, 'utf8')) as RegistryConfig);
	}

	// every model in the config
	get models(): ModelConfig[] {
		return this.config.models; // straight from the config
	}

	// the swarm layout if any
	get swarm(): SwarmConfig | undefined {
		return this.config.swarm; // may be missing
	}

	// find one model by our id
	model(id: string): ModelConfig {
		const m = this.byId.get(id); // look up the model
		if (!m) { // no model with that id
			throw new Error(`Unknown model id "${id}"`); // fail loudly on a typo
		}
		return m; // the matching model
	}

	// find one provider by name
	provider(name: string): ProviderConfig {
		const p = this.config.providers[name]; // look up the provider
		if (!p) { // no provider with that name
			throw new Error(`Unknown provider "${name}"`); // fail loudly on a typo
		}
		return p; // the matching provider
	}

	// the model then all its fallbacks
	// depth first and no repeats
	chain(id: string): ModelConfig[] {
		const seen = new Set<string>(); // ids already added
		const out: ModelConfig[] = []; // models in the order to try
		const visit = (mid: string) => { // add one model and its fallbacks
			if (seen.has(mid)) { // already in the list
				return; // skip it so loops end
			}
			seen.add(mid); // mark it as added
			const m = this.model(mid); // look up its settings
			out.push(m); // add it to the list
			for (const f of m.fallbacks ?? []) { // each fallback in order
				visit(f); // add it and its fallbacks
			}
		};
		visit(id); // start with the asked model
		return out; // full list to try in order
	}
}

// list every problem in a config
export function validate(config: RegistryConfig): string[] {
	const problems: string[] = []; // problems found so far
	const ids = new Set<string>(); // model ids seen so far
	for (const [name, p] of Object.entries(config.providers ?? {})) { // check each provider
		// kind must be one we know
		if (p.kind !== 'anthropic' && p.kind !== 'openai-compatible') {
			// note the bad kind
			problems.push(`provider "${name}" has unknown kind "${p.kind}"`);
		}
		if (p.kind === 'openai-compatible' && !p.baseUrl) { // openai style needs an address
			problems.push(`provider "${name}" needs a baseUrl`); // note the missing address
		}
		if (!p.apiKeyEnv) { // every provider names a key variable
			problems.push(`provider "${name}" needs apiKeyEnv`); // note the missing key name
		}
	}
	for (const m of config.models ?? []) { // check each model
		if (ids.has(m.id)) { // same id used twice
			problems.push(`duplicate model id "${m.id}"`); // note the repeat
		}
		ids.add(m.id); // remember this id
		if (!config.providers?.[m.provider]) { // its provider must exist
			// note the missing provider
			problems.push(`model "${m.id}" uses unknown provider "${m.provider}"`);
		}
		if (!(m.inputPerMTok >= 0 && m.outputPerMTok >= 0)) { // prices must be zero or more
			// note the bad price
			problems.push(`model "${m.id}" needs non-negative prices`);
		}
	}
	for (const m of config.models ?? []) { // second pass once all ids known
		for (const f of m.fallbacks ?? []) { // each fallback it names
			if (!ids.has(f)) { // fallback must be a real model
				// note the missing fallback
				problems.push(`model "${m.id}" falls back to unknown model "${f}"`);
			}
		}
	}
	const swarm = config.swarm; // swarm layout if any
	if (swarm) { // only check when present
		// every model id the swarm uses
		const refs = [swarm.confirmation, ...swarm.subManagers.flatMap(s => [s.model, s.workerModel])];
		for (const r of refs) { // check each one
			if (!ids.has(r)) { // must be a known model
				problems.push(`swarm uses unknown model "${r}"`); // note the missing model
			}
		}
		for (const s of swarm.subManagers) { // check each sub manager
			if (!Number.isInteger(s.workers) || s.workers < 0) { // whole number and not negative
				// note the bad worker count
				problems.push(`sub-manager "${s.name}" needs a whole number of workers`);
			}
		}
	}
	return problems; // empty list means all good
}
