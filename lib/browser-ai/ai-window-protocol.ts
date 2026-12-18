/**
 * The wire between the embedded tab and the isolated AI window.
 *
 * The app often runs inside a GHL iframe, where it is a third-party context:
 * no cross-origin isolation (so wllama runs on one thread and memory cannot be
 * measured), and Chrome partitions BroadcastChannel, navigator.locks, Cache
 * Storage and IndexedDB by top-level site, so none of them reach a top-level
 * window of our own origin. What does reach it is `window.open` plus
 * `postMessage`: the tab keeps the WindowProxy, the window says hello through
 * `window.opener.postMessage`, the tab answers with a transferred MessagePort,
 * and this small RPC runs over the port.
 *
 * Pure: no DOM beyond the structural `PortLike`, so it is unit-tested with two
 * in-memory ports.
 */

export const AI_WINDOW_NAME = "ec-ai-window";
export const AI_WINDOW_PATH = "/ai-window";
export const AI_WINDOW_HEARTBEAT_MS = 5_000;
/** No heartbeat for this long and the tab treats the window as gone. */
export const AI_WINDOW_STALE_MS = 15_000;
/** The window keeps saying hello this long before it gives up on its opener. */
export const AI_WINDOW_HELLO_TIMEOUT_MS = 30_000;

export const HELLO = "ec-ai-window:hello";
export const CONNECT = "ec-ai-window:connect";

export interface HelloMessage {
	type: typeof HELLO;
	realmId: string;
	isolated: boolean;
	threads: number | null;
}

export function isHelloMessage(d: unknown): d is HelloMessage {
	if (!d || typeof d !== "object") return false;
	const m = d as Record<string, unknown>;
	return m.type === HELLO && typeof m.realmId === "string" && typeof m.isolated === "boolean";
}

export function isConnectMessage(d: unknown): boolean {
	return !!d && typeof d === "object" && (d as Record<string, unknown>).type === CONNECT;
}

/**
 * wllama threads for a realm. A phone stays on one (its memory ceiling, not its
 * cores, is the limit). Without cross-origin isolation there is no
 * SharedArrayBuffer and wllama runs single-threaded whatever we ask, so null
 * leaves its default. Isolated: one core for the UI, at most eight for llama.
 */
export function threadsFor(input: { cores: number; isolated: boolean; isMobile: boolean }): number | null {
	if (input.isMobile) return 1;
	if (!input.isolated) return null;
	return Math.max(1, Math.min(input.cores - 1, 8));
}

export type LinkState = "connected" | "lost";

/** Pure: is the window still with us? */
export function linkState(now: number, input: { lastBeatAt: number; closed: boolean }): LinkState {
	if (input.closed) return "lost";
	return now - input.lastBeatAt > AI_WINDOW_STALE_MS ? "lost" : "connected";
}

// ─── RPC ─────────────────────────────────────────────────────────────────────

export interface RpcRequest {
	id: number;
	method: string;
	params?: unknown;
}
export type RpcResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };
export interface RpcEvent {
	event: string;
	data?: unknown;
	/** Set when the event belongs to one in-flight request (progress). */
	id?: number;
}
export interface RpcCancel {
	cancel: number;
}
export type RpcMessage = RpcRequest | RpcResponse | RpcEvent | RpcCancel;

/**
 * What a MessagePort gives us, and what a test can fake. `onmessage` is typed
 * through a method signature so a real MessagePort (whose handler takes a full
 * MessageEvent) and an in-memory fake (which passes `{ data }`) both fit.
 */
export interface PortLike {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	// biome-ignore lint/suspicious/noExplicitAny: bivariance hack for MessagePort compatibility
	onmessage: { bivarianceHack(ev: { data: unknown } & Record<string, any>): void }["bivarianceHack"] | null;
	start?(): void;
	close?(): void;
}

export interface RpcContext {
	/** Send a progress event tied to this request. */
	emit(event: string, data?: unknown): void;
	signal: AbortSignal;
}
export type RpcHandler = (params: unknown, ctx: RpcContext) => Promise<unknown> | unknown;

export interface RpcPeer {
	call<T = unknown>(
		method: string,
		params?: unknown,
		opts?: { onEvent?: (ev: RpcEvent) => void; signal?: AbortSignal },
	): Promise<T>;
	/** Send an untied event (heartbeat, ledger, bye). */
	emit(event: string, data?: unknown): void;
	/** Reject every pending call and stop listening. */
	close(reason?: string): void;
	readonly closed: boolean;
}

export class RpcClosedError extends Error {
	constructor(reason = "The AI window connection closed.") {
		super(reason);
		this.name = "RpcClosedError";
	}
}

