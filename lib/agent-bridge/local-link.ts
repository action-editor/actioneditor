/**
 * The guest tab's end of the line to an agent bridge on this computer.
 *
 * The tab reads calls from the bridge's event stream at http://127.0.0.1:<port>
 * and posts progress, questions and results back. Chrome asks the person once
 * before a public page may reach this computer; until they answer, the request
 * waits, which is the "waiting-permission" state here.
 *
 * Browser only. Every request in this file goes to 127.0.0.1.
 */

import {
	type BridgeToTab,
	bridgeBaseUrl,
	createEventReader,
	type PairingCode,
	type TabToBridge,
} from "./protocol";
import {
	type AgentToolSettings,
	agentToolCatalog,
	answerAgentDownload,
	DEFAULT_AGENT_TOOL_SETTINGS,
	runGuestAgentTool,
} from "./run-tool";

export type AgentLinkStatus =
	/** Nothing asked for a connection. */
	| "idle"
	/** A pairing link opened this page; the person has not said yes yet. */
	| "asking"
	/** The request is out and nothing has answered: the browser's own permission question, usually. */
	| "waiting-permission"
	| "connected"
	| "ended";

export interface AgentLinkState {
	status: AgentLinkStatus;
	/** The code waiting for a yes, or in use. */
	code: PairingCode | null;
	/** The tool running for the agent now. */
	runningTool: string | null;
	callsDone: number;
	/** Why the line ended, in words for the person. */
	message: string | null;
	settings: AgentToolSettings;
}

/** How long a connect waits before saying the browser may be asking for permission. */
export const PERMISSION_HINT_MS = 1500;

/** The pause before the one second try of a connect that failed. */
export const CONNECT_RETRY_MS = 400;

type Fetch = typeof fetch;

export interface AgentLinkDeps {
	fetch: Fetch;
	runTool: typeof runGuestAgentTool;
	catalog: typeof agentToolCatalog;
	answer: typeof answerAgentDownload;
	projectName: () => string | null;
}

let state: AgentLinkState = {
	status: "idle",
	code: null,
	runningTool: null,
	callsDone: 0,
	message: null,
	settings: DEFAULT_AGENT_TOOL_SETTINGS,
};
const listeners = new Set<() => void>();
let session: { abort: AbortController; calls: Map<string, AbortController> } | null = null;
let deps: AgentLinkDeps | null = null;

function defaultDeps(): AgentLinkDeps {
	return {
		fetch: (...a) => fetch(...a),
		runTool: runGuestAgentTool,
		catalog: agentToolCatalog,
		answer: answerAgentDownload,
		projectName: () => (typeof document === "undefined" ? null : document.title || null),
	};
}

function set(patch: Partial<AgentLinkState>): void {
	state = { ...state, ...patch };
	for (const fn of [...listeners]) {
		try {
			fn();
		} catch {
			// A listener's problem.
		}
	}
}

export function agentLinkState(): AgentLinkState {
	return state;
}

