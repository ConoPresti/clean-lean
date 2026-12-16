import { existsSync, mkdirSync, readFileSync } from 'fs'; // adds readFileSync
import { basename, join } from 'path'; // adds basename
import * as vscode from 'vscode';
import { runRegression } from './orchestration/lean';
import { CostSample, readJsonl, sampleLogger, summarize } from './orchestration/measure'; // log and score runs
import { estimateModel } from './orchestration/predict'; // predict cost per model
import { ModelRegistry } from './orchestration/registry';
import { jsonlLogger, Orchestrator } from './orchestration/router';
import { findSorries, Sorry } from './orchestration/sorries'; // finds sorries in lean files
import { planSwarm, SwarmNode } from './orchestration/swarm';

let output: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext) {
	output = vscode.window.createOutputChannel('cLEAN');
	context.subscriptions.push(
		output,
		vscode.commands.registerCommand('clean-lean.showModels', () => run(() => showModels(context))),
		vscode.commands.registerCommand('clean-lean.testConnections', () => run(() => testConnections(context))),
		vscode.commands.registerCommand('clean-lean.runRegression', () => run(() => regression(context))),
		vscode.commands.registerCommand('clean-lean.estimateCost', () => run(() => estimateCost(context))), // estimate without spending
		vscode.commands.registerCommand('clean-lean.costReport', () => run(() => costReport(context))), // show how runs went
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

// folder that holds the log files
function logDir(context: vscode.ExtensionContext): string {
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? context.globalStorageUri.fsPath; // workspace or extension storage
	return join(folder, '.clean-lean'); // folder git already ignores
}

function orchestrator(context: vscode.ExtensionContext, registry: ModelRegistry): Orchestrator {
	const budget = vscode.workspace.getConfiguration('cleanLean').get<number>('budgetUsd');
	const dir = logDir(context); // shared log folder
	mkdirSync(dir, { recursive: true }); // create it if missing
	return new Orchestrator(registry, { budgetUsd: budget || undefined, onCall: jsonlLogger(join(dir, 'calls.jsonl')) }); // log every call there
}

// past proof attempts from disk
function costHistory(context: vscode.ExtensionContext): CostSample[] {
	return readJsonl<CostSample>(join(logDir(context), 'cost-history.jsonl')); // one attempt per line
}

// tokens as 850 or 12k
function tok(n: number): string {
	if (n < 1000) { // small numbers as they are
		return Math.round(n).toString();
	}
	return n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000).toLocaleString('en-US')}k`; // thousands with a k
}

// dollars with sensible decimals
function usd(n: number): string {
	if (!Number.isFinite(n)) { // nothing solved yet
		return 'n/a';
	}
	return `$${n !== 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`; // more decimals for tiny amounts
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
	const history = costHistory(context); // past attempts to learn from
	const onSample = sampleLogger(join(logDir(context), 'cost-history.jsonl')); // saves each new attempt
	output.clear();
	output.show();
	output.appendLine(`Lean regression set from ${dir}`);
	const rows = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: 'cLEAN: running Lean regression set' },
		() => runRegression(orch, ids, dir, { leanPath, history, onSample }), // predict log and check
	);
	for (const id of ids) {
		const mine = rows.filter(r => r.modelId === id);
		const passed = mine.filter(r => r.passed).length;
		const cost = mine.reduce((s, r) => s + r.costUsd, 0);
		const predicted = mine.reduce((s, r) => s + r.predictedTokens, 0); // tokens we predicted
		const used = mine.reduce((s, r) => s + r.tokens, 0); // tokens really used
		output.appendLine(`  ${id}: ${passed}/${mine.length} passed, $${cost.toFixed(4)}, predicted ~${tok(predicted)} tokens, used ${tok(used)}`); // compare them
		mine.filter(r => !r.passed).forEach(r => output.appendLine(`    ${r.problem}: ${r.detail.split('\n')[0]}`));
	}
	output.appendLine(`Total spent: $${orch.spentUsd.toFixed(4)}`);
	output.appendLine('Run "cLEAN: Show cost and prediction report" to see how good the predictions were.'); // point to the report
}

// sorries in open file or picked files
async function sorriesToEstimate(): Promise<Sorry[] | undefined> {
	const doc = vscode.window.activeTextEditor?.document; // the open editor if any
	if (doc && doc.fileName.endsWith('.lean')) { // it is a lean file
		return findSorries(doc.getText(), basename(doc.fileName)); // use its text even unsaved
	}
	const picked = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { Lean: ['lean'] }, title: 'Lean files to estimate' }); // ask for files
	return picked?.flatMap(u => findSorries(readFileSync(u.fsPath, 'utf8'), basename(u.fsPath))); // read each picked file
}

// predict cost on each model without spending
async function estimateCost(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context); // models and prices
	const sorries = await sorriesToEstimate(); // what to estimate
	if (!sorries) { // user cancelled the picker
		return;
	}
	if (!sorries.length) { // nothing to estimate
		vscode.window.showInformationMessage('cLEAN: no sorries found.');
		return;
	}
	const ids = await pickModels(registry); // models to compare
	if (!ids?.length) { // none picked
		return;
	}
	const history = costHistory(context); // past attempts
	output.clear(); // fresh output
	output.show(); // bring the panel up
	output.appendLine(`Cost estimate for ${sorries.length} sorr${sorries.length === 1 ? 'y' : 'ies'} (no API calls made)`); // header
	output.appendLine('Per sorry: typical tokens (one-sigma band) and typical dollars. Totals are expected values.'); // how to read it
	const estimates = ids.map(id => estimateModel(registry.model(id), sorries, history)); // one estimate per model
	for (const e of estimates) { // each model
		const c = e.calibration; // how it was corrected
		const basis = c.basis === 'none' ? 'uncalibrated guess' : `calibrated on ${c.runs} ${c.basis === 'model' ? 'own' : 'pooled'} runs`; // say what it learned from
		output.appendLine(''); // blank line
		output.appendLine(`${e.modelId} (${e.provider}): ${basis}; P(pass) ${e.pPass.toFixed(2)} from ${e.passRuns} runs`); // model header
		for (const i of e.items) { // each sorry
			const t = i.tokens; // its predicted range
			output.appendLine(`  ${i.sorry.file}:${i.sorry.line} ${i.sorry.name}: ~${tok(t.median)} (${tok(t.low)}-${tok(t.high)}), ${usd(i.usd)}`); // one line per sorry
		}
		output.appendLine(`  Total: ~${tok(e.totalTokens)} tokens, ~${usd(e.totalUsd)}; ~${usd(e.usdPerSolved)} per proof that compiles`); // model total
	}
	if (estimates.length > 1) { // compare models
		const ranked = [...estimates].sort((a, b) => a.usdPerSolved - b.usdPerSolved); // cheapest per solve first
		output.appendLine(''); // blank line
		output.appendLine('Expected dollars per proof that compiles, cheapest first:'); // ranking header
		for (const e of ranked) { // each model in order
			const free = e.usdPerToken === 0 ? ' (token price 0: GPU or plan costs not counted)' : ''; // warn about free models
			output.appendLine(`  ${e.modelId.padEnd(14)} ${usd(e.usdPerSolved)}${free}`); // one line per model
		}
	}
}

// how each model did so far
function costReport(context: vscode.ExtensionContext) {
	const dir = logDir(context); // log folder
	const samples = readJsonl<CostSample>(join(dir, 'cost-history.jsonl')); // all past attempts
	output.clear(); // fresh output
	output.show(); // bring the panel up
	if (!samples.length) { // nothing logged yet
		output.appendLine(`Nothing logged yet in ${dir}. Run the Lean regression set first.`);
		return;
	}
	output.appendLine(`Proof attempts (${samples.length}), cheapest per solved proof first`); // header
	for (const r of summarize(samples)) { // each model
		output.appendLine(
			`  ${r.modelId.padEnd(14)} ${r.passed}/${r.runs} passed, ${usd(r.totalUsd)} spent, ${usd(r.usdPerSolved)} per solved, median ${tok(r.medianTokens)} tokens`, // cost and success
		);
		if (r.scored) { // predictions to score
			const bias = r.bias! >= 0 ? 'predictions run low' : 'predictions run high'; // direction of the miss
			output.appendLine(
				`    prediction over ${r.scored} runs: typically off by x${r.errorFactor!.toFixed(2)} (${bias}), ` + // size of the miss
					`${Math.round(r.bandCoverage! * 100)}% inside the band (aim ~68%), Brier ${r.brier!.toFixed(3)} (0.25 = coin flip)`, // range and pass scores
			);
		}
	}
}
