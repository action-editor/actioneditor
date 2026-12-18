/**
 * The window's side of the isolated AI window (see ai-window-protocol.ts).
 *
 * Served with COOP/COEP (src/site-rules.ts, `/ai-window` only), so this realm is
 * cross-origin isolated: wllama gets threads, and
 * `performance.measureUserAgentSpecificMemory` gives exact page memory. It
 * says hello to its opener, takes the MessagePort the tab sends back, and
 * serves the LLM through its own `BrowserLLMEngine` and model manager. The
 * model is pinned here: the tab decides when it goes.
 */

import {
	AI_WINDOW_HEARTBEAT_MS,
	AI_WINDOW_HELLO_TIMEOUT_MS,
	createRpcPeer,
	HELLO,
	type HostHeartbeat,
	isConnectMessage,
	type LlmCompleteParams,
	type LlmLoadParams,
	type LlmLoadResult,
	type RpcPeer,
	type StorageEstimate,
	threadsFor,
} from "./ai-window-protocol";
import { realmId } from "./realm-sync";

export type HostStatus = "waiting" | "connected" | "orphan" | "disconnected";

export interface HostState {
	status: HostStatus;
	isolated: boolean;
	threads: number | null;
	measuredBytes: number | null;
	since: number | null;
}

let state: HostState = { status: "waiting", isolated: false, threads: null, measuredBytes: null, since: null };
const listeners = new Set<(s: HostState) => void>();
let peer: RpcPeer | null = null;
let started = false;

function patch(p: Partial<HostState>): void {
	state = { ...state, ...p };
	for (const fn of listeners) {
		try {
			fn(state);
		} catch {
			/* ignore */
		}
	}
}

export function getHostState(): HostState {
	return state;
}