export function subscribeAgentLink(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

/** A pairing link opened this page: hold the code until the person says yes. */
export function offerAgentPairing(code: PairingCode): void {
	if (state.status === "connected" || state.status === "waiting-permission") return;
	set({ status: "asking", code, message: null });
}

export function declineAgentPairing(): void {
	if (state.status === "asking") set({ status: "idle", code: null });
}

async function post(d: AgentLinkDeps, code: PairingCode, message: TabToBridge, signal?: AbortSignal): Promise<void> {
	await d.fetch(`${bridgeBaseUrl(code.port)}/message`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${code.token}` },
		body: JSON.stringify(message),
		credentials: "omit",
		cache: "no-store",
		...(signal ? { signal } : {}),
	});
}

/** Change what an agent may do; a connected bridge is told the new tool list. */
export function setAgentToolSettings(patch: Partial<AgentToolSettings>): void {
	set({ settings: { ...state.settings, ...patch } });
	const d = deps;
	const code = state.code;
	if (!d || !code || state.status !== "connected") return;
	void d
		.catalog(state.settings)
		.then((tools) => post(d, code, { type: "tools", tools }))
		.catch(() => undefined);
}

/**
 * Connect to the bridge and serve its calls until the line ends. Resolves when
 * it has ended, however it ended; the state says why.
 */
export async function connectAgentBridge(code: PairingCode, overrides: Partial<AgentLinkDeps> = {}): Promise<void> {
	disconnectAgentBridge(null);
	const d: AgentLinkDeps = { ...defaultDeps(), ...overrides };
	deps = d;
	const mine = { abort: new AbortController(), calls: new Map<string, AbortController>() };
	session = mine;
	set({ status: "waiting-permission", code, runningTool: null, callsDone: 0, message: null });

	const end = (message: string | null) => {
		for (const c of mine.calls.values()) c.abort();
		mine.calls.clear();
		if (session !== mine) return;
		session = null;
		set({ status: "ended", runningTool: null, message });
	};

	const open = () =>
		d.fetch(`${bridgeBaseUrl(code.port)}/events`, {
			headers: { authorization: `Bearer ${code.token}`, accept: "text/event-stream" },
			credentials: "omit",
			cache: "no-store",
			signal: mine.abort.signal,
		});
	let res: Response;
	try {
		// The request that makes Chrome ask its permission question can fail
		// even when the person says Allow (seen on Chrome 158, 2026-11-21: the
		// first request failed and the next one went through). So a failure is
		// tried once more before it is believed.
		res = await open().catch(async (err) => {
			if (mine.abort.signal.aborted) throw err;
			await new Promise((r) => setTimeout(r, CONNECT_RETRY_MS));
			if (mine.abort.signal.aborted) throw err;
			return open();
		});
	} catch {
		if (mine.abort.signal.aborted) return;
		end(
			"Could not reach the AI bridge on this computer. Check that it is still running, and that this browser may connect to devices on your local network (the site's settings, next to the address).",
		);
		return;
	}
	if (!res.ok || !res.body) {
		end(
			res.status === 403
				? "The AI bridge refused this code. Ask your AI client to connect again for a new one."
				: `The AI bridge answered ${res.status}.`,
		);
		return;
	}

	try {
		const tools = await d.catalog(state.settings);
		await post(d, code, { type: "hello", tools, project: d.projectName() }, mine.abort.signal);
	} catch {
		if (!mine.abort.signal.aborted) end("The AI bridge stopped answering.");
		return;
	}
	if (session !== mine) return;
	set({ status: "connected" });

	const send = (message: TabToBridge) => post(d, code, message, mine.abort.signal).catch(() => undefined);

	const handle = (message: BridgeToTab) => {
		if (message.type === "bye") {
			mine.abort.abort();
			end(message.reason || "The AI bridge closed the connection.");
			return;
		}
		if (message.type === "cancel") {
			mine.calls.get(message.id)?.abort();
			return;
		}
		if (message.type === "answer") {
			d.answer(message.askId, message.yes);
			return;
		}
		if (message.type !== "call" || mine.calls.has(message.id)) return;
		const stop = new AbortController();
		mine.calls.set(message.id, stop);
		const { id, tool } = message;
		void d
			.runTool(tool, message.args ?? {}, {
				settings: state.settings,
				...(message.allowDownload ? { allowDownload: message.allowDownload } : {}),
				signal: stop.signal,
				onProgress: (p) => {
					if (session === mine && state.runningTool !== tool) set({ runningTool: tool });
					void send({
						type: "progress",
						id,
						...(p.message ? { message: p.message } : {}),
						...(typeof p.progress === "number" ? { progress: p.progress } : {}),
					});
				},
				onAsk: (askId, question) => void send({ type: "ask", id, askId, question }),
			})
			.then((outcome) => {
				mine.calls.delete(id);
				if (session !== mine) return;
				set({ runningTool: null, callsDone: state.callsDone + 1 });
				return send(
					outcome.ok
						? { type: "result", id, ok: true, result: outcome.result }
						: {
								type: "result",
								id,
								ok: false,
								error: outcome.error,
								...(outcome.download ? { download: outcome.download } : {}),
							},
				);
			});
		if (session === mine) set({ runningTool: tool });
	};

	const read = createEventReader();
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			for (const message of read(decoder.decode(value, { stream: true }))) handle(message);
			if (session !== mine) return;
		}
		end("The AI bridge closed the connection.");
	} catch {
		if (session === mine) end(mine.abort.signal.aborted ? null : "The connection to the AI bridge was lost.");
	}
}

/** The person's Disconnect, or a new connection taking over. Running calls are stopped. */
export function disconnectAgentBridge(message: string | null = "Disconnected."): void {
	const s = session;
	session = null;
	if (s) {
		for (const c of s.calls.values()) c.abort();
		s.calls.clear();
		s.abort.abort();
	}
	if (state.status !== "idle" && (s || state.status === "ended")) {
		set({ status: message === null ? "idle" : "ended", runningTool: null, message, code: message === null ? null : state.code });
	}
}

export function _resetAgentLinkForTests(): void {
	session?.abort.abort();
	session = null;
	deps = null;
	state = {
		status: "idle",
		code: null,
		runningTool: null,
		callsDone: 0,
		message: null,
		settings: DEFAULT_AGENT_TOOL_SETTINGS,
	};
	listeners.clear();
}
