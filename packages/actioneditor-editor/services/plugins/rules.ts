/**
 * The broker's decisions that need no page to make: what a plugin's
 * parameters must look like, which frames to make and remove when the list
 * changes, and what to do when a plugin stops answering.
 *
 * Pure: no DOM, no stores. Tested in test/plugin-broker-rules.test.ts.
 */
import { PluginCallFailure } from "./line";

/** As `PLUGIN_MAX_COMMANDS` and `PLUGIN_TEXT_MAX` in lib/desktop/plugin-manifest.ts: a manifest's commands and a running plugin's are held to the same size. */
export const PLUGIN_COMMANDS_MAX = 32;
export const PLUGIN_COMMAND_LABEL_MAX = 80;
export const PLUGIN_TOAST_MAX = 300;

export interface PluginCommand {
	id: string;
	label: string;
}

const COMMAND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function record(params: unknown): Record<string, unknown> {
	return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

function bad(message: string): never {
	throw new PluginCallFailure("failed", message);
}

/** `commands.register`: the list with the command added, or replaced when its id is already there. */
export function registerCommand(commands: readonly PluginCommand[], params: unknown): PluginCommand[] {
	const { id, label } = record(params);
	if (typeof id !== "string" || !COMMAND_ID.test(id)) bad("A command's id is 1 to 64 letters, digits, dots, dashes or underscores.");
	if (typeof label !== "string" || !label.trim()) bad("A command needs a label.");
	const command = { id: id as string, label: (label as string).trim().slice(0, PLUGIN_COMMAND_LABEL_MAX) };
	const at = commands.findIndex((c) => c.id === command.id);
	if (at >= 0) return commands.map((c, i) => (i === at ? command : c));
	if (commands.length >= PLUGIN_COMMANDS_MAX) bad(`A plugin can register ${PLUGIN_COMMANDS_MAX} commands at most.`);
	return [...commands, command];
}

/** `commands.unregister`: the list without it. The same list when it was not there. */
export function unregisterCommand(commands: readonly PluginCommand[], params: unknown): PluginCommand[] {
	const { id } = record(params);
	return commands.some((c) => c.id === id) ? commands.filter((c) => c.id !== id) : (commands as PluginCommand[]);
}

export type PluginToastKind = "info" | "success" | "warning" | "error";

/** `ui.toast`: its text, cut to a toast's length, and its kind. */
export function toastParams(params: unknown): { text: string; kind: PluginToastKind } {
	const { text, kind } = record(params);
	if (typeof text !== "string" || !text.trim()) bad("A toast needs text.");
	const trimmed = (text as string).trim();
	return {
		text: trimmed.length > PLUGIN_TOAST_MAX ? `${trimmed.slice(0, PLUGIN_TOAST_MAX)}…` : trimmed,
		kind: kind === "success" || kind === "warning" || kind === "error" ? kind : "info",
	};
}

/** `log`: the level and the line. */
export function logParams(params: unknown): { level: "info" | "warn" | "error"; text: string } {
	const { level, text } = record(params);
	return {
		level: level === "warn" || level === "error" ? level : "info",
		text: typeof text === "string" ? text : "",
	};
}

/** `storage.*`: the name, and the value for `set`. */
export function storageParams(params: unknown): { key: string; value: unknown } {
	const { key, value } = record(params);
	if (typeof key !== "string" || !key) bad("A saved value needs a name.");
	return { key: key as string, value };
}

// ---------------------------------------------------------------- which frames

export interface PluginWanted {
	id: string;
	/** Where its frame loads from now; null when the app would not say (the reason is in `error`). */
	base: string | null;
	main: string;
	error?: string;
}

export interface FramePlan {
	/** Frames to remove: the plugin is off, gone, or its address changed. */
	unmount: string[];
	/** Frames to make. */
	mount: PluginWanted[];
	/** Plugins that should run and cannot: the app gave no address. */
	failed: { id: string; error: string }[];
	/** Plugins no longer held back: they were switched off or reloaded since they stopped. */
	release: string[];
}

/**
 * What to change so the frames match the list.
 *
 * `wanted` is every plugin that is switched on and has a page. `mounted` is
 * the address each open frame was loaded from. `held` is the address each
 * plugin had when it was stopped for good after hanging twice: it stays
 * stopped until it is restarted, reloaded (a new address) or switched off.
 */
export function planFrames(input: {
	wanted: readonly PluginWanted[];
	mounted: ReadonlyMap<string, string>;
	held: ReadonlyMap<string, string>;
}): FramePlan {
	const plan: FramePlan = { unmount: [], mount: [], failed: [], release: [] };
	const wantedIds = new Set(input.wanted.map((w) => w.id));
	for (const id of input.mounted.keys()) if (!wantedIds.has(id)) plan.unmount.push(id);
	for (const id of input.held.keys()) if (!wantedIds.has(id)) plan.release.push(id);
	for (const want of input.wanted) {
		const mountedBase = input.mounted.get(want.id);
		if (want.base === null) {
			if (mountedBase !== undefined) plan.unmount.push(want.id);
			plan.failed.push({ id: want.id, error: want.error || "The plugin could not be started." });
			continue;
		}
		const heldBase = input.held.get(want.id);
		if (heldBase !== undefined) {
			if (heldBase === want.base) continue;
			plan.release.push(want.id);
		}
		if (mountedBase === want.base) continue;
		if (mountedBase !== undefined) plan.unmount.push(want.id);
		plan.mount.push(want);
	}
	return plan;
}

// ---------------------------------------------------------------- a plugin that stops answering

export const PLUGIN_HEALTH = {
	/** How often each running frame is pinged. */
	pingEveryMs: 5_000,
	/** How long a ping may go unanswered. */
	pingTimeoutMs: 4_000,
	/** Pings missed in a row before the plugin is called stopped. One long task is not a hang. */
	missesToStop: 2,
	/** How long a frame has from being made to its script answering. */
	startMs: 15_000,
	/** A plugin that hangs is started again by itself once; a second hang this soon and it waits for the user. */
	hangWindowMs: 120_000,
} as const;

/**
 * Whether an unanswered ping counts against the plugin. When far more time
 * has passed than the wait was set for, the computer was asleep or the window
 * was held back, and the plugin had no chance to answer.
 */
export function pingMissed(input: { sentAt: number; now: number; timeoutMs: number }): boolean {
	return input.now - input.sentAt <= input.timeoutMs * 3;
}

/**
 * After a hang: start the plugin again without being asked? Yes the first
 * time; not when it also hung within the window before (`earlier` is when).
 */
export function restartAfterHang(input: { earlier: readonly number[]; now: number; windowMs?: number }): boolean {
	const windowMs = input.windowMs ?? PLUGIN_HEALTH.hangWindowMs;
	return !input.earlier.some((at) => input.now - at <= windowMs);
}
