import { ModelRegistry } from './registry';
import { Orchestrator, RoutedResult } from './router';
import { CompletionRequest } from './types';

/**
 * The 12/4 swarm, wired to providers: a confirmation manager over sub-managers
 * M1..Mk, each driving its own pool of subagents, with each sub-manager free to
 * sit on a different lab. This file only decides who runs on which model; how
 * each agent loops (our own loop or an existing harness) stays open.
 */

export type SwarmRole = 'confirmation' | 'sub-manager' | 'worker-pool';

export interface SwarmNode {
	name: string;
	role: SwarmRole;
	modelId: string;
	provider: string;
	/** Number of agents this node stands for (worker pools stand for many). */
	count: number;
	children: SwarmNode[];
}

export interface SwarmPlan {
	root: SwarmNode;
	subManagers: number;
	workers: number;
	/** Workers plus the k sub-managers plus the confirmation manager: k*m + k + 1. */
	totalAgents: number;
	providers: string[];
	warnings: string[];
}

export function planSwarm(registry: ModelRegistry): SwarmPlan {
	const swarm = registry.swarm;
	if (!swarm) {
		throw new Error('config has no "swarm" section');
	}
	const node = (name: string, role: SwarmRole, modelId: string, count: number, children: SwarmNode[] = []): SwarmNode => ({
		name,
		role,
		modelId,
		provider: registry.model(modelId).provider,
		count,
		children,
	});
	const subs = swarm.subManagers.map(s =>
		node(s.name, 'sub-manager', s.model, 1, [node(`${s.name}/workers`, 'worker-pool', s.workerModel, s.workers)]),
	);
	const root = node('confirmation', 'confirmation', swarm.confirmation, 1, subs);
	const workers = swarm.subManagers.reduce((n, s) => n + s.workers, 0);

	const warnings: string[] = [];
	// Independent checking: a manager from another lab is less likely to share
	// the blind spots of the agents it checks.
	for (const sub of subs) {
		if (sub.provider === root.provider) {
			warnings.push(`${sub.name} runs on the same provider as the confirmation manager (${root.provider})`);
		}
	}
	const providers = [...new Set(collect(root).map(n => n.provider))];
	if (providers.length < 2) {
		warnings.push('the whole swarm runs on one provider, so there is no cross-lab checking or fallback');
	}
	return { root, subManagers: subs.length, workers, totalAgents: workers + subs.length + 1, providers, warnings };
}

function collect(n: SwarmNode): SwarmNode[] {
	return [n, ...n.children.flatMap(collect)];
}

/**
 * Run one request per task on a model with at most `concurrency` calls in
 * flight: the fan-out from a sub-manager to its worker pool. Failures are
 * returned per task rather than thrown, so one bad worker does not sink the pool.
 */
export async function fanOut(
	orchestrator: Orchestrator,
	modelId: string,
	tasks: CompletionRequest[],
	opts: { concurrency?: number; agentPrefix?: string } = {},
): Promise<Array<RoutedResult | Error>> {
	const limit = Math.max(1, opts.concurrency ?? 8);
	const results: Array<RoutedResult | Error> = new Array(tasks.length);
	let next = 0;
	const worker = async () => {
		while (next < tasks.length) {
			const i = next++;
			try {
				results[i] = await orchestrator.complete(modelId, tasks[i], `${opts.agentPrefix ?? modelId}/worker-${i + 1}`);
			} catch (err) {
				results[i] = err instanceof Error ? err : new Error(String(err));
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
	return results;
}
