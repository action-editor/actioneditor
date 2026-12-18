/**
 * The editor page's end of the desktop app's agent endpoint.
 *
 * In the app, AI apps call the app itself (desktop/src/agent.ts) and the app
 * hands each call to this page over its bridge, so there is no loopback
 * request from the page and no pairing code. The page attaches whenever the
 * person has the endpoint switched on, and answers with the same runner the
 * browser tab's line uses (serve.ts). Browser only; makes no request.
 */

import { type DesktopAgent, type DesktopAgentStatus, desktopBridge } from "@/lib/desktop/bridge";
import { subscribePluginTools } from "@/lib/desktop/plugin-tools";
import type { BridgeToTab } from "./protocol";
import { type AgentToolSettings, agentToolCatalog, DEFAULT_AGENT_TOOL_SETTINGS } from "./run-tool";
import { type BridgeCallServer, createBridgeCallServer } from "./serve";

export interface DesktopAgentLinkState {
	/** Null until the app has answered. */
	status: DesktopAgentStatus | null;
	runningTool: string | null;
	callsDone: number;
	settings: AgentToolSettings;
	/** Switching something on or off is under way. */
	busy: boolean;
}

/** The app's agent entry, or null in a browser and in an app from before it. */
export function desktopAgent(): DesktopAgent | null {
	return desktopBridge()?.agent ?? null;
}

let state: DesktopAgentLinkState = { status: null, runningTool: null, callsDone: 0, settings: DEFAULT_AGENT_TOOL_SETTINGS, busy: false };
const listeners = new Set<() => void>();
let started = false;
let server: BridgeCallServer | null = null;
let offMessage: (() => void) | null = null;
let offPluginTools: (() => void) | null = null;

function set(patch: Partial<DesktopAgentLinkState>): void {
	state = { ...state, ...patch };
	for (const fn of [...listeners]) fn();
}

export function desktopAgentLinkState(): DesktopAgentLinkState {
	return state;
}

export function subscribeDesktopAgentLink(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

function isStatus(value: unknown): value is DesktopAgentStatus {
	return Boolean(value) && typeof value === "object" && typeof (value as DesktopAgentStatus).enabled === "boolean";
}

async function sendTools(agent: DesktopAgent, type: "hello" | "tools"): Promise<void> {
	const tools = await agentToolCatalog(state.settings);
	agent.send(type === "hello" ? { type, tools, project: typeof document === "undefined" ? null : document.title || null } : { type, tools });
}

function attach(agent: DesktopAgent): void {
	if (server) return;
	const mine = createBridgeCallServer({
		send: (message) => agent.send(message),
		settings: () => state.settings,
		onRunning: (tool, callsDone) => set({ runningTool: tool, callsDone }),
	});
	server = mine;
	offMessage = agent.onMessage((message) => {
		if (message && typeof message === "object") mine.handle(message as BridgeToTab);
	});
	agent.attach();
	void sendTools(agent, "hello").catch(() => undefined);
	// A plugin added or removed a tool, or the person switched one: the AI app is told the new list.
	let telling: ReturnType<typeof setTimeout> | null = null;
	const stop = subscribePluginTools(() => {
		if (telling) return;
		// A plugin registers its tools one after another: one list for the lot.
		telling = setTimeout(() => {
			telling = null;
			if (server === mine) void sendTools(agent, "tools").catch(() => undefined);
		}, 200);
	});
	offPluginTools = () => {
		stop();
		if (telling) clearTimeout(telling);
	};
}

function detach(): void {
	server?.stopAll();
	server = null;
	offMessage?.();
	offMessage = null;
	offPluginTools?.();
	offPluginTools = null;
	set({ runningTool: null });
}

function apply(agent: DesktopAgent, status: DesktopAgentStatus): void {
	set({ status });
	if (status.enabled) attach(agent);
	else detach();
}

/** Called once by the editor: follow the app's switch, and take calls while it is on. Does nothing outside the app. */
export function startDesktopAgentLink(): void {
	const agent = desktopAgent();
	if (!agent || started) return;
	started = true;
	agent.onStatus((status) => {
		if (isStatus(status)) apply(agent, status);
	});
	void agent
		.status()
		.then((status) => {
			if (status) apply(agent, status);
		})
		.catch(() => undefined);
}

async function change(run: (agent: DesktopAgent) => Promise<DesktopAgentStatus | null>): Promise<void> {
	const agent = desktopAgent();
	if (!agent || state.busy) return;
	set({ busy: true });
	try {
		const status = await run(agent);
		if (status) apply(agent, status);
	} finally {
		set({ busy: false });
	}
}

export const setDesktopAgentEnabled = (on: boolean) => change((agent) => agent.enable(on));
export const setDesktopAgentShared = (on: boolean) => change((agent) => agent.tunnel(on));
export const newDesktopAgentAddress = () => change((agent) => agent.newAddress());

/** Change what an AI app may do; the app is told the new tool list. */
export function setDesktopAgentSettings(patch: Partial<AgentToolSettings>): void {
	set({ settings: { ...state.settings, ...patch } });
	const agent = desktopAgent();
	if (agent && server) void sendTools(agent, "tools").catch(() => undefined);
}

export function _resetDesktopAgentLinkForTests(): void {
	detach();
	started = false;
	state = { status: null, runningTool: null, callsDone: 0, settings: DEFAULT_AGENT_TOOL_SETTINGS, busy: false };
	listeners.clear();
}
