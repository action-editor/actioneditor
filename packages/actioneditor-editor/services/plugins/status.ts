/**
 * What each plugin is doing right now, for the Plugins tab: running or not,
 * its last error, the commands it registered, how many calls were refused and
 * the tail of its log.
 *
 * The broker (./broker.ts) writes here; the tab reads and subscribes. This
 * file imports nothing that runs, so it is safe wherever the tab's code is
 * loaded: in the online window and the web app there is no broker, every
 * status is null and both actions do nothing.
 *
 * `getPluginStatus` answers the same object until that plugin's status
 * changes, so it can be handed to `useSyncExternalStore` as it is.
 */

export type PluginRunState = "off" | "starting" | "running" | "stopped" | "failed";

export interface PluginLogLine {
	t: number;
	level: "info" | "warn" | "error";
	text: string;
}

export interface PluginRuntimeStatus {
	id: string;
	state: PluginRunState;
	lastError: string | null;
	refusedCalls: number;
	commands: { id: string; label: string }[];
	log: PluginLogLine[];
}

/** The newest lines kept per plugin. */
export const PLUGIN_LOG_MAX_LINES = 200;
export const PLUGIN_LOG_LINE_MAX = 2000;

const statuses = new Map<string, PluginRuntimeStatus>();
const listeners = new Set<() => void>();

function announce(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

export function subscribePluginStatus(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function getPluginStatus(id: string): PluginRuntimeStatus | null {
	return statuses.get(id) ?? null;
}

// ---------------------------------------------------------------- the actions (the broker supplies them)

interface PluginActions {
	restart(id: string): Promise<void>;
	runCommand(id: string, commandId: string): Promise<void>;
}

let actions: PluginActions | null = null;

/** The broker's side of `restartPlugin` and `runPluginCommand`. Null when the broker stops. */
export function setPluginActions(next: PluginActions | null): void {
	actions = next;
}

/**
 * Reload the plugin's files and make its frame again. Never rejects: a
 * failure shows as the plugin's `state` and `lastError`. Does nothing where
 * there is no desktop app.
 */
export function restartPlugin(id: string): Promise<void> {
	return actions ? actions.restart(id) : Promise.resolve();
}

/**
 * Run a command the plugin registered. Resolves when the plugin's function
 * has finished. Never rejects: when the function throws, the plugin is not
 * running or it does not answer, the broker shows a toast and adds a line to
 * the plugin's log. Does nothing where there is no desktop app.
 */
export function runPluginCommand(id: string, commandId: string): Promise<void> {
	return actions ? actions.runCommand(id, commandId) : Promise.resolve();
}

// ---------------------------------------------------------------- written by the broker

function blank(id: string): PluginRuntimeStatus {
	return { id, state: "off", lastError: null, refusedCalls: 0, commands: [], log: [] };
}

function sameCommands(a: PluginRuntimeStatus["commands"], b: PluginRuntimeStatus["commands"]): boolean {
	return a === b || (a.length === b.length && a.every((command, i) => command.id === b[i].id && command.label === b[i].label));
}

/** Change one plugin's status. A status that would come out the same is left alone, and no one is told. */
export function updatePluginStatus(id: string, change: Partial<Omit<PluginRuntimeStatus, "id" | "log">>): void {
	const before = statuses.get(id) ?? blank(id);
	const after = { ...before, ...change, id };
	if (
		statuses.has(id) &&
		after.state === before.state &&
		after.lastError === before.lastError &&
		after.refusedCalls === before.refusedCalls &&
		sameCommands(after.commands, before.commands)
	) {
		return;
	}
	statuses.set(id, after);
	announce();
}

/** Add a line to a plugin's log, dropping the oldest past the limit. */
export function appendPluginLog(id: string, level: PluginLogLine["level"], text: string, options: { refused?: boolean; now?: number } = {}): void {
	const before = statuses.get(id) ?? blank(id);
	const line: PluginLogLine = {
		t: options.now ?? Date.now(),
		level,
		text: text.length > PLUGIN_LOG_LINE_MAX ? `${text.slice(0, PLUGIN_LOG_LINE_MAX)}…` : text,
	};
	const log = before.log.length >= PLUGIN_LOG_MAX_LINES ? [...before.log.slice(before.log.length - PLUGIN_LOG_MAX_LINES + 1), line] : [...before.log, line];
	statuses.set(id, { ...before, log, refusedCalls: before.refusedCalls + (options.refused ? 1 : 0) });
	announce();
}

/** Forget a plugin that was removed from the app. */
export function dropPluginStatus(id: string): void {
	if (statuses.delete(id)) announce();
}

/** Forget every plugin: the broker stopped. */
export function clearPluginStatuses(): void {
	if (statuses.size === 0) return;
	statuses.clear();
	announce();
}

export function pluginStatusIds(): string[] {
	return [...statuses.keys()];
}
