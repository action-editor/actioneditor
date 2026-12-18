/**
 * What a node keeps: the peers it trusts, its job queue and its blobs. The
 * in-memory versions here work in every runtime; lib/node-link/node/ keeps the
 * same things in files for the desktop app and a Space.
 */

import { sha256Hex } from "./bytes";
import {
	type BlobStatus,
	isFinished,
	type JobQuestion,
	type JobResult,
	type JobState,
	type JobSubmit,
	type JobView,
	KEEP_FINISHED_MS,
	LEASE_MS,
	MAX_ATTEMPTS,
	type NodeKind,
} from "./protocol";

// ---------------------------------------------------------------- peers

export interface Peer {
	nodeId: string;
	pubkey: string;
	name: string;
	kind: NodeKind;
	/** Tools this peer may run on us. */
	allow: string[];
	/** Where this peer can be reached, best first. Empty for a peer that only calls us. */
	urls: string[];
	addedAt: number;
}

export class TrustStore {
	protected peers = new Map<string, Peer>();
	constructor(initial: Peer[] = [], private onChange?: (peers: Peer[]) => void) {
		for (const p of initial) this.peers.set(p.nodeId, p);
	}
	get(nodeId: string): Peer | undefined {
		return this.peers.get(nodeId);
	}
	list(): Peer[] {
		return [...this.peers.values()];
	}
	put(peer: Peer): void {
		this.peers.set(peer.nodeId, peer);
		this.onChange?.(this.list());
	}
	remove(nodeId: string): boolean {
		const had = this.peers.delete(nodeId);
		if (had) this.onChange?.(this.list());
		return had;
	}
}

// ---------------------------------------------------------------- jobs

export interface StoredJob {
	jobId: string;
	/** The node that sent it. */
	from: string;
	tool: string;
	args: Record<string, unknown>;
	inputs: JobSubmit["inputs"];
	/** SHA-256 of the submitted job, so a resend with other content is refused. */
	digest: string;
	state: JobState;
	version: number;
	progress?: number;
	message?: string;
	ask?: JobQuestion;
	answer?: { askId: number; yes: boolean };
	result?: JobResult;
	attempts: number;
	leaseUntil?: number;
	cancelRequested?: boolean;
	createdAt: number;
	updatedAt: number;
}

export class JobConflict extends Error {}

type Waiter = { jobId: string; after: number; resolve: () => void };

/**
 * A FIFO queue with leases. `save` is called after every change with every job;
 * the file version writes them to disk, so a node that restarts picks up where
 * it was (a running job goes back to queued when its lease runs out).
 */
export class JobQueue {
	private jobs = new Map<string, StoredJob>();
	private waiters = new Set<Waiter>();
	private claimWaiters = new Set<() => void>();

	constructor(initial: StoredJob[] = [], private save?: (jobs: StoredJob[]) => void) {
		for (const j of initial) this.jobs.set(j.jobId, j);
	}

	static async digestOf(sub: JobSubmit): Promise<string> {
		return sha256Hex(new TextEncoder().encode(JSON.stringify([sub.tool, sub.args, sub.inputs ?? []])));
	}

	get(jobId: string): StoredJob | undefined {
		return this.jobs.get(jobId);
	}

	list(): StoredJob[] {
		return [...this.jobs.values()];
	}

	/** Adds a job, or returns the one already there under the same id from the same sender. */
	async submit(from: string, sub: JobSubmit, now = Date.now()): Promise<{ job: StoredJob; created: boolean }> {
		const digest = await JobQueue.digestOf(sub);
		const existing = this.jobs.get(sub.jobId);
		if (existing) {
			if (existing.from !== from || existing.digest !== digest) throw new JobConflict("A different job already has this id.");
			return { job: existing, created: false };
		}
		const job: StoredJob = {
			jobId: sub.jobId,
			from,
			tool: sub.tool,
			args: sub.args,
			inputs: sub.inputs ?? [],
			digest,
			state: "queued",
			version: 1,
			attempts: 0,
			createdAt: now,
			updatedAt: now,
		};
		this.jobs.set(job.jobId, job);
		this.changed(job, now, false);
		for (const w of this.claimWaiters) w();
		return { job, created: true };
	}

	/** Takes the oldest queued job this runner can do, and leases it. */
	claim(canRun: (tool: string) => boolean, now = Date.now()): StoredJob | null {
		let pick: StoredJob | null = null;
		for (const j of this.jobs.values()) {
			if (j.state !== "queued" || !canRun(j.tool)) continue;
			if (!pick || j.createdAt < pick.createdAt || (j.createdAt === pick.createdAt && j.jobId < pick.jobId)) pick = j;
		}
		if (!pick) return null;
		pick.state = "running";
		pick.attempts += 1;
		pick.leaseUntil = now + LEASE_MS;
		this.changed(pick, now);
		return pick;
	}

