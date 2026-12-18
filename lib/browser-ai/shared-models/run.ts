/**
 * The client half of one copy per browser: run a family's task where its
 * model is. A client wraps its public entry point:
 *
 *   export function embedTexts(texts, opts) {
 *     return runShared({ family: "text-embed", variant: null, task: "embed",
 *       payload: { texts }, local: () => embedTextsLocal(texts, opts), ... });
 *   }
 *   registerSharedTask("text-embed", "embed", (p, ctx) => embedTextsLocal(p.texts, { signal: ctx.signal }));
 *
 * `local` must lease the family with `sharedLocalOnly: true`, so it loads
 * only when no tab holds the model and says "not-holder" when one does.
 * Where sharing is off (no Web Locks, switched off, Node tests) `local` runs
 * as before.
 */

import type { LeasePriority, ModelFamily } from "../types";
import { isIgnoredHolder, sharedBridge, sharedWorkerRoute } from "./bridge";
import { isRetryableSharedError, type QueueInfo, SharedModelError } from "./protocol";

export { registerSharedTask } from "./host";

export interface RunSharedOptions<T> {
	family: ModelFamily;
	variant: string | null;
	task: string;
	/** Must survive structured clone (no functions, no DOM nodes). */
	payload: unknown;
	/** Runs the model in this realm. */
	local: () => Promise<T>;
	signal?: AbortSignal;
	priority?: LeasePriority;
	reason?: string;
	/** Progress the holder reports (load and task), in the shape its task sends. */
	onProgress?: (data: unknown) => void;
	onChunk?: (data: unknown) => void;
	/** Where the call waits in the holder's queue. */
	onQueue?: (info: QueueInfo) => void;
	/** Buffers to move rather than copy where the route allows (the shared worker's port). */
	transfer?: Transferable[];
}

/** How long to wait for a holder whose presence lock the lock query did not show yet. */
const UNRESOLVED_WAITS = 5;

/**
 * Whether another realm of this browser holds a family's build now, so work
 * for it would go there rather than load it here. False where sharing is off
 * or this realm holds it. A client whose load is a separate step from its
 * work (a load, then each job on it) asks this before loading.
 */
export async function heldElsewhere(family: ModelFamily, variant: string | null): Promise<boolean> {
	const bridge = sharedBridge();
	const key = bridge?.sharedKeyFor(family, variant) ?? null;
	if (!bridge || !key) return false;
	const host = await bridge.sharedHostReady();
	if (!host || host.holds(key)) return false;
	const who = await host.whoHolds(key);
	return who.held && !isIgnoredHolder(who.holder);
}

export async function runShared<T>(o: RunSharedOptions<T>): Promise<T> {
	let retried = false;
	let waits = 0;
	let askedWorker = false;
	for (;;) {
		if (o.signal?.aborted) throw new Error("Stopped");
		// Read on every pass: the manager may first load during `local` (its
		// lease is what imports it), and the retry then goes where the model is.
		const bridge = sharedBridge();
		const key = bridge?.sharedKeyFor(o.family, o.variant) ?? null;
		const host = bridge && key ? await bridge.sharedHostReady() : null;
		let holder: string | null = null;
		if (key && host && !host.holds(key)) {
			const who = await host.whoHolds(key);
			if (who.held && !who.holder && waits < UNRESOLVED_WAITS) {
				waits++;
				await new Promise((r) => setTimeout(r, 50 * waits));
				continue;
			}
			holder = isIgnoredHolder(who.holder) ? null : who.holder;
			// Stage 2: nobody holds it and the shared AI worker hosts the family,
			// so it loads there (once per call; a worker that declines leaves it here).
			const route = sharedWorkerRoute();
			if (!who.held && bridge && route?.families.has(o.family) && !askedWorker) {
				askedWorker = true;
				try {
					await bridge.callTracked(
						route.id,
						{
							key,
							family: o.family,
							variant: o.variant,
							task: "@load",
							payload: { key, family: o.family, variant: o.variant },
							priority: o.priority ?? "interactive",
							reason: o.reason,
						},
						{ signal: o.signal, onProgress: o.onProgress },
					);
				} catch (err) {
					if (o.signal?.aborted) throw err;
					route.failed(`it could not load ${o.family}: ${err instanceof Error ? err.message : String(err)}`);
				}
				continue;
			}
		}
		if (!holder || !bridge || !key) {
			try {
				// This tab holds it: its own calls take turns with other tabs' (one at a time, round robin).
				if (host && key && host.holds(key)) return await host.runLocal(key, () => o.local(), o.signal);
				return await o.local();
			} catch (err) {
				// Another tab took the model between the look and the load: use its copy.
				if (!retried && isRetryableSharedError(err) && !o.signal?.aborted) {
					retried = true;
					continue;
				}
				throw err;
			}
		}
		try {
			return (await bridge.callTracked(
				holder,
				{
					key,
					family: o.family,
					variant: o.variant,
					task: o.task,
					payload: o.payload,
					priority: o.priority ?? "interactive",
					reason: o.reason,
				},
				{
					signal: o.signal,
					onProgress: o.onProgress,
					onChunk: o.onChunk,
					onQueue: o.onQueue,
					transfer: o.transfer,
				},
			)) as T;
		} catch (err) {
			// The shared AI worker went silent: this tab stops using it and runs the
			// call here (stage 1), without a reload.
			const route = sharedWorkerRoute();
			if (route && holder === route.id && err instanceof SharedModelError && err.code === "holder-silent") {
				route.failed("it stopped answering");
				if (!retried && !o.signal?.aborted) {
					retried = true;
					continue;
				}
			}
			// The holder closed or let the model go: once more, wherever it is now
			// (here, if this tab wins the lock).
			if (!retried && isRetryableSharedError(err) && !o.signal?.aborted) {
				retried = true;
				continue;
			}
			throw err;
		}
	}
}
