// vscode entry point for the extension

import { existsSync, mkdirSync } from 'fs'; // check for and make folders
import { join } from 'path'; // build file paths safely
import * as vscode from 'vscode'; // the editor api
import { runRegression } from './orchestration/lean'; // runs the lean test problems
import { ModelRegistry } from './orchestration/registry'; // list of models and providers
import { jsonlLogger, Orchestrator } from './orchestration/router'; // sends calls and logs them
import { planSwarm, SwarmNode } from './orchestration/swarm'; // lays out the agent swarm

// panel where we print results
let output: vscode.OutputChannel;

// runs when the extension starts up
export function activate(context: vscode.ExtensionContext) {
	output = vscode.window.createOutputChannel('cLEAN'); // make our output panel
	context.subscriptions.push( // clean these up on shutdown
		output, // the output panel itself
		// command that lists every model
		vscode.commands.registerCommand('clean-lean.showModels', () => run(() => showModels(context))),
		// command that pings each model
		vscode.commands.registerCommand('clean-lean.testConnections', () => run(() => testConnections(context))),
		// command that runs lean test set
		vscode.commands.registerCommand('clean-lean.runRegression', () => run(() => regression(context))),
	);
}

// nothing to clean up on shutdown
export function deactivate() {}

// run a command and show errors
async function run(fn: () => Promise<void> | void) {
	try {
		await fn(); // run the command itself
	} catch (err) {
		// show the error as a popup
		vscode.window.showErrorMessage(`cLEAN: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// prefer workspace models file over shipped
function loadRegistry(context: vscode.ExtensionContext): ModelRegistry {
	// config path the user can change
	const setting = vscode.workspace.getConfiguration('cleanLean').get<string>('modelsConfig', 'config/models.json');
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath; // first open folder if any
	// workspace copy first then shipped copy
	const candidates = [folder && join(folder, setting), join(context.extensionPath, 'config', 'models.json')];
	const path = candidates.find((p): p is string => !!p && existsSync(p)); // first file that exists
	if (!path) { // neither file was found
		throw new Error(`no model config found (looked for ${setting})`); // stop with a clear message
	}
	return ModelRegistry.fromFile(path); // read and check the config
}

// build the call router with logging
function orchestrator(context: vscode.ExtensionContext, registry: ModelRegistry): Orchestrator {
	// spending cap in dollars from settings
	const budget = vscode.workspace.getConfiguration('cleanLean').get<number>('budgetUsd');
	// logs go in workspace or storage
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? context.globalStorageUri.fsPath;
	const logDir = join(folder, '.clean-lean'); // hidden folder for call logs
	mkdirSync(logDir, { recursive: true }); // make it if missing
	// unset budget means no spending cap
	return new Orchestrator(registry, { budgetUsd: budget || undefined, onCall: jsonlLogger(join(logDir, 'calls.jsonl')) });
}

// list models prices and key status
function showModels(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context); // load the model list
	output.clear(); // start with an empty panel
	output.appendLine('Models (USD per million tokens, input / output)'); // table heading
	for (const m of registry.models) { // one line per model
		const p = registry.provider(m.provider); // provider this model runs on
		// show if api key is set
		const key = process.env[p.apiKeyEnv] ? 'key set' : p.keyOptional ? 'no key needed' : `missing ${p.apiKeyEnv}`;
		// id provider prices and key status
		output.appendLine(`  ${m.id.padEnd(14)} ${m.provider}/${m.model}  $${m.inputPerMTok} / $${m.outputPerMTok}  [${key}]`);
		if (m.fallbacks?.length) { // model has backup models
			output.appendLine(`    fallbacks: ${m.fallbacks.join(' -> ')}`); // show the backup order
		}
		if (m.notes) { // model has a note
			output.appendLine(`    note: ${m.notes}`); // print the note
		}
	}
	if (registry.swarm) { // config describes an agent swarm
		const plan = planSwarm(registry); // work out the agent tree
		output.appendLine(''); // blank line before the swarm
		output.appendLine( // swarm totals and providers used
			`Swarm: ${plan.totalAgents} agents (${plan.workers} workers, ${plan.subManagers} sub-managers, 1 confirmation manager) across ${plan.providers.join(', ')}`,
		);
		// print a node and its children
		const print = (n: SwarmNode, depth: number) => {
			// indent by depth and show counts
			output.appendLine(`${'  '.repeat(depth + 1)}${n.name}${n.count > 1 ? ` x${n.count}` : ''}: ${n.modelId} (${n.provider})`);
			n.children.forEach(c => print(c, depth + 1)); // go one level deeper
		};
		print(plan.root, 0); // start at the top manager
		plan.warnings.forEach(w => output.appendLine(`  warning: ${w}`)); // list any setup warnings
	}
	output.show(); // bring the panel into view
}

// ask before spending real money
async function confirmSpend(what: string): Promise<boolean> {
	const ok = await vscode.window.showWarningMessage( // show a warning popup
		`${what} makes real API calls and spends money. Continue?`, // the warning text
		{ modal: true }, // user must answer before continuing
		'Continue', // the only button
	);
	return ok === 'Continue'; // true only if they agreed
}

// let the user pick models
async function pickModels(registry: ModelRegistry): Promise<string[] | undefined> {
	const picked = await vscode.window.showQuickPick( // show a checklist of models
		// one row per model all ticked
		registry.models.map(m => ({ label: m.id, description: `${m.provider}/${m.model}`, picked: true })),
		{ canPickMany: true, title: 'Models to call' }, // allow picking many
	);
	return picked?.map(p => p.label); // chosen ids or nothing if cancelled
}

// send one tiny call per model
async function testConnections(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context); // load the model list
	const ids = await pickModels(registry); // models the user chose
	if (!ids?.length || !(await confirmSpend('Testing connections'))) { // none picked or user said no
		return; // nothing to do
	}
	const orch = orchestrator(context, registry); // router that makes the calls
	output.clear(); // empty the panel
	output.show(); // and bring it into view
	output.appendLine('Connection test: one short call per model'); // heading for the test
	for (const id of ids) { // try each chosen model
		try {
			const res = await orch.complete( // make one real call
				id, // model to call
				// tiny prompt cheap to answer
				{ messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxOutputTokens: 1000, effort: 'low' },
				'connection-test', // label for the call log
			);
			// a backup answering counts as failure
			const via = res.record.modelId === id ? 'ok' : `FAILED, answered by fallback ${res.record.modelId}`;
			// show result speed and cost
			output.appendLine(`  ${id}: ${via} (${res.record.latencyMs} ms, $${res.record.costUsd.toFixed(5)})`);
		} catch (err) {
			// show why the call failed
			output.appendLine(`  ${id}: FAILED ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	output.appendLine(`Total spent: $${orch.spentUsd.toFixed(5)}`); // total cost of the test
}

// run lean test problems per model
async function regression(context: vscode.ExtensionContext) {
	const registry = loadRegistry(context); // load the model list
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath; // first open folder if any
	// workspace test folder first then shipped
	const dirs = [folder && join(folder, 'bench', 'lean'), join(context.extensionPath, 'bench', 'lean')];
	const dir = dirs.find((d): d is string => !!d && existsSync(d)); // first folder that exists
	if (!dir) { // no test folder anywhere
		throw new Error('no bench/lean folder found'); // stop with a clear message
	}
	const ids = await pickModels(registry); // models the user chose
	if (!ids?.length || !(await confirmSpend('The Lean regression set'))) { // none picked or user said no
		return; // nothing to do
	}
	// optional custom path to lean
	const leanPath = vscode.workspace.getConfiguration('cleanLean').get<string>('leanPath') || undefined;
	const orch = orchestrator(context, registry); // router that makes the calls
	output.clear(); // empty the panel
	output.show(); // and bring it into view
	output.appendLine(`Lean regression set from ${dir}`); // say which folder we use
	const rows = await vscode.window.withProgress( // show progress while it runs
		// popup text shown during the run
		{ location: vscode.ProgressLocation.Notification, title: 'cLEAN: running Lean regression set' },
		() => runRegression(orch, ids, dir, { leanPath }), // every problem on every model
	);
	for (const id of ids) { // summary for each model
		const mine = rows.filter(r => r.modelId === id); // results for this model
		const passed = mine.filter(r => r.passed).length; // how many it solved
		const cost = mine.reduce((s, r) => s + r.costUsd, 0); // add up its cost
		output.appendLine(`  ${id}: ${passed}/${mine.length} passed, $${cost.toFixed(4)}`); // score and cost
		// first line of each failure reason
		mine.filter(r => !r.passed).forEach(r => output.appendLine(`    ${r.problem}: ${r.detail.split('\n')[0]}`));
	}
	output.appendLine(`Total spent: $${orch.spentUsd.toFixed(4)}`); // total cost of the run
}
