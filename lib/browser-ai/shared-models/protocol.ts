/**
 * One copy of each model per browser: the names, messages and errors that
 * tabs (and, in stage 2, a shared worker) use to find the one realm holding a
 * model and send it work.
 *
 * Who holds a model is decided by a Web Lock named for the model build
 * (`modelLockName`). Every realm also holds a presence lock (`tabLockName`)
 * for as long as it lives, so `navigator.locks.query()` maps the model lock's
 * holder (its clientId) to a realm id, and a lock request on the presence
 * lock resolves the moment that realm closes, crashes or is discarded. The
 * browser frees both locks with the document; nothing here relies on a
 * heartbeat to know a realm is gone.
 *
 * Pure: no DOM, tested on Node.
 */

import type { LeasePriority, ModelFamily } from "../types";

export const SHARED_PROTOCOL = 1;
const PREFIX = `ec-ai:v${SHARED_PROTOCOL}`;

/** The holder must say something (accepted, queued, anything) this soon after a request reaches its inbox. */
export const ACK_DEADLINE_MS = 10_000;
/** While a request is open the asker pings its holder this often... */
export const PING_INTERVAL_MS = 5_000;
/** ...and calls a holder that has not answered a ping for this long silent. */
export const SILENCE_DEADLINE_MS = 30_000;
/** A holder keeps a model resident at least this long after another realm last used it. */
export const REMOTE_RECENT_MS = 60_000;

// ─── Names ───────────────────────────────────────────────────────────────────

/** One build of one model. Two builds of the same weights are two models. */
export interface ModelBuild {
	family: ModelFamily;
	/** The weights: a model id, a size, a language pair. Null is the family's one model. */
	variant: string | null;
	/** Where it runs: "webgpu", "wasm", "wllama", "webllm". Null is the family's default. */
	backend?: string | null;
	/** Number format: "q4f16_1", "q8", "fp32". Null is the family's default. */
	dtype?: string | null;
}

function part(value: string | null | undefined): string {
	return value === null || value === undefined || value === "" ? "-" : encodeURIComponent(value);
}

/** Stable key for a build: `family|variant|backend|dtype`, each part URI-encoded. */
export function modelKey(build: ModelBuild): string {
	return [build.family, part(build.variant), part(build.backend), part(build.dtype)].join("|");
}

export function parseModelKey(
	key: string,
): { family: string; variant: string | null; backend: string | null; dtype: string | null } | null {
	const parts = key.split("|");
	if (parts.length !== 4 || !parts[0]) return null;
	const un = (p: string) => (p === "-" ? null : decodeURIComponent(p));
	return { family: parts[0], variant: un(parts[1]), backend: un(parts[2]), dtype: un(parts[3]) };
}

/** The Web Lock whose holder is the one realm allowed to load this build. */
export function modelLockName(build: ModelBuild | string): string {
	return `${PREFIX}:model:${typeof build === "string" ? build : modelKey(build)}`;
}

export function keyFromModelLockName(name: string): string | null {
	const head = `${PREFIX}:model:`;
	return name.startsWith(head) ? name.slice(head.length) : null;
}

/** Held by a realm for its whole life: presence, and the address its inbox answers to. */
export function tabLockName(tabId: string): string {
	return `${PREFIX}:tab:${tabId}`;
}

export function tabIdFromLockName(name: string): string | null {
	const head = `${PREFIX}:tab:`;
	return name.startsWith(head) ? name.slice(head.length) : null;
}

/** BroadcastChannel only the addressed realm listens on, so a large payload is not cloned into every tab. */
export function inboxChannelName(tabId: string): string {
	return `${PREFIX}:inbox:${tabId}`;
}

/** Small announcements every realm hears (who joined, who holds what). */
export const DIRECTORY_CHANNEL = `${PREFIX}:dir`;

// ─── Messages ────────────────────────────────────────────────────────────────

/** Where a request stands in the holder's queue. */
export interface QueueInfo {
	/** Jobs that start before this one, the running ones included. 0 = running now. */
	ahead: number;
	/** Other realms with work ahead of this one. */
	aheadTabs: number;
	running: boolean;
}

export interface RequestMessage {
	t: "req";
	id: string;
	key: string;
	family: ModelFamily;
	variant: string | null;
	/** A task the holder registered for the family, or a control task starting with "@". */
	task: string;
	payload: unknown;
	priority: LeasePriority;
	reason?: string;
}

export type AskerMessage = RequestMessage | { t: "cancel"; id: string } | { t: "ping"; id: string };

export type HolderMessage =
	| { t: "ack"; id: string; queue: QueueInfo }
	| { t: "queue"; id: string; queue: QueueInfo }
	| { t: "start"; id: string }
	| { t: "progress"; id: string; data: unknown }
	| { t: "chunk"; id: string; data: unknown }
	| { t: "result"; id: string; data: unknown }
	| { t: "error"; id: string; code: SharedErrorCode; message: string }
	| { t: "pong"; id: string; state: "queued" | "running" | "unknown" }
	/** Untied: the holder asks a realm with a lease on its model to let go (a higher-priority load wants the slot). */
	| { t: "yield"; id: string };

export interface Envelope {
	v: typeof SHARED_PROTOCOL;
	from: string;
	to: string;
	msg: AskerMessage | HolderMessage;
}

export function isEnvelope(value: unknown): value is Envelope {
	if (!value || typeof value !== "object") return false;
	const e = value as Record<string, unknown>;
	if (e.v !== SHARED_PROTOCOL || typeof e.from !== "string" || typeof e.to !== "string") return false;
	const m = e.msg as Record<string, unknown> | null;
	return !!m && typeof m === "object" && typeof m.t === "string" && typeof m.id === "string";
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export type SharedErrorCode =
	/** The holder closed, crashed or was discarded: its locks are gone. Retry: another realm loads it. */
	| "holder-gone"
	/** The holder still holds its locks but stopped answering (frozen in the background, or hung). */
	| "holder-silent"
	/** The realm asked no longer holds the model (it unloaded it). Retry: find or become the holder. */
	| "not-holder"
	| "cancelled"
	| "timeout"
	| "unknown-task"
	| "failed";

export class SharedModelError extends Error {
	readonly code: SharedErrorCode;
	constructor(code: SharedErrorCode, message: string) {
		super(message);
		this.name = "SharedModelError";
		this.code = code;
	}
	/** Worth one more try: the model can be found again or loaded here. */
	get retryable(): boolean {
		return this.code === "holder-gone" || this.code === "not-holder";
	}
}

export function isRetryableSharedError(err: unknown): boolean {
	if (err instanceof SharedModelError) return err.retryable;
	// Errors cross realms as plain objects or messages; keep the code readable.
	const code = (err as { code?: unknown } | null)?.code;
	return code === "holder-gone" || code === "not-holder";
}

/** Plain-language name of the realm holding a model, for notices. */
export const OTHER_TAB = "another tab of this browser";
export const SHARED_WORKER_NAME = "this browser's shared AI worker";

export function holderGoneMessage(label: string, where = OTHER_TAB): string {
	return `${label} was running in ${where}, which closed. Trying again.`;
}

export function holderSilentMessage(label: string, where = OTHER_TAB): string {
	return `${label} is loaded in ${where}, which stopped answering (Chrome may have frozen it in the background). Switch to that tab or close it, then try again.`;
}

export function holderFrozenMessage(label: string, where = OTHER_TAB): string {
	return `${label} is loaded in ${where}, which Chrome froze in the background. Switch to that tab or close it, then try again.`;
}
