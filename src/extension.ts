import { existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import * as vscode from 'vscode';
import { runRegression } from './orchestration/lean';
import { CostSample, readJsonl, sampleLogger, summarize, summarizeCalls } from './orchestration/measure';
import { estimateModel } from './orchestration/predict';
import { ModelRegistry } from './orchestration/registry';
import { CallRecord, jsonlLogger, Orchestrator } from './orchestration/router';
import { findSorries, Sorry } from './orchestration/sorries';
import { planSwarm, SwarmNode } from './orchestration/swarm';

let output: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext) {
	output = vscode.window.createOutputChannel('cLEAN');
	context.subscriptions.push(
		output,
		vscode.commands.registerCommand('clean-lean.showModels', () => run(() => showModels(context))),
		vscode.commands.registerCommand('clean-lean.testConnections', () => run(() => testConnections(context))),
		vscode.commands.registerCommand('clean-lean.runRegression', () => run(() => regression(context))),
		vscode.commands.registerCommand('clean-lean.estimateCost', () => run(() => estimateCost(context))),
		vscode.commands.registerCommand('clean-lean.costReport', () => run(() => costReport(context))),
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

/** The folder that holds calls.jsonl and cost-history.jsonl. */
function logDir(context: vscode.ExtensionContext): string {
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? context.globalStorageUri.fsPath;
	return join(folder, '.clean-lean');
}

function orchestrator(context: vscode.ExtensionContext, registry: ModelRegistry): Orchestrator {
	const budget = vscode.workspace.getConfiguration('cleanLean').get<number>('budgetUsd');
	const dir = logDir(context);
	mkdirSync(dir, { recursive: true });
	return new Orchestrator(registry, { budgetUsd: budget || undefined, onCall: jsonlLogger(join(dir, 'calls.jsonl')) });
}

function costHistory(context: vscode.ExtensionContext): CostSample[] {
	return readJsonl<CostSample>(join(logDir(context), 'cost-history.jsonl'));
}

/** Tokens as "850", "12.3k" or "240k". */
function tok(n: number): string {
	if (n < 1000) {
		return Math.round(n).toString();
	}
	return n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000).toLocaleString('en-US')}k`;
}

function usd(n: number): string {
	if (!Number.isFinite(n)) {
		return 'n/a';
	}
	return `$${n !== 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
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
	const history = costHistory(context);
	const onSample = sampleLogger(join(logDir(context), 'cost-history.jsonl'));
	output.clear();
	output.show();
	output.appendLine(`Lean regression set from ${dir}`);
	const rows = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: 'cLEAN: running Lean regression set' },
		() => runRegression(orch, ids, dir, { leanPath, history, onSample }),
	);
	for (const id of ids) {
		const mine = rows.filter(r => r.modelId === id);
		const passed = mine.filter(r => r.passed).length;
		const cost = mine.reduce((s, r) => s + r.costUsd, 0);
		const predicted = mine.reduce((s, r) => s + r.predictedTokens, 0);
		const used = mine.reduce((s, r) => s + r.tokens, 0);
		output.appendLine(`  ${id}: ${passed}/${mine.length} passed, $${cost.toFixed(4)}, predicted ~${tok(predicted)} tokens, used ${tok(used)}`);
		mine.filter(r => !r.passed).forEach(r => output.appendLine(`    ${r.problem}: ${r.detail.split('\n')[0]}`));
	}
	output.appendLine(`Total spent: $${orch.spentUsd.toFixed(4)}`);
	output.appendLine('Run "cLEAN: Show cost and prediction report" to see how good the predictions were.');
}

/** The sorries in the active Lean editor (unsaved text included), or in Lean files the user picks. */
async function sorriesToEstimate(): Promise<Sorry[] | undefined> {
	const doc = vscode.window.activeTextEditor?.document;
	if (doc && doc.fileName.endsWith('.lean')) {
		return findSorries(doc.getText(), basename(doc.fileName));
	}
	const picked = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { Lean: ['lean'] }, title: 'Lean files to estimate' });
	return picked?.flatMap(u => findSorries(readFileSync(u.fsPath, 'utf8'), basename(u.fsPath)));
}

