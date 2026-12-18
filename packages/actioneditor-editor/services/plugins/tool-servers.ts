/**
 * Tool servers, the editor's side. A tool server has no frame and no code here: the desktop app is
 * its client (desktop/src/plugins.ts, lib/desktop/node/tool-servers.ts) and
 * hands this page the tools each one listed, inside `plugins.list()`.
 *
 * `syncToolServers` is called by the broker each time it reads the list. For
 * every tool server that is switched on, allowed to add tools for the AI and
 * connected, its tools are folded in exactly as a plugin's are
 * (lib/desktop/tool-server-tools.ts): a relay handler named
 * `plugin_<short id>_<tool>` and a row in lib/desktop/plugin-tools.ts, so the
 * in-app AI's catalogue, the agent bridge and the switches in Settings →
 * Plugins need to know nothing more. They go when the server is switched
 * off, removed, loses its key or stops answering a Reload.
 *
 * A call goes to the app (`plugins.serverCall`), which asks the server under
 * its own network rules and always answers within its time limit. The answer
 * is handed to the model wrapped as data from outside, under the server's
 * name. No server of ours is told these tools exist.
 *
 * The rows the tab shows (every tool listed, folded in or not, with the
 * reason) are kept here too.
 */
import type { DesktopPluginInfo, DesktopPlugins } from "@/lib/desktop/bridge";
import {
	dropPluginTool,
	isPluginToolActive,
	listPluginTools,
	PLUGIN_TOOL_ARGS_MAX_BYTES,
	type PluginTool,
	pluginToolArgs,
	pluginToolByName,
	pluginToolOwnerPrefix,
	putPluginTool,
	wrapPluginToolOutput,
} from "@/lib/desktop/plugin-tools";
import { planToolServerTools, type ToolServerToolRow, toolServerOutput } from "@/lib/desktop/tool-server-tools";
import { approximateSize } from "./call-table";
import { type PluginToolRelayHandler, pluginToolRelay } from "./handlers-ai";

export interface ToolServerDeps {
	registerHandler(name: string, handler: PluginToolRelayHandler): Promise<void> | void;
	unregisterHandler(name: string, handler: PluginToolRelayHandler): Promise<void> | void;
	followSwitches(): Promise<void> | void;
}

interface Folded {
	/** What was folded in: the list's `rev`, and whose name the tools carry. */
	signature: string;
	handlers: Map<string, PluginToolRelayHandler>;
}

const folded = new Map<string, Folded>();
const rows = new Map<string, readonly ToolServerToolRow[]>();
const NO_ROWS: readonly ToolServerToolRow[] = [];
const listeners = new Set<() => void>();
/** The plugins each handler asks; set at every sync, so a handler never holds a bridge that went away. */
let bridge: Pick<DesktopPlugins, "serverCall"> | null = null;
let infos = new Map<string, DesktopPluginInfo>();