export function subscribeHost(fn: (s: HostState) => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

function isolated(): boolean {
	return (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

function isMobileUa(): boolean {
	return typeof navigator !== "undefined" && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
}

/** Exact memory of this page, or null where the API is missing. */
export async function measureMemory(): Promise<number | null> {
	try {
		const perf = performance as unknown as {
			measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
		};
		if (!perf.measureUserAgentSpecificMemory) return null;
		const r = await perf.measureUserAgentSpecificMemory();
		return typeof r?.bytes === "number" ? r.bytes : null;
	} catch {
		return null;
	}
}

async function storageEstimate(): Promise<StorageEstimate> {
	try {
		const est = await navigator.storage?.estimate?.();
		return { usageBytes: est?.usage ?? null, quotaBytes: est?.quota ?? null };
	} catch {
		return { usageBytes: null, quotaBytes: null };
	}
}

const hostHandlers = {
	"llm.load": async (params: unknown, ctx: { emit: (e: string, d?: unknown) => void; signal: AbortSignal }): Promise<LlmLoadResult> => {
		const p = params as LlmLoadParams;
		const { acquireLlm } = await import("./llm-session");
		const { BrowserLLMEngine } = await import("../llm/engine");
		const custom = p.customGgufUrl ?? (p.modelId.startsWith("https://") ? p.modelId : null);
		const lease = await acquireLlm({
			modelId: p.modelId,
			backendId: p.backendId,
			customGgufUrl: custom,
			reason: "AI window host",
			priority: "interactive",
			pin: true,
			force: true,
			noFallback: true,
			// The tab that sent this asked before its own load reached the window.
			download: "granted",
			signal: ctx.signal,
			onProgress: (pct, message) => ctx.emit("progress", { pct, message }),
		});
		lease.release();
		const engine = BrowserLLMEngine.getInstance();
		return {
			modelId: engine.modelId,
			backendId: engine.backendId,
			contextSize: engine.contextSize,
			notice: engine.notice,
		};
	},
	"llm.complete": async (params: unknown): Promise<string> => {
		const p = params as LlmCompleteParams;
		const { BrowserLLMEngine } = await import("../llm/engine");
		const engine = BrowserLLMEngine.getInstance();
		if (engine.status !== "ready") throw new Error("The AI window has no model loaded.");
		return engine.complete(p.prompt, p.options as never);
	},
	"llm.status": async () => {
		const { BrowserLLMEngine } = await import("../llm/engine");
		const e = BrowserLLMEngine.getInstance();
		return { status: e.status, modelId: e.modelId, backendId: e.backendId, contextSize: e.contextSize, notice: e.notice };
	},
	"llm.unload": async () => {
		const manager = await import("./model-manager");
		manager.pin("llm", false);
		await manager.unload("llm", { force: true, reason: "the tab asked" }).catch(() => {});
		return true;
	},
	"llm.webgpu": async () => {
		const { BrowserLLMEngine } = await import("../llm/engine");
		return BrowserLLMEngine.getInstance().isWebGPUAvailable();
	},
	"storage.estimate": () => storageEstimate(),
	"caches.clear": async () => {
		const { purgeModelCaches } = await import("./cache-tools");
		return purgeModelCaches();
	},
	"memory.measure": () => measureMemory(),
};

/** Boot the host in this window. Idempotent; returns a stop function. */
export function startAiWindowHost(): () => void {
	if (typeof window === "undefined" || started) return () => {};
	started = true;
	const stops: Array<() => void> = [];
	const iso = isolated();
	const threads = threadsFor({
		cores: typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4,
		isolated: iso,
		isMobile: isMobileUa(),
	});
	patch({ isolated: iso, threads });

	const opener = window.opener as Window | null;
	if (!opener) {
		patch({ status: "orphan" });
		return () => {};
	}

	// Say hello until the tab answers with a port.
	const sayHello = () => {
		try {
			opener.postMessage({ type: HELLO, realmId, isolated: iso, threads }, window.location.origin);
		} catch {
			/* opener gone */
		}
	};
	const helloStart = Date.now();
	sayHello();
	const helloTimer = setInterval(() => {
		if (peer) {
			clearInterval(helloTimer);
			return;
		}
		if (Date.now() - helloStart > AI_WINDOW_HELLO_TIMEOUT_MS) {
			clearInterval(helloTimer);
			patch({ status: "orphan" });
			return;
		}
		sayHello();
	}, 1_000);
	stops.push(() => clearInterval(helloTimer));

	let releaseKeepAlive: (() => void) | null = null;
	let beat: ReturnType<typeof setInterval> | null = null;
	let beats = 0;

	const onMessage = (ev: MessageEvent) => {
		if (ev.origin !== window.location.origin) return;
		if (!isConnectMessage(ev.data) || !ev.ports?.[0]) return;
		peer?.close("replaced");
		peer = createRpcPeer(ev.ports[0], hostHandlers, {
			onClose: () => {
				patch({ status: "disconnected" });
				if (beat) clearInterval(beat);
				beat = null;
				releaseKeepAlive?.();
				releaseKeepAlive = null;
			},
		});
		patch({ status: "connected", since: Date.now() });
		void import("../util/browser-keepalive").then((k) => {
			releaseKeepAlive = k.acquireKeepAlive();
		});
		const sendBeat = async () => {
			if (!peer || peer.closed) return;
			beats += 1;
			// Exact memory every 30 s; it is not free.
			if (beats % 6 === 1) {
				const bytes = await measureMemory();
				patch({ measuredBytes: bytes });
				try {
					const pressure = await import("./pressure-monitor");
					pressure.setMeasuredBytes(bytes);
				} catch {
					/* ignore */
				}
			}
			let ledger: HostHeartbeat["ledger"] = null;
			let pressure: HostHeartbeat["pressure"] = "ok";
			try {
				const manager = await import("./model-manager");
				const snap = manager.getSnapshot();
				ledger = {
					ramBytes: snap.resident.ramBytes,
					vramBytes: snap.resident.vramBytes,
					ready: snap.entries.filter((e) => e.state === "ready").map((e) => `${e.family}:${e.variant ?? ""}`),
				};
				pressure = snap.pressure;
			} catch {
				/* manager not up yet */
			}
			const hb: HostHeartbeat = { measuredBytes: state.measuredBytes, isolated: iso, threads, ledger, pressure };
			peer.emit("heartbeat", hb);
		};
		void sendBeat();
		beat = setInterval(() => void sendBeat(), AI_WINDOW_HEARTBEAT_MS);
		void storageEstimate().then((s) => peer?.emit("storage", s));
	};
	window.addEventListener("message", onMessage);
	stops.push(() => window.removeEventListener("message", onMessage));

	const onPagehide = () => peer?.emit("bye");
	window.addEventListener("pagehide", onPagehide);
	stops.push(() => window.removeEventListener("pagehide", onPagehide));

	return () => {
		for (const fn of stops.splice(0)) fn();
		if (beat) clearInterval(beat);
		peer?.close("host stopped");
		peer = null;
		releaseKeepAlive?.();
		started = false;
	};
}
