/**
 * A node's identity, peers, jobs and blobs kept in one folder, for the desktop
 * app, a Space and scripts. Node only.
 *
 *   <dir>/identity.json   private key (never sent anywhere)
 *   <dir>/peers.json
 *   <dir>/jobs.json
 *   <dir>/grants.json
 *   <dir>/blobs/<sha>     complete, hash checked
 *   <dir>/blobs/partial/<sha>  + <sha>.size  while arriving
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateIdentity, loadIdentity, type NodeIdentity, type SavedIdentity, saveIdentity } from "../identity";
import type { BlobStatus } from "../protocol";
import { BlobGrants, BlobHashError, BlobOffsetError, type BlobStore, JobQueue, type Peer, type StoredJob, TrustStore } from "../stores";

/** Writes through a temporary file, so a crash never leaves half a file. */
export function writeJsonAtomic(file: string, data: unknown): void {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(data));
	fs.renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

export async function loadOrCreateIdentity(dir: string): Promise<NodeIdentity> {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "identity.json");
	const saved = readJson<SavedIdentity | null>(file, null);
	if (saved) return loadIdentity(saved);
	const id = await generateIdentity({ extractable: true });
	fs.writeFileSync(file, JSON.stringify(await saveIdentity(id)), { mode: 0o600 });
	return id;
}

export function fileTrustStore(dir: string): TrustStore {
	const file = path.join(dir, "peers.json");
	return new TrustStore(readJson<Peer[]>(file, []), (peers) => writeJsonAtomic(file, peers));
}

/**
 * Jobs saved after each change. Writes are coalesced to one per tick: a 50 MB
 * transfer updates progress a few times a second and the file stays small.
 */
export function fileJobQueue(dir: string): JobQueue {
	const file = path.join(dir, "jobs.json");
	let pending: StoredJob[] | null = null;
	const flush = () => {
		if (pending) writeJsonAtomic(file, pending);
		pending = null;
	};
	process.once("exit", flush);
	return new JobQueue(readJson<StoredJob[]>(file, []), (jobs) => {
		if (!pending) queueMicrotask(flush);
		pending = jobs;
	});
}

export function fileGrants(dir: string): BlobGrants {
	const file = path.join(dir, "grants.json");
	return new BlobGrants(readJson<Record<string, string[]>>(file, {}), (all) => writeJsonAtomic(file, all));
}

export class FileBlobStore implements BlobStore {
	private partial: string;
	constructor(private dir: string) {
		this.partial = path.join(dir, "partial");
		fs.mkdirSync(this.partial, { recursive: true });
	}

	private done(sha: string) {
		return path.join(this.dir, sha);
	}
	/** Where a complete blob is on disk (for readers that stream a file themselves). */
	pathOf(sha: string): string {
		return this.done(sha);
	}
	private part(sha: string) {
		return path.join(this.partial, sha);
	}

	async stat(sha: string): Promise<BlobStatus | null> {
		try {
			const size = fs.statSync(this.done(sha)).size;
			return { size, received: size, complete: true };
		} catch {}
		try {
			const size = Number(fs.readFileSync(`${this.part(sha)}.size`, "utf8"));
			const received = fs.existsSync(this.part(sha)) ? fs.statSync(this.part(sha)).size : 0;
			return { size, received, complete: false };
		} catch {
			return null;
		}
	}

	async begin(sha: string, size: number): Promise<BlobStatus> {
		const st = await this.stat(sha);
		if (st) {
			if (st.size !== size) throw new BlobHashError("This blob was started with another size.");
			return st;
		}
		fs.writeFileSync(`${this.part(sha)}.size`, String(size));
		fs.writeFileSync(this.part(sha), new Uint8Array());
		if (size === 0) return this.write(sha, 0, new Uint8Array());
		return { size, received: 0, complete: false };
	}

	async write(sha: string, offset: number, bytes: Uint8Array): Promise<BlobStatus> {
		const st = await this.stat(sha);
		if (!st) throw new BlobOffsetError(0);
		if (st.complete) return st;
		if (offset !== st.received) throw new BlobOffsetError(st.received);
		if (st.received + bytes.length > st.size) throw new BlobHashError("More bytes than the blob's size.");
		fs.appendFileSync(this.part(sha), bytes);
		const received = st.received + bytes.length;
		if (received < st.size) return { size: st.size, received, complete: false };
		const got = await hashFile(this.part(sha));
		if (got !== sha) {
			fs.rmSync(this.part(sha), { force: true });
			fs.rmSync(`${this.part(sha)}.size`, { force: true });
			throw new BlobHashError("The bytes do not match the blob's hash; it was dropped.");
		}
		fs.renameSync(this.part(sha), this.done(sha));
		fs.rmSync(`${this.part(sha)}.size`, { force: true });
		return { size: st.size, received, complete: true };
	}

	async read(sha: string, start: number, end: number): Promise<Uint8Array> {
		const fd = fs.openSync(this.done(sha), "r");
		try {
			const size = fs.fstatSync(fd).size;
			const len = Math.max(0, Math.min(end, size) - start);
			const buf = Buffer.alloc(len);
			let at = 0;
			while (at < len) at += fs.readSync(fd, buf, at, len - at, start + at) || len;
			return new Uint8Array(buf.buffer, buf.byteOffset, len);
		} finally {
			fs.closeSync(fd);
		}
	}

	async putWhole(bytes: Uint8Array): Promise<string> {
		const sha = createHash("sha256").update(bytes).digest("hex");
		if (!fs.existsSync(this.done(sha))) {
			const tmp = `${this.done(sha)}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, bytes);
			fs.renameSync(tmp, this.done(sha));
		}
		return sha;
	}

	async remove(sha: string): Promise<void> {
		for (const f of [this.done(sha), this.part(sha), `${this.part(sha)}.size`]) fs.rmSync(f, { force: true });
	}
}

function hashFile(file: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const h = createHash("sha256");
		fs.createReadStream(file)
			.on("data", (d) => h.update(d))
			.on("end", () => resolve(h.digest("hex")))
			.on("error", reject);
	});
}

/** Everything a Node-hosted node keeps, from one folder. */
export async function fileNodeState(dir: string) {
	fs.mkdirSync(dir, { recursive: true });
	return {
		identity: await loadOrCreateIdentity(dir),
		trust: fileTrustStore(dir),
		jobs: fileJobQueue(dir),
		grants: fileGrants(dir),
		blobs: new FileBlobStore(path.join(dir, "blobs")),
	};
}
