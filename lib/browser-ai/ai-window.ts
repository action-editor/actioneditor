/**
 * The tab's side of the isolated AI window (see ai-window-protocol.ts).
 *
 * `openAiWindow` runs on a user gesture (popups need one), keeps the
 * WindowProxy, waits for the window's hello, hands it a MessagePort and runs
 * the RPC. While connected, `BrowserLLMEngine`'s backend factory returns an
 * `AiWindowBackend` (lib/llm/backends/ai-window-backend.ts) so every LLM load
 * and completion happens in the window, where wllama has threads and memory
 * is measured. The ledger, leases and work gate stay in the tab: the window is
 * one executor, not a second scheduler.
 *
 * Lost (closed, crashed, no heartbeat for 15 s): the tab unloads its LLM entry
 * so the next acquire loads in the iframe again, and says so.
 */

import {
	AI_WINDOW_HEARTBEAT_MS,
	AI_WINDOW_NAME,
	AI_WINDOW_PATH,
	CONNECT,
	createRpcPeer,
	type HostHeartbeat,
	isHelloMessage,
	linkState,
	type RpcEvent,
	type RpcPeer,
	type StorageEstimate,
} from "./ai-window-protocol";

export type AiWindowStatus = "closed" | "opening" | "connected" | "lost";

export interface AiWindowState {
	status: AiWindowStatus;
	isolated: boolean;
	threads: number | null;
	measuredBytes: number | null;
	ledger: HostHeartbeat["ledger"];
	pressure: HostHeartbeat["pressure"] | null;
	storage: StorageEstimate | null;
	since: number | null;
	error: string | null;
}

const initial: AiWindowState = {
	status: "closed",
	isolated: false,
	threads: null,
	measuredBytes: null,
	ledger: null,
	pressure: null,
	storage: null,
	since: null,
	error: null,
};

let state: AiWindowState = initial;
let win: Window | null = null;
let peer: RpcPeer | null = null;
let lastBeatAt = 0;
let watchdog: ReturnType<typeof setInterval> | null = null;
let listening = false;
const listeners = new Set<(s: AiWindowState) => void>();

function emit(): void {
	for (const fn of listeners) {
		try {
			fn(state);
		} catch {
			/* ignore */
		}
	}
}

function patch(p: Partial<AiWindowState>): void {
	state = { ...state, ...p };
	emit();
}

export function getAiWindow(): AiWindowState {
	return state;
}

