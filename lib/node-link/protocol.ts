/**
 * What a person's own machines (nodes) say to each other about jobs: a tab, the
 * desktop app, a Hugging Face Space, the person's own AI Studio copy. Nothing
 * here goes through a server of ours.
 *
 * This file has no imports, so every runtime and the tests can read it.
 */

export const NODE_LINK_VERSION = 1;

/** Every route lives under this path. */
export const NODE_PATH = "/node";

/** The header that carries a request's signature: v1.<from>.<to>.<ts>.<nonce>.<sig>. */
export const SIG_HEADER = "x-node-sig";

/** How far a request's clock may be from ours, in seconds. */
export const MAX_CLOCK_SKEW_S = 120;

/** How long a nonce is remembered. Longer than twice the skew, so a replay always hits the cache. */
export const NONCE_TTL_MS = 5 * 60_000;

/** Longest long poll. Quick tunnels held 110 s in stage 0; 25 s leaves room for every proxy in between. */
export const MAX_WAIT_S = 25;

/** A blob moves in pieces of this size, so a cut costs at most one piece. */
export const BLOB_CHUNK_BYTES = 8 * 1024 * 1024;

/** Largest piece a node accepts in one request. */
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

/** Largest JSON body a node accepts. */
export const MAX_JSON_BYTES = 1024 * 1024;

/** A claimed job is given back to the queue when its runner has not been heard from for this long. */
export const LEASE_MS = 60_000;

/** A job whose lease ran out this many times is failed instead of run again. */
export const MAX_ATTEMPTS = 3;

/** Finished jobs (and what they made) are kept this long for their sender to collect. */
export const KEEP_FINISHED_MS = 7 * 24 * 3600_000;

/** A pairing code works once, for this long. */
export const PAIRING_TTL_MS = 10 * 60_000;

/** In a pairing link: https://www.actioneditor.com/#pair=<payload>. A fragment never reaches a server. */
export const PAIR_HASH_PREFIX = "#pair=";

/** Allows every tool. Only for a person's own machines that they chose to trust fully. */
export const ALL_TOOLS = "*";

export type NodeKind = "tab" | "desktop" | "space" | "studio" | "script";

export interface BlobRef {
	sha256: string;
	size: number;
	mime?: string;
	/** Nodes the blob can be fetched from. */
	at?: NodeAddress[];
}

export interface NodeAddress {
	nodeId: string;
	url: string;
}

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled";

export const FINISHED_STATES: readonly JobState[] = ["done", "failed", "cancelled"];

export interface JobResult {
	ok: boolean;
	value?: unknown;
	outputs?: BlobRef[];
	error?: string;
}

export interface JobQuestion {
	askId: number;
	text: string;
	data?: unknown;
}

/** What the sender asks a node to do. */
export interface JobSubmit {
	/** A ULID made by the sender. Sending the same id again returns the same job. */
	jobId: string;
	tool: string;
	args: Record<string, unknown>;
	inputs?: BlobRef[];
}

/** What the sender sees of its job. */
export interface JobView {
	jobId: string;
	tool: string;
	state: JobState;
	/** Goes up on every change; pass it back as `after` to wait for the next one. */
	version: number;
	/** Jobs ahead of this one, while queued. */
	position?: number;
	progress?: number;
	message?: string;
	ask?: JobQuestion;
	result?: JobResult;
	attempts: number;
	createdAt: number;
	updatedAt: number;
}

export interface HelloView {
	nodeId: string;
	pubkey: string;
	name: string;
	kind: NodeKind;
	version: number;
	/** Tools this node will run for the caller. */
	tools: string[];
	/**
	 * How the node is doing, e.g. { ready, jobs }: only for a signed, trusted caller, so a
	 * node on a public address shows nothing about its owner to anyone else.
	 */
	status?: Record<string, unknown>;
}

/** First message of a pairing, from the node that opened the link. */
export interface PairRequest {
	code: string;
	pubkey: string;
	name: string;
	kind: NodeKind;
	/** Tools the inviting node may run on the joiner. */
	allowYou: string[];
	/** Where the joiner can be reached, if anywhere. */
	urls?: string[];
}

export interface PairResponse {
	nodeId: string;
	pubkey: string;
	name: string;
	kind: NodeKind;
	/** Tools the joiner may run on the inviting node. */
	allow: string[];
}

/** What a pairing link carries. */
export interface PairingInvite {
	v: 1;
	/** The inviting node's address. */
	u: string;
	/** Its nodeId, which the joiner checks against the key it is answered with. */
	n: string;
	/** One-time code. */
	c: string;
}

export interface BlobStatus {
	size: number;
	received: number;
	complete: boolean;
}

/** Error answers carry this shape. */
export interface NodeError {
	error: string;
	/** For a blob piece sent at the wrong place: where the next piece must start. */
	received?: number;
}

export function isFinished(state: JobState): boolean {
	return FINISHED_STATES.includes(state);
}

/** Whether a peer allowed `tool`. */
export function toolAllowed(allow: readonly string[], tool: string): boolean {
	return allow.includes(ALL_TOOLS) || allow.includes(tool);
}

export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const JOB_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const NODE_ID = /^[a-z2-7]{26}$/;
