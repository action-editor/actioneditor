/**
 * Stage 2 of one copy per browser (lib/browser-ai/shared-models/): link this
 * tab to the shared AI worker (shared-ai.worker.ts), a SharedWorker that loads
 * a model once for every editor tab of this browser and keeps it while any of
 * them is open.
 *
 * Off unless PUBLIC_BROWSER_AI_SHARED_WORKER is "on", or this browser's
 * localStorage "ec-ai:shared-worker" is "on" ("off" there turns it off even
 * with the flag on). Nothing happens without SharedWorker (Safari on iOS,
 * Chrome on Android before 148), in the cross-origin-isolated AI window (a
 * worker shared with it would need its own isolation), or when sharing itself
 * is off; stage 1 (a tab holds each model) carries on.
 *
 * The worker is a holder like any tab: it holds each model's Web Lock and
 * answers the same RPC, so tabs find it with the same lock query. The link
 * adds a faster road (its port, which moves buffers instead of copying them)
 * and tells runShared which families the worker hosts, so a model nobody holds
 * loads there rather than in a tab. If the worker fails to start, closes, or
 * stops answering, this tab drops the link and goes back to stage 1 on the
 * spot, without a reload.
 */

import { ignoreHolder, setSharedWorkerRoute, type SharedWorkerRoute } from "@/lib/browser-ai/shared-models/bridge";
import { browserLocks, whenFree } from "@/lib/browser-ai/shared-models/locks";
import { SHARED_PROTOCOL, tabLockName } from "@/lib/browser-ai/shared-models/protocol";

const STORAGE_KEY = "ec-ai:shared-worker";
/** The worker module is fetched and compiled on first use; a dev server compiles it first. */
const HELLO_DEADLINE_MS = 20_000;

export function sharedWorkerWanted(): boolean {
	let local: string | null = null;
	try {
		local = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
	} catch {
		/* storage blocked */
	}
	if (local === "off") return false;
	if (local === "on") return true;
	return process.env.PUBLIC_BROWSER_AI_SHARED_WORKER === "on";
}

export interface SharedWorkerLinkState {
	state: "off" | "connecting" | "linked" | "failed";
	workerId: string | null;
	families: string[];
	reason: string | null;
}

let linkState: SharedWorkerLinkState = { state: "off", workerId: null, families: [], reason: null };

/** For the status UI and the proofs: is this tab linked, and if not, why. */
export function sharedWorkerLinkState(): SharedWorkerLinkState {
	return linkState;
}

let port: MessagePort | null = null;

/** End the worker for every tab (it frees its locks; each tab drops its link and returns to stage 1). */
export function closeSharedAiWorker(): void {
	port?.postMessage({ t: "ec-ai:worker-close" });
}

export function linkSharedAiWorker(): () => void {
	if (typeof window === "undefined" || typeof SharedWorker !== "function") return () => {};
	if ((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true) return () => {};
	if (!sharedWorkerWanted()) return () => {};
	let stopped = false;
	let failed = false;
	let route: SharedWorkerRoute | null = null;
	let tabId: string | null = null;
	let dropHost: (() => void) | null = null;
	const watch = new AbortController();
	let timer: ReturnType<typeof setTimeout> | null = null;

	const fail = (reason: string) => {
		if (failed) return;
		failed = true;
		if (timer) clearTimeout(timer);
		watch.abort();
		setSharedWorkerRoute(null);
		if (route) ignoreHolder(route.id);
		dropHost?.();
		try {
			port?.close();
		} catch {
			/* already closed */
		}
		port = null;
		linkState = { state: "failed", workerId: route?.id ?? null, families: [], reason };
		console.warn(`[browser-ai] the shared AI worker is off in this tab: ${reason}. Models load in the tabs again.`);
	};

	linkState = { state: "connecting", workerId: null, families: [], reason: null };
	void (async () => {
		const { sharedHostReady } = await import("@/lib/browser-ai/model-manager");
		const host = await sharedHostReady();
		if (stopped) return;
		if (!host) {
			linkState = { state: "off", workerId: null, families: [], reason: "sharing is off in this tab" };
			return;
		}
		tabId = host.tabId;
		let worker: SharedWorker;
		try {
			worker = new SharedWorker(new URL("./shared-ai.worker.ts", import.meta.url), {
				type: "module",
				name: "ec-browser-ai",
			});
		} catch (err) {
			fail(`it could not start (${err instanceof Error ? err.message : String(err)})`);
			return;
		}
		const p = worker.port;
		port = p;
		worker.onerror = () => fail("it failed to start");
		p.onmessage = (ev: MessageEvent) => {
			const d = ev.data as { t?: string; v?: number; workerId?: unknown; families?: unknown } | null;
			if (d?.t === "ec-ai:worker-hello") {
				if (route || failed) return;
				if (d.v !== SHARED_PROTOCOL || typeof d.workerId !== "string") {
					fail("it speaks another version of the protocol");
					return;
				}
				const families = Array.isArray(d.families) ? d.families.filter((f): f is string => typeof f === "string") : [];
				const id = d.workerId;
				if (timer) clearTimeout(timer);
				host.setRoute(id, (env, transfer) => p.postMessage(env, transfer ?? []));
				dropHost = () => host.setRoute(id, null);
				route = { id, families: new Set(families), failed: fail };
				setSharedWorkerRoute(route);
				linkState = { state: "linked", workerId: id, families, reason: null };
				// The worker closed or crashed: its presence lock goes with it.
				const locks = browserLocks();
				if (locks) {
					void whenFree(locks, tabLockName(id), watch.signal).then(
						() => fail("it closed"),
						() => {},
					);
				}
				return;
			}
			host.receive(ev.data);
		};
		p.start();
		p.postMessage({ t: "ec-ai:tab-hello", v: SHARED_PROTOCOL, tabId: host.tabId });
		timer = setTimeout(() => {
			if (!route) fail(`it did not answer within ${HELLO_DEADLINE_MS / 1000} s`);
		}, HELLO_DEADLINE_MS);
	})().catch((err) => fail(err instanceof Error ? err.message : String(err)));

	const bye = () => {
		try {
			port?.postMessage({ t: "ec-ai:tab-bye", tabId });
		} catch {
			/* closed */
		}
	};
	window.addEventListener("pagehide", bye);
	return () => {
		stopped = true;
		window.removeEventListener("pagehide", bye);
		bye();
		watch.abort();
		if (timer) clearTimeout(timer);
		if (route) setSharedWorkerRoute(null);
		dropHost?.();
		linkState = { state: "off", workerId: null, families: [], reason: null };
	};
}