function isRequest(m: unknown): m is RpcRequest {
	return !!m && typeof m === "object" && typeof (m as RpcRequest).method === "string" && typeof (m as RpcRequest).id === "number";
}
function isResponse(m: unknown): m is RpcResponse {
	return !!m && typeof m === "object" && typeof (m as RpcResponse).ok === "boolean" && typeof (m as RpcResponse).id === "number";
}
function isEvent(m: unknown): m is RpcEvent {
	return !!m && typeof m === "object" && typeof (m as RpcEvent).event === "string";
}
function isCancel(m: unknown): m is RpcCancel {
	return !!m && typeof m === "object" && typeof (m as RpcCancel).cancel === "number";
}

/**
 * Both ends are peers: each serves `handlers` and can `call` the other. Ids
 * are per sender, and a response is told from a request by `ok` vs `method`,
 * so the two id spaces never collide.
 */
export function createRpcPeer(
	port: PortLike,
	handlers: Record<string, RpcHandler>,
	opts: { onEvent?: (ev: RpcEvent) => void; onClose?: (reason: string) => void } = {},
): RpcPeer {
	let nextId = 1;
	let closed = false;
	const pending = new Map<
		number,
		{ resolve: (v: unknown) => void; reject: (e: Error) => void; onEvent?: (ev: RpcEvent) => void }
	>();
	const serving = new Map<number, AbortController>();

	const send = (m: RpcMessage) => {
		if (closed) return;
		try {
			port.postMessage(m);
		} catch {
			/* port gone */
		}
	};

	port.onmessage = (ev) => {
		const m = ev.data;
		if (closed) return;
		if (isRequest(m)) {
			const handler = handlers[m.method];
			const ctl = new AbortController();
			serving.set(m.id, ctl);
			const ctx: RpcContext = {
				emit: (event, data) => send({ event, data, id: m.id }),
				signal: ctl.signal,
			};
			(async () => {
				try {
					if (!handler) throw new Error(`Unknown method: ${m.method}`);
					const result = await handler(m.params, ctx);
					send({ id: m.id, ok: true, result: result ?? null });
				} catch (err) {
					send({ id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
				} finally {
					serving.delete(m.id);
				}
			})();
			return;
		}
		if (isResponse(m)) {
			const p = pending.get(m.id);
			if (!p) return;
			pending.delete(m.id);
			if (m.ok) p.resolve(m.result);
			else p.reject(new Error(m.error));
			return;
		}
		if (isCancel(m)) {
			serving.get(m.cancel)?.abort();
			return;
		}
		if (isEvent(m)) {
			if (typeof m.id === "number") pending.get(m.id)?.onEvent?.(m);
			else opts.onEvent?.(m);
		}
	};
	port.start?.();

	const peer: RpcPeer = {
		call<T>(method: string, params?: unknown, callOpts: { onEvent?: (ev: RpcEvent) => void; signal?: AbortSignal } = {}) {
			if (closed) return Promise.reject(new RpcClosedError());
			const id = nextId++;
			return new Promise<T>((resolve, reject) => {
				pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onEvent: callOpts.onEvent });
				if (callOpts.signal) {
					const onAbort = () => {
						if (pending.delete(id)) {
							send({ cancel: id });
							reject(new Error("Stopped"));
						}
					};
					if (callOpts.signal.aborted) onAbort();
					else callOpts.signal.addEventListener("abort", onAbort, { once: true });
				}
				send({ id, method, params });
			});
		},
		emit(event, data) {
			send({ event, data });
		},
		close(reason) {
			if (closed) return;
			closed = true;
			for (const [, p] of pending) p.reject(new RpcClosedError(reason));
			pending.clear();
			for (const [, c] of serving) c.abort();
			serving.clear();
			port.onmessage = null;
			try {
				port.close?.();
			} catch {
				/* ignore */
			}
			opts.onClose?.(reason ?? "closed");
		},
		get closed() {
			return closed;
		},
	};
	return peer;
}

// ─── Method shapes shared by both ends ───────────────────────────────────────

export interface LlmLoadParams {
	backendId: "wllama" | "webllm";
	modelId: string;
	customGgufUrl?: string | null;
}
export interface LlmLoadResult {
	modelId: string;
	backendId: "wllama" | "webllm" | "remote";
	contextSize: number;
	notice: string | null;
}
export interface LlmCompleteParams {
	prompt: string;
	options?: Record<string, unknown>;
}
export interface HostHeartbeat {
	measuredBytes: number | null;
	isolated: boolean;
	threads: number | null;
	ledger: { ramBytes: number; vramBytes: number; ready: string[] } | null;
	pressure: "ok" | "elevated" | "critical";
}
export interface StorageEstimate {
	usageBytes: number | null;
	quotaBytes: number | null;
}
