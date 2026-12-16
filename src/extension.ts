import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import * as vscode from 'vscode';
import { runRegression } from './orchestration/lean';
import { ModelRegistry } from './orchestration/registry';
import { jsonlLogger, Orchestrator } from './orchestration/router';
import { planSwarm, SwarmNode } from './orchestration/swarm';

let output: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext) {
	output = vscode.window.createOutputChannel('cLEAN');
	context.subscriptions.push(
		output,
		vscode.commands.registerCommand('clean-lean.showModels', () => run(() => showModels(context))),
		vscode.commands.registerCommand('clean-lean.testConnections', () => run(() => testConnections(context))),
		vscode.commands.registerCommand('clean-lean.runRegression', () => run(() => regression(context))),
	);
}

export function deactivate() {}

async function run(fn: () => Promise<void> | void) {
	try {
		await fn();
	} catch (err) {
		vscode.window.showErrorMessage(`cLEAN: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** The workspace's config/models.json if it has one, otherwise the copy shipped with the extension. */
function loadRegistry(context: vscode.ExtensionContext): ModelRegistry {
	const setting = vscode.workspace.getConfiguration('cleanLean').get<string>('modelsConfig', 'config/models.json');
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	const candidates = [folder && join(folder, setting), join(context.extensionPath, 'config', 'models.json')];
	const path = candidates.find((p): p is string => !!p && existsSync(p));
	if (!path) {
		throw new Error(`no model config found (looked for ${setting})`);
	}
	return ModelRegistry.fromFile(path);
}

function orchestrator(context: vscode.ExtensionContext, registry: ModelRegistry): Orchestrator {
	const budget = vscode.workspace.getConfiguration('cleanLean').get<number>('budgetUsd');
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? context.globalStorageUri.fsPath;
	const logDir = join(folder, '.clean-lean');
	mkdirSync(logDir, { recursive: true });
	return new Orchestrator(registry, { budgetUsd: budget || undefined, onCall: jsonlLogger(join(logDir, 'calls.jsonl')) });
}

function showModels(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context);
	output.clear();
	output.appendLine('Models (USD per million tokens, input / output)');
	for (const m of registry.models) {
		const p = registry.provider(m.provider);
		const key = process.env[p.apiKeyEnv] ? 'key set' : p.keyOptional ? 'no key needed' : `missing ${p.apiKeyEnv}`;
		output.appendLine(`  ${m.id.padEnd(14)} ${m.provider}/${m.model}  $${m.inputPerMTok} / $${m.outputPerMTok}  [${key}]`);
		if (m.fallbacks?.length) {
			output.appendLine(`    fallbacks: ${m.fallbacks.join(' -> ')}`);
		}
		if (m.notes) {
			output.appendLine(`    note: ${m.notes}`);
		}
	}
	if (registry.swarm) {
		const plan = planSwarm(registry);
		output.appendLine('');
		output.appendLine(
			`Swarm: ${plan.totalAgents} agents (${plan.workers} workers, ${plan.subManagers} sub-managers, 1 confirmation manager) across ${plan.providers.join(', ')}`,
		);
		const print = (n: SwarmNode, depth: number) => {
			output.appendLine(`${'  '.repeat(depth + 1)}${n.name}${n.count > 1 ? ` x${n.count}` : ''}: ${n.modelId} (${n.provider})`);
			n.children.forEach(c => print(c, depth + 1));
		};
		print(plan.root, 0);
		plan.warnings.forEach(w => output.appendLine(`  warning: ${w}`));
	}
	output.show();
}

async function confirmSpend(what: string): Promise<boolean> {
	const ok = await vscode.window.showWarningMessage(
		`${what} makes real API calls and spends money. Continue?`,
		{ modal: true },
		'Continue',
	);
	return ok === 'Continue';
}

async function pickModels(registry: ModelRegistry): Promise<string[] | undefined> {
	const picked = await vscode.window.showQuickPick(
		registry.models.map(m => ({ label: m.id, description: `${m.provider}/${m.model}`, picked: true })),
		{ canPickMany: true, title: 'Models to call' },
	);
	return picked?.map(p => p.label);
}

async function testConnections(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context);
	const ids = await pickModels(registry);
	if (!ids?.length || !(await confirmSpend('Testing connections'))) {
		return;
	}
	const orch = orchestrator(context, registry);
	output.clear();
	output.show();
	output.appendLine('Connection test: one short call per model');
	for (const id of ids) {
		try {
			const res = await orch.complete(
				id,
				{ messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxOutputTokens: 1000, effort: 'low' },
				'connection-test',
			);
			const via = res.record.modelId === id ? 'ok' : `FAILED, answered by fallback ${res.record.modelId}`;
			output.appendLine(`  ${id}: ${via} (${res.record.latencyMs} ms, $${res.record.costUsd.toFixed(5)})`);
		} catch (err) {
			output.appendLine(`  ${id}: FAILED ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	output.appendLine(`Total spent: $${orch.spentUsd.toFixed(5)}`);
}

async function regression(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context);
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	const dirs = [folder && join(folder, 'bench', 'lean'), join(context.extensionPath, 'bench', 'lean')];
	const dir = dirs.find((d): d is string => !!d && existsSync(d));
	if (!dir) {
		throw new Error('no bench/lean folder found');
	}
	const ids = await pickModels(registry);
	if (!ids?.length || !(await confirmSpend('The Lean regression set'))) {
		return;
	}
	const leanPath = vscode.workspace.getConfiguration('cleanLean').get<string>('leanPath') || undefined;
	const orch = orchestrator(context, registry);
	output.clear();
	output.show();
	output.appendLine(`Lean regression set from ${dir}`);
	const rows = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: 'cLEAN: running Lean regression set' },
		() => runRegression(orch, ids, dir, { leanPath }),
	);
	for (const id of ids) {
		const mine = rows.filter(r => r.modelId === id);
		const passed = mine.filter(r => r.passed).length;
		const cost = mine.reduce((s, r) => s + r.costUsd, 0);
		output.appendLine(`  ${id}: ${passed}/${mine.length} passed, $${cost.toFixed(4)}`);
		mine.filter(r => !r.passed).forEach(r => output.appendLine(`    ${r.problem}: ${r.detail.split('\n')[0]}`));
	}
	output.appendLine(`Total spent: $${orch.spentUsd.toFixed(4)}`);
}