/** Patrick's estimate-only mode, for every chosen model at once. Spends nothing. */
async function estimateCost(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context);
	const sorries = await sorriesToEstimate();
	if (!sorries) {
		return;
	}
	if (!sorries.length) {
		vscode.window.showInformationMessage('cLEAN: no sorries found.');
		return;
	}
	const ids = await pickModels(registry);
	if (!ids?.length) {
		return;
	}
	const history = costHistory(context);
	output.clear();
	output.show();
	output.appendLine(`Cost estimate for ${sorries.length} sorr${sorries.length === 1 ? 'y' : 'ies'} (no API calls made)`);
	output.appendLine('Per sorry: typical tokens (one-sigma band) and typical dollars. Totals are expected values.');
	const estimates = ids.map(id => estimateModel(registry.model(id), sorries, history));
	for (const e of estimates) {
		const c = e.calibration;
		const basis = c.basis === 'none' ? 'uncalibrated guess' : `calibrated on ${c.runs} ${c.basis === 'model' ? 'own' : 'pooled'} runs`;
		output.appendLine('');
		output.appendLine(`${e.modelId} (${e.provider}): ${basis}; P(pass) ${e.pPass.toFixed(2)} from ${e.passRuns} runs`);
		for (const i of e.items) {
			const t = i.tokens;
			output.appendLine(`  ${i.sorry.file}:${i.sorry.line} ${i.sorry.name}: ~${tok(t.median)} (${tok(t.low)}-${tok(t.high)}), ${usd(i.usd)}`);
		}
		output.appendLine(`  Total: ~${tok(e.totalTokens)} tokens, ~${usd(e.totalUsd)}; ~${usd(e.usdPerSolved)} per proof that compiles`);
	}
	if (estimates.length > 1) {
		const ranked = [...estimates].sort((a, b) => a.usdPerSolved - b.usdPerSolved);
		output.appendLine('');
		output.appendLine('Expected dollars per proof that compiles, cheapest first:');
		for (const e of ranked) {
			const free = e.usdPerToken === 0 ? ' (token price 0: GPU or plan costs not counted)' : '';
			output.appendLine(`  ${e.modelId.padEnd(14)} ${usd(e.usdPerSolved)}${free}`);
		}
	}
}

/** How each model did: cost per solved proof, and how good the predictions made before each run were. */
function costReport(context: vscode.ExtensionContext) {
	const dir = logDir(context);
	const samples = readJsonl<CostSample>(join(dir, 'cost-history.jsonl'));
	const calls = readJsonl<CallRecord>(join(dir, 'calls.jsonl'));
	output.clear();
	output.show();
	if (!samples.length && !calls.length) {
		output.appendLine(`Nothing logged yet in ${dir}. Run the Lean regression set first.`);
		return;
	}
	if (samples.length) {
		output.appendLine(`Proof attempts (${samples.length}), cheapest per solved proof first`);
		for (const r of summarize(samples)) {
			output.appendLine(
				`  ${r.modelId.padEnd(14)} ${r.passed}/${r.runs} passed, ${usd(r.totalUsd)} spent, ${usd(r.usdPerSolved)} per solved, median ${tok(r.medianTokens)} tokens`,
			);
			if (r.scored) {
				const bias = r.bias! >= 0 ? 'predictions run low' : 'predictions run high';
				output.appendLine(
					`    prediction over ${r.scored} runs: typically off by x${r.errorFactor!.toFixed(2)} (${bias}), ` +
						`${Math.round(r.bandCoverage! * 100)}% inside the band (aim ~68%), Brier ${r.brier!.toFixed(3)} (0.25 = coin flip)`,
				);
			}
		}
	}
	if (calls.length) {
		output.appendLine('');
		output.appendLine(`Calls (${calls.length}) by model`);
		for (const c of summarizeCalls(calls)) {
			output.appendLine(
				`  ${c.modelId.padEnd(14)} ${c.provider}: ${c.calls} calls, ${c.failed} failed, ${usd(c.totalUsd)}, median ${Math.round(c.medianLatencyMs)} ms`,
			);
		}
	}
}