	/** Resolves when a job is submitted (or after `ms`), for a runner that found nothing to do. */
	waitForWork(ms: number, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(t);
				this.claimWaiters.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const t = setTimeout(done, ms);
			this.claimWaiters.add(done);
			signal?.addEventListener("abort", done);
		});
	}

	heartbeat(jobId: string, now = Date.now()): void {
		const j = this.jobs.get(jobId);
		if (j?.state === "running") j.leaseUntil = now + LEASE_MS;
	}

	update(jobId: string, patch: Partial<Pick<StoredJob, "progress" | "message" | "ask">>, now = Date.now()): void {
		const j = this.jobs.get(jobId);
		if (!j || isFinished(j.state)) return;
		Object.assign(j, patch);
		this.changed(j, now);
	}

	/** Takes arguments out of a stored job (a sign-in used once), keeping its digest. */
	forgetArgs(jobId: string, keys: readonly string[], now = Date.now()): void {
		const j = this.jobs.get(jobId);
		if (!j || !keys.some((k) => k in j.args)) return;
		const args = { ...j.args };
		for (const k of keys) delete args[k];
		j.args = args;
		this.changed(j, now, false);
	}

	answer(jobId: string, askId: number, yes: boolean, now = Date.now()): boolean {
		const j = this.jobs.get(jobId);
		if (!j || j.ask?.askId !== askId || isFinished(j.state)) return false;
		j.answer = { askId, yes };
		j.ask = undefined;
		this.changed(j, now);
		return true;
	}

	finish(jobId: string, result: JobResult, now = Date.now()): void {
		const j = this.jobs.get(jobId);
		if (!j || isFinished(j.state)) return;
		j.state = j.cancelRequested ? "cancelled" : result.ok ? "done" : "failed";
		j.result = j.cancelRequested ? { ok: false, error: "Cancelled." } : result;
		j.leaseUntil = undefined;
		j.ask = undefined;
		this.changed(j, now);
	}

	/** A queued job is cancelled at once; a running one is asked to stop. */
	cancel(jobId: string, now = Date.now()): StoredJob | undefined {
		const j = this.jobs.get(jobId);
		if (!j || isFinished(j.state)) return j;
		j.cancelRequested = true;
		if (j.state === "queued") {
			j.state = "cancelled";
			j.result = { ok: false, error: "Cancelled." };
		}
		this.changed(j, now);
		return j;
	}

	/** Gives back jobs whose runner went quiet, and forgets old finished ones. */
	sweep(now = Date.now()): void {
		for (const j of this.jobs.values()) {
			if (j.state === "running" && (j.leaseUntil ?? 0) < now) {
				j.leaseUntil = undefined;
				if (j.attempts >= MAX_ATTEMPTS) {
					j.state = "failed";
					j.result = { ok: false, error: `Stopped ${j.attempts} times without finishing.` };
				} else {
					j.state = "queued";
					j.message = "Started again after the machine running it stopped answering.";
				}
				this.changed(j, now);
				for (const w of this.claimWaiters) w();
			} else if (isFinished(j.state) && now - j.updatedAt > KEEP_FINISHED_MS) {
				this.jobs.delete(j.jobId);
				this.save?.(this.list());
			}
		}
	}

	view(j: StoredJob): JobView {
		let position: number | undefined;
		if (j.state === "queued") {
			position = 0;
			for (const o of this.jobs.values()) if (o.state === "queued" && o.createdAt < j.createdAt) position++;
		}
		return {
			jobId: j.jobId,
			tool: j.tool,
			state: j.state,
			version: j.version,
			position,
			progress: j.progress,
			message: j.message,
			ask: j.ask,
			result: j.result,
			attempts: j.attempts,
			createdAt: j.createdAt,
			updatedAt: j.updatedAt,
		};
	}

	/** Resolves when the job's version passes `after`, or after `ms`. */
	waitForChange(jobId: string, after: number, ms: number, signal?: AbortSignal): Promise<void> {
		const j = this.jobs.get(jobId);
		if (!j || j.version > after || ms <= 0) return Promise.resolve();
		return new Promise((resolve) => {
			const w: Waiter = {
				jobId,
				after,
				resolve: () => {
					clearTimeout(t);
					this.waiters.delete(w);
					signal?.removeEventListener("abort", w.resolve);
					resolve();
				},
			};
			const t = setTimeout(w.resolve, ms);
			this.waiters.add(w);
			signal?.addEventListener("abort", w.resolve);
		});
	}

	private changed(j: StoredJob, now: number, bump = true): void {
		if (bump) j.version += 1;
		j.updatedAt = now;
		this.save?.(this.list());
		for (const w of this.waiters) if (w.jobId === j.jobId && j.version > w.after) w.resolve();
	}
}

