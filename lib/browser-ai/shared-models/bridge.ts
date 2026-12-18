/**
 * What the model manager lends the shared runner (run.ts), set when the
 * manager's module loads. The runner reads it here instead of importing the
 * manager, so a client that is bundled without the manager (the text-embed
 * client, whose bundle must stay free of the editor core) can still route
 * its calls: where the manager never loaded, there is nothing to share with
 * and the call runs here as before.
 */

import type { AcquireOptions, Lease } from "../model-manager";
import type { LeasePriority, ModelFamily } from "../types";
import type { SharedModelsHost } from "./host";
import type { CallHandlers } from "./rpc";

export interface SharedBridge {
	sharedKeyFor(family: ModelFamily, variant: string | null): string | null;
	sharedHostReady(): Promise<SharedModelsHost | null>;
	callTracked(
		holder: string,
		req: {
			key: string;
			family: ModelFamily;
			variant: string | null;
			task: string;
			payload: unknown;
			priority: LeasePriority;
			reason?: string;
		},
		h?: CallHandlers,
	): Promise<unknown>;
	acquire(family: ModelFamily, opts: AcquireOptions): Promise<Lease>;
}

let bridge: SharedBridge | null = null;

export function setSharedBridge(next: SharedBridge | null): void {
	bridge = next;
}

/** The manager's half, or null where the manager never loaded in this realm. */
export function sharedBridge(): SharedBridge | null {
	return bridge;
}

/**
 * Stage 2: this tab's link to the shared AI worker (packages/actioneditor-editor/
 * services/browser-ai/shared-ai-link.ts), when the flag is on and the worker
 * answered. A family it hosts is loaded there rather than in a tab.
 */
export interface SharedWorkerRoute {
	id: string;
	families: ReadonlySet<string>;
	/** The worker failed or stopped answering: this tab goes back to stage 1, without a reload. */
	failed(reason: string): void;
}

let workerRoute: SharedWorkerRoute | null = null;
/** Holders this realm stopped trusting (a worker that went silent): their locks are ignored. */
const ignored = new Set<string>();

export function setSharedWorkerRoute(next: SharedWorkerRoute | null): void {
	workerRoute = next;
}

export function sharedWorkerRoute(): SharedWorkerRoute | null {
	return workerRoute;
}

export function ignoreHolder(id: string): void {
	ignored.add(id);
}

export function isIgnoredHolder(id: string | null | undefined): boolean {
	return !!id && ignored.has(id);
}