export function subscribeAiWindow(fn: (s: AiWindowState) => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function isAiWindowConnected(): boolean {
	return state.status === "connected" && peer !== null && !peer.closed;
}

/** This realm is the window itself. */
export function isAiWindowHost(): boolean {
	return typeof window !== "undefined" && window.location.pathname === AI_WINDOW_PATH;
}

/** Offered on desktops that can open a popup; never on phones or inside the window. */
export function aiWindowAvailable(opts: { isMobile: boolean }): boolean {
	if (typeof window === "undefined" || isAiWindowHost()) return false;
	if (opts.isMobile) return false;
	return typeof window.open === "function";
}

function onHostEvent(ev: RpcEvent): void {
	if (ev.event === "heartbeat") {
		const hb = ev.data as HostHeartbeat;
		lastBeatAt = Date.now();
		patch({
			measuredBytes: hb.measuredBytes ?? null,
			isolated: hb.isolated,
			threads: hb.threads ?? null,
			ledger: hb.ledger ?? null,
			pressure: hb.pressure ?? null,
		});
		return;
	}
	if (ev.event === "storage") {
		patch({ storage: ev.data as StorageEstimate });
		return;
	}
	if (ev.event === "bye") markLost("closed");
}

async function releaseTabLlm(reason: string): Promise<void> {
	try {
		const manager = await import("./model-manager");
		const entry = manager.getEntry("llm");
		if (entry && entry.state !== "unloaded") {
			await manager.unload("llm", { force: true, reason });
		}
	} catch {
		/* the next acquire reloads locally anyway */
	}
}

function markLost(how: "closed" | "lost", error?: string): void {
	if (watchdog) {
		clearInterval(watchdog);
		watchdog = null;
	}
	const wasConnected = state.status === "connected";
	peer?.close(how === "closed" ? "The AI window was closed." : "The AI window stopped answering.");
	peer = null;
	win = null;
	patch({
		...initial,
		status: how === "closed" ? "closed" : "lost",
		error: error ?? null,
	});
	if (wasConnected) {
		void releaseTabLlm(how === "closed" ? "AI window closed" : "AI window lost");
		void import("./model-manager").then((m) =>
			m._noticeFromOutside({
				kind: "ai-window",
				message:
					how === "closed"
						? "The AI window was closed. Models load in this tab again."
						: "The AI window stopped answering. Models load in this tab again.",
			}),
		);
	}
}

function startWatchdog(): void {
	if (watchdog) clearInterval(watchdog);
	watchdog = setInterval(() => {
		if (!win || !peer) return;
		const closed = (() => {
			try {
				return win.closed;
			} catch {
				return true;
			}
		})();
		if (linkState(Date.now(), { lastBeatAt, closed }) === "lost") markLost(closed ? "closed" : "lost");
	}, Math.min(AI_WINDOW_HEARTBEAT_MS, 2_000));
}

function ensureListener(): void {
	if (listening || typeof window === "undefined") return;
	listening = true;
	window.addEventListener("message", (ev: MessageEvent) => {
		if (!win || ev.source !== win) return;
		if (ev.origin !== window.location.origin) return;
		if (!isHelloMessage(ev.data)) return;
		if (peer && !peer.closed) return; // already connected; a reload of the window says hello again below
		const channel = new MessageChannel();
		peer = createRpcPeer(channel.port1, tabHandlers, {
			onEvent: onHostEvent,
			onClose: () => {
				/* markLost handles state */
			},
		});
		try {
			win.postMessage({ type: CONNECT }, window.location.origin, [channel.port2]);
		} catch (err) {
			peer.close("connect failed");
			peer = null;
			patch({ status: "lost", error: err instanceof Error ? err.message : String(err) });
			return;
		}
		lastBeatAt = Date.now();
		patch({
			status: "connected",
			isolated: ev.data.isolated,
			threads: ev.data.threads ?? null,
			since: Date.now(),
			error: null,
		});
		startWatchdog();
		// New loads go to the window: let the tab's model go once nothing holds it.
		void import("./llm-session").then((m) => m.switchLlmModel()).catch(() => {});
		void aiWindowCall<StorageEstimate>("storage.estimate").then((s) => patch({ storage: s })).catch(() => {});
	});
}

/** Methods the window may call on the tab. Few: the tab is in charge. */
const tabHandlers = {
	ping: () => "pong",
};

/**
 * Open (or focus) the AI window. Must run inside a user gesture. Returns false
 * when the popup was blocked or the window cannot be offered here.
 */
export function openAiWindow(): boolean {
	if (typeof window === "undefined" || isAiWindowHost()) return false;
	if (win && !win.closed) {
		try {
			win.focus();
		} catch {
			/* ignore */
		}
		return true;
	}
	ensureListener();
	const w = 560;
	const h = 680;
	const left = Math.max(0, Math.round((screen.availWidth - w) / 2));
	const top = Math.max(0, Math.round((screen.availHeight - h) / 2));
	const url = AI_WINDOW_PATH;
	let opened: Window | null = null;
	try {
		opened = window.open(url, AI_WINDOW_NAME, `width=${w},height=${h},left=${left},top=${top},menubar=no,toolbar=no`);
	} catch {
		opened = null;
	}
	if (!opened) {
		patch({ status: "closed", error: "The browser blocked the pop-up. Allow pop-ups for this site and try again." });
		return false;
	}
	win = opened;
	patch({ status: "opening", error: null });
	// A window that never says hello (blocked script, wrong origin) is reported.
	const started = Date.now();
	const wait = setInterval(() => {
		if (state.status !== "opening") {
			clearInterval(wait);
			return;
		}
		if (win?.closed) {
			clearInterval(wait);
			markLost("closed");
			return;
		}
		if (Date.now() - started > 30_000) {
			clearInterval(wait);
			patch({ status: "lost", error: "The AI window did not connect." });
		}
	}, 1_000);
	return true;
}

export function closeAiWindow(): void {
	const w = win;
	markLost("closed");
	try {
		w?.close();
	} catch {
		/* ignore */
	}
}

/** Call a method on the window. Rejects when the window is not connected. */
export function aiWindowCall<T = unknown>(
	method: string,
	params?: unknown,
	opts?: { onEvent?: (ev: RpcEvent) => void; signal?: AbortSignal },
): Promise<T> {
	if (!peer || peer.closed) return Promise.reject(new Error("The AI window is not connected."));
	return peer.call<T>(method, params, opts);
}

/** Test hook. */
export function _resetAiWindowForTests(): void {
	if (watchdog) clearInterval(watchdog);
	watchdog = null;
	peer?.close();
	peer = null;
	win = null;
	state = initial;
}