// ---------------------------------------------------------------- blobs

export class BlobOffsetError extends Error {
	constructor(public received: number) {
		super(`The next piece must start at byte ${received}.`);
	}
}

export class BlobHashError extends Error {}

/**
 * Content-addressed storage that fills in order, so an upload cut anywhere
 * resumes from `received`. A blob is readable only once its hash checked out.
 */
export interface BlobStore {
	stat(sha: string): Promise<BlobStatus | null>;
	/** Starts a blob of `size` bytes (no-op when it is already started or done). */
	begin(sha: string, size: number): Promise<BlobStatus>;
	/** Appends at `offset`, which must equal `received`. Checks the hash when the last byte arrives. */
	write(sha: string, offset: number, bytes: Uint8Array): Promise<BlobStatus>;
	/** Bytes [start, end) of a complete blob. */
	read(sha: string, start: number, end: number): Promise<Uint8Array>;
	/** Stores a whole blob made here (a job's output). */
	putWhole(bytes: Uint8Array): Promise<string>;
	remove(sha: string): Promise<void>;
}

export class MemoryBlobStore implements BlobStore {
	private blobs = new Map<string, { size: number; parts: Uint8Array[]; received: number; complete: boolean; whole?: Uint8Array }>();

	async stat(sha: string): Promise<BlobStatus | null> {
		const b = this.blobs.get(sha);
		return b ? { size: b.size, received: b.received, complete: b.complete } : null;
	}

	async begin(sha: string, size: number): Promise<BlobStatus> {
		let b = this.blobs.get(sha);
		if (b && b.size !== size) throw new BlobHashError("This blob was started with another size.");
		if (!b) {
			b = { size, parts: [], received: 0, complete: false };
			this.blobs.set(sha, b);
			if (size === 0) await this.write(sha, 0, new Uint8Array());
		}
		return { size: b.size, received: b.received, complete: b.complete };
	}

	async write(sha: string, offset: number, bytes: Uint8Array): Promise<BlobStatus> {
		const b = this.blobs.get(sha);
		if (!b) throw new BlobOffsetError(0);
		if (b.complete) return { size: b.size, received: b.received, complete: true };
		if (offset !== b.received) throw new BlobOffsetError(b.received);
		if (b.received + bytes.length > b.size) throw new BlobHashError("More bytes than the blob's size.");
		b.parts.push(bytes.slice());
		b.received += bytes.length;
		if (b.received === b.size) {
			const whole = new Uint8Array(b.size);
			let at = 0;
			for (const p of b.parts) {
				whole.set(p, at);
				at += p.length;
			}
			if ((await sha256Hex(whole)) !== sha) {
				this.blobs.delete(sha);
				throw new BlobHashError("The bytes do not match the blob's hash; it was dropped.");
			}
			b.whole = whole;
			b.parts = [];
			b.complete = true;
		}
		return { size: b.size, received: b.received, complete: b.complete };
	}

	async read(sha: string, start: number, end: number): Promise<Uint8Array> {
		const b = this.blobs.get(sha);
		if (!b?.whole) throw new Error("No such blob.");
		return b.whole.subarray(start, Math.min(end, b.size));
	}

	async putWhole(bytes: Uint8Array): Promise<string> {
		const sha = await sha256Hex(bytes);
		if (!this.blobs.get(sha)?.complete) this.blobs.set(sha, { size: bytes.length, parts: [], received: bytes.length, complete: true, whole: bytes.slice() });
		return sha;
	}

	async remove(sha: string): Promise<void> {
		this.blobs.delete(sha);
	}
}

/**
 * Which peer may read which blob: one it uploaded, one in a job it sent or got
 * back, or one we offered it as an input to a job we sent it.
 */
export class BlobGrants {
	private grants = new Map<string, Set<string>>();
	constructor(initial: Record<string, string[]> = {}, private save?: (all: Record<string, string[]>) => void) {
		for (const [sha, ids] of Object.entries(initial)) this.grants.set(sha, new Set(ids));
	}
	grant(sha: string, nodeId: string): void {
		let s = this.grants.get(sha);
		if (!s) {
			s = new Set();
			this.grants.set(sha, s);
		}
		if (s.has(nodeId)) return;
		s.add(nodeId);
		this.save?.(Object.fromEntries([...this.grants].map(([k, v]) => [k, [...v]])));
	}
	allows(sha: string, nodeId: string): boolean {
		return this.grants.get(sha)?.has(nodeId) ?? false;
	}
}
