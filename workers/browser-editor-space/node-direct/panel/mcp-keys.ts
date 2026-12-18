/**
 * Keys for the Space's own MCP endpoint (mcp.ts), made by the owner on the page.
 *
 * A key is `aemcp_<id>_<sig>`: a random id and an HMAC of it with a secret
 * Hugging Face gives the Space (SPACE_SIGNING_SECRET, else OAUTH_CLIENT_SECRET),
 * so each copy of the Space makes its own keys and nothing secret is stored.
 * A key works only while its id is on the list of keys (label, when made, when
 * last used). The list is kept in the Space's folder and in the owner's bucket
 * (.action-editor/mcp-keys.json), so a revoked key stays revoked after a
 * restart. Until the list is read back (after a restart, from the bucket) every
 * key is refused, with a reason: refusing is the safe side.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface McpKeyInfo {
	id: string;
	label: string;
	createdAt: number;
	lastUsedAt?: number;
}

interface KeyFile {
	keys: McpKeyInfo[];
}

export interface KeyStore {
	loadJson<T>(name: string): Promise<T | null>;
	saveJson(name: string, data: unknown): Promise<void>;
}

const FILE = "mcp-keys.json";
const MAX_KEYS = 20;
const KEY = /^aemcp_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;

export type KeyCheck = { ok: true; id: string } | { ok: false; reason: string };

export class McpKeys {
	private readonly secret: Buffer;
	private keys: McpKeyInfo[] = [];
	/** The list is known (made here since the start, or read back). */
	private loaded = false;
	private readonly file: string;
	private store: KeyStore | null = null;
	private usedTimer: NodeJS.Timeout | null = null;

	constructor(
		dir: string,
		env: Record<string, string | undefined>,
		private readonly log: (line: string) => void,
	) {
		const s = env.SPACE_SIGNING_SECRET || env.OAUTH_CLIENT_SECRET || "";
		this.secret = s ? createHash("sha256").update(`ae-mcp:${s}`).digest() : randomBytes(32);
		this.file = path.join(dir, FILE);
		try {
			this.keys = (JSON.parse(fs.readFileSync(this.file, "utf8")) as KeyFile).keys ?? [];
			this.loaded = true;
		} catch {}
	}

	/** Where the list lives beyond this disk: the owner's bucket, once it is ready. Reads it back when needed. */
	async keepIn(store: KeyStore | null): Promise<void> {
		this.store = store;
		if (!store) return;
		try {
			const saved = await store.loadJson<KeyFile>(FILE);
			if (saved && Array.isArray(saved.keys)) {
				// The bucket's list wins over a fresh disk; keys made here before it was read are kept too.
				const ids = new Set(saved.keys.map((k) => k.id));
				this.keys = [...saved.keys, ...(this.loaded ? this.keys.filter((k) => !ids.has(k.id)) : [])];
			}
			this.loaded = true;
			this.writeLocal();
			if (saved === null && this.keys.length) await store.saveJson(FILE, { keys: this.keys });
		} catch (e) {
			this.log(`mcp: could not read the key list from the bucket: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/** The owner is on the page and no bucket keeps a list: what is on this disk is the list (an empty one after a restart). */
	settleWithoutStore(): void {
		if (!this.store && !this.loaded) {
			this.loaded = true;
			this.log("mcp: no bucket keeps the key list; keys made before the restart no longer work");
		}
	}

	list(): McpKeyInfo[] {
		return this.keys.map((k) => ({ ...k }));
	}

	/** Whether keys can be checked (false after a restart until the list is back). */
	known(): boolean {
		return this.loaded;
	}

	/** Has a place that outlives a restart. */
	kept(): boolean {
		return this.store !== null;
	}

	private sign(id: string): string {
		return createHmac("sha256", this.secret).update(`mcp-key:${id}`).digest("base64url");
	}

	/** A new key; the whole key is shown once and never kept. */
	async create(label: string): Promise<{ key: string; info: McpKeyInfo }> {
		if (this.keys.length >= MAX_KEYS) throw new Error(`At most ${MAX_KEYS} keys: revoke one first.`);
		const id = randomBytes(8).toString("hex");
		const info: McpKeyInfo = { id, label: label.trim().slice(0, 80) || "AI assistant", createdAt: Date.now() };
		this.keys.unshift(info);
		this.loaded = true;
		await this.persist();
		return { key: `aemcp_${id}_${this.sign(id)}`, info };
	}

	async revoke(id: string): Promise<boolean> {
		const before = this.keys.length;
		this.keys = this.keys.filter((k) => k.id !== id);
		if (this.keys.length === before) return false;
		await this.persist();
		return true;
	}

	check(key: string | undefined | null): KeyCheck {
		const m = KEY.exec(String(key ?? "").trim());
		if (!m) return { ok: false, reason: "That is not an MCP key for this Space." };
		const want = Buffer.from(this.sign(m[1]));
		const got = Buffer.from(m[2]);
		if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "That is not an MCP key for this Space." };
		if (!this.loaded) {
			return { ok: false, reason: "The Space restarted and has not read its key list back yet: its owner opens the Space's page once (signed in), then this key works again." };
		}
		const info = this.keys.find((k) => k.id === m[1]);
		if (!info) return { ok: false, reason: "This key was revoked." };
		info.lastUsedAt = Date.now();
		this.persistSoon();
		return { ok: true, id: info.id };
	}

	private writeLocal(): void {
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			fs.writeFileSync(this.file, JSON.stringify({ keys: this.keys }));
		} catch {}
	}

	private async persist(): Promise<void> {
		this.writeLocal();
		if (this.store) await this.store.saveJson(FILE, { keys: this.keys });
	}

	/** "Last used" is written a minute later at most, not on every call. */
	private persistSoon(): void {
		if (this.usedTimer) return;
		this.usedTimer = setTimeout(() => {
			this.usedTimer = null;
			this.persist().catch((e) => this.log(`mcp: could not save the key list: ${e instanceof Error ? e.message : String(e)}`));
		}, 60_000);
		this.usedTimer.unref();
	}
}