function announce(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

/** Told when a server's rows change. Returns the function that stops it. */
export function subscribeToolServerRows(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Every tool a server listed, as the tab shows them. The same array until they change. */
export function toolServerRows(id: string): readonly ToolServerToolRow[] {
	return rows.get(id) ?? NO_ROWS;
}

function setRows(id: string, next: readonly ToolServerToolRow[] | null): void {
	if (next === null ? !rows.has(id) : rows.get(id) === next) return;
	if (next === null) rows.delete(id);
	else rows.set(id, next);
	announce();
}

function unfold(id: string, deps: ToolServerDeps): void {
	const had = folded.get(id);
	if (!had) return;
	folded.delete(id);
	for (const [name, handler] of had.handlers) {
		dropPluginTool(name, id);
		void Promise.resolve(deps.unregisterHandler(name, handler)).catch(() => undefined);
	}
}

/** What the AI's runner calls for one tool of a server. Throws an Error whose words start with the server's name. */
function handlerFor(id: string, registered: PluginTool): PluginToolRelayHandler {
	const handler: PluginToolRelayHandler = async (args, _onProgress, signal) => {
		const tool = pluginToolByName(registered.name);
		const info = infos.get(id);
		const who = pluginToolOwnerPrefix({ pluginName: info?.name ?? registered.pluginName, kind: "server" });
		if (!tool || folded.get(id)?.handlers.get(registered.name) !== handler) throw new Error(`${who}: this tool is not available. The tool server is off or not connected.`);
		if (!isPluginToolActive(tool.name)) throw new Error(`${who}: this tool is switched off in Settings → Plugins.`);
		if (!info?.enabled || !info.grants.includes("director.tools")) throw new Error(`${who}: it is not allowed to add tools for the AI.`);
		const call = bridge?.serverCall;
		if (!call) throw new Error(`${who}: this tool cannot be called here.`);
		const sent = pluginToolArgs(args);
		if (approximateSize(sent, PLUGIN_TOOL_ARGS_MAX_BYTES) > PLUGIN_TOOL_ARGS_MAX_BYTES) throw new Error(`${who}: the arguments are too large.`);
		if (signal?.aborted) throw new Error(`${who}: ${tool.tool} was stopped before it started.`);
		const asked = call(id, tool.remoteName ?? tool.tool, sent);
		// The app answers within its own time limit; stopping here only stops waiting for it.
		const answer = signal
			? await Promise.race([
					asked,
					new Promise<never>((_, reject) => {
						signal.addEventListener("abort", () => reject(new Error(`${who}: ${tool.tool} was stopped.`)), { once: true });
					}),
				])
			: await asked;
		// The app's sentence says what went wrong: the model and the person read it under the server's name.
		if (!answer.ok) throw new Error(`${who}: ${answer.error}`);
		return wrapPluginToolOutput({ pluginId: id, pluginName: info.name, tool: tool.tool, kind: "server" }, toolServerOutput(answer.result));
	};
	return handler;
}

async function fold(info: DesktopPluginInfo, deps: ToolServerDeps): Promise<void> {
	const server = info.server;
	if (!server) return;
	const signature = `${server.rev}:${info.name}`;
	if (folded.get(info.id)?.signature === signature) return;
	unfold(info.id, deps);
	await deps.followSwitches();
	// Counted against every other tool on the page, a plugin's or another server's.
	const plan = planToolServerTools(
		listPluginTools().filter((tool) => tool.pluginId !== info.id),
		{ id: info.id, name: info.name },
		server.tools,
	);
	const handlers = new Map<string, PluginToolRelayHandler>();
	folded.set(info.id, { signature, handlers });
	for (const tool of plan.tools) {
		const handler = handlerFor(info.id, tool);
		handlers.set(tool.name, handler);
		await deps.registerHandler(tool.name, handler);
		// Switched off or listed again while the handler was being put in place.
		if (folded.get(info.id)?.handlers !== handlers) {
			void Promise.resolve(deps.unregisterHandler(tool.name, handler)).catch(() => undefined);
			return;
		}
		putPluginTool(tool);
	}
	setRows(info.id, plan.rows);
}

/** One sync at a time: two that crossed could each fold the same server in. */
let turn: Promise<void> = Promise.resolve();

/**
 * Match the folded-in tools to the app's list. `plugins` is the bridge the
 * handlers call; `list` is what `plugins.list()` just answered.
 */
export function syncToolServers(list: readonly DesktopPluginInfo[], plugins: Pick<DesktopPlugins, "serverCall"> | null, given: Partial<ToolServerDeps> = {}): Promise<void> {
	const deps: ToolServerDeps = { ...pluginToolRelay, ...given };
	const work = async () => {
		bridge = plugins;
		infos = new Map(list.map((info) => [info.id, info]));
		for (const id of [...folded.keys()]) {
			const info = infos.get(id);
			// While it is being asked again its tools stay: a Reload must not pull a tool from under a chat.
			const keep = info?.enabled && info.grants.includes("director.tools") && (info.server?.state === "ready" || info.server?.state === "connecting");
			if (!keep) unfold(id, deps);
		}
		for (const id of [...rows.keys()]) if (!folded.has(id)) setRows(id, null);
		for (const info of list) {
			if (!info.enabled || info.server?.state !== "ready" || !info.grants.includes("director.tools")) continue;
			try {
				await fold(info, deps);
			} catch (err) {
				console.warn("[plugins] could not add a tool server's tools:", err);
			}
		}
	};
	const next = turn.then(work, work);
	turn = next.catch(() => undefined);
	return next;
}

/** The broker stopped: nothing of any server stays. */
export function clearToolServers(given: Partial<ToolServerDeps> = {}): void {
	const deps: ToolServerDeps = { ...pluginToolRelay, ...given };
	for (const id of [...folded.keys()]) unfold(id, deps);
	bridge = null;
	infos = new Map();
	if (rows.size) {
		rows.clear();
		announce();
	}
}

export function _resetToolServersForTests(): void {
	folded.clear();
	rows.clear();
	listeners.clear();
	bridge = null;
	infos = new Map();
	turn = Promise.resolve();
}
