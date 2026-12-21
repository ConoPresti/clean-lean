import { ModelRegistry } from './registry'; // list of models and swarm setup
import { Orchestrator, RoutedResult } from './router'; // sends calls with fallbacks
import { CompletionRequest } from './types'; // shape of one model request

// plans the agent swarm across labs
// a top manager checks sub managers
// each sub manager runs worker agents
// sub managers may use different labs
// this file only picks models
// agent loop design is still open

// the three kinds of swarm member
export type SwarmRole = 'confirmation' | 'sub-manager' | 'worker-pool';

// one member of the swarm tree
export interface SwarmNode {
	name: string; // label such as M1
	role: SwarmRole; // what this member does
	modelId: string; // model it runs on
	provider: string; // lab that hosts the model
	count: number; // how many agents this stands for
	children: SwarmNode[]; // members it manages
}

// the planned swarm with warnings
export interface SwarmPlan {
	root: SwarmNode; // the top confirmation manager
	subManagers: number; // how many sub managers
	workers: number; // how many workers in total
	totalAgents: number; // workers plus sub managers plus top
	providers: string[]; // labs the swarm uses
	warnings: string[]; // problems worth telling the user
}

// build the swarm tree from config
export function planSwarm(registry: ModelRegistry): SwarmPlan {
	const swarm = registry.swarm; // swarm section of the config
	if (!swarm) { // config has no swarm part
		throw new Error('config has no "swarm" section'); // cannot plan without it
	}
	// helper that makes one tree member
	const node = (name: string, role: SwarmRole, modelId: string, count: number, children: SwarmNode[] = []): SwarmNode => ({
		name, // label for this member
		role, // its job in the swarm
		modelId, // model it runs on
		provider: registry.model(modelId).provider, // find which lab hosts the model
		count, // agents it stands for
		children, // members below it
	});
	// each sub manager gets a node
	const subs = swarm.subManagers.map(s =>
		// with its own pool of workers
		node(s.name, 'sub-manager', s.model, 1, [node(`${s.name}/workers`, 'worker-pool', s.workerModel, s.workers)]),
	);
	const root = node('confirmation', 'confirmation', swarm.confirmation, 1, subs); // top manager over all subs
	const workers = swarm.subManagers.reduce((n, s) => n + s.workers, 0); // add up all workers

	const warnings: string[] = []; // problems found while planning
	// independent checking needs different labs
	// another lab shares fewer blind spots
	for (const sub of subs) { // check each sub manager
		if (sub.provider === root.provider) { // same lab as the top manager
			// warn since the check is weaker
			warnings.push(`${sub.name} runs on the same provider as the confirmation manager (${root.provider})`);
		}
	}
	const providers = [...new Set(collect(root).map(n => n.provider))]; // each lab listed once
	if (providers.length < 2) { // only one lab in use
		// no cross lab checks or fallback
		warnings.push('the whole swarm runs on one provider, so there is no cross-lab checking or fallback');
	}
	// return the tree counts and warnings
	return { root, subManagers: subs.length, workers, totalAgents: workers + subs.length + 1, providers, warnings };
}

// a node and everything below it
function collect(n: SwarmNode): SwarmNode[] {
	return [n, ...n.children.flatMap(collect)]; // this node then its children
}

// run many tasks on one model
// capping how many run at once
// a sub manager feeding its workers
// failures come back per task
// one failure does not sink all
export async function fanOut(
	orchestrator: Orchestrator, // sends the calls
	modelId: string, // model every task runs on
	tasks: CompletionRequest[], // one request per task
	opts: { concurrency?: number; agentPrefix?: string } = {}, // calls at once and agent name
): Promise<Array<RoutedResult | Error>> { // a result or error per task
	const limit = Math.max(1, opts.concurrency ?? 8); // default 8 never below 1
	const results: Array<RoutedResult | Error> = new Array(tasks.length); // one slot per task
	let next = 0; // index of the next task
	const worker = async () => { // one lane that takes tasks
		while (next < tasks.length) { // until no tasks remain
			const i = next++; // claim the next task
			try {
				// run it and name the worker
				results[i] = await orchestrator.complete(modelId, tasks[i], `${opts.agentPrefix ?? modelId}/worker-${i + 1}`);
			} catch (err) {
				results[i] = err instanceof Error ? err : new Error(String(err)); // keep the error instead of throwing
			}
		}
	};
	// start lanes and wait for all
	await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
	return results; // same order as the tasks
}
