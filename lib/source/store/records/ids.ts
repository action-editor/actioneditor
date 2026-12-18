/**
 * Record ids and times.
 *
 * An id is `${file}:${code}[:${times}][:${tag}]` (the file record is
 * `${file}:f`, a signpost `${file}:sn:${tag}`):
 *   - `file`, the canonical file id's store key: the first 20 hex of
 *     SHA-256(`canonical\0<id>`), Web Crypto as storeFileKey (look.ts)
 *     hashes `${provider}\0${fileId}`. The prefix keeps a canonical key from
 *     ever equalling an address key ("canonical" is never a provider).
 *   - `code`, the kind (and the card kind or person source), KIND_CODES.
 *   - `times`, start (and end) in ms: what tells two records of a kind apart.
 *   - `tag`, 10 hex of a hash of what still tells them apart at the same
 *     times: a card's label (two appearance cards can share a range), an
 *     idea's method and title, a link's kind and both ends, a signpost key.
 * The widest (a card) is 20 + 1 + 3 + 1 + 17 + 1 + 10 = 53 bytes for times
 * up to 27 hours; ids are checked against the store's 64 bytes.
 *
 * Starting with `${file}:` is what lib/source/store/rekey.ts relies on.
 * The tag hash is FNV-1a 64 (sync, so the builders stay sync); the file key
 * is computed once per file with Web Crypto, in a tab as on a server.
 */

import { RecordShapeError } from "./types";

/** Hashed in front of a canonical id, so its key never equals storeFileKey(provider, fileId). */
export const CANONICAL_KEY_PREFIX = "canonical\u0000";
export const FILE_KEY_HEX = 20;
export const TAG_HEX = 10;
/** The store's id limit, in bytes. */
export const ID_MAX_BYTES = 64;

/** The code after the file key, per kind; cards and people add their own kind. */
export const KIND_CODES = {
	file: "f",
	chapter: "ch",
	segment: "sg",
	frame: "fr",
	person: { voice: "pv", face: "pf", appearance: "pa" },
	card: { speech: "csp", scene: "csc", appearance: "cap", text: "ctx", gap: "cgp" },
	signpost: "sn",
	link: "lk",
	idea: "ix",
} as const;

/** Seconds to whole milliseconds: Math.round(sec × 1000), 0 for a negative or missing time. */
export function ms(sec: unknown): number {
	const n = Number(sec);
	return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
}

/** Whole milliseconds back to seconds. */
export function sec(msValue: number): number {
	return msValue / 1000;
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The store key of a canonical file id. */
export async function canonicalFileKey(canonicalId: string): Promise<string> {
	const id = String(canonicalId ?? "").trim();
	if (!id) throw new RecordShapeError("a record needs a canonical file id");
	const bytes = new TextEncoder().encode(`${CANONICAL_KEY_PREFIX}${id}`);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return toHex(digest).slice(0, FILE_KEY_HEX);
}

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/** A short hash of text: FNV-1a 64 over its UTF-8 bytes, the first `length` hex. */
export function tagOf(text: string, length = TAG_HEX): string {
	let hash = FNV_OFFSET;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * FNV_PRIME) & MASK_64;
	}
	return hash.toString(16).padStart(16, "0").slice(0, length);
}

export function idBytes(id: string): number {
	return new TextEncoder().encode(id).length;
}

/** `${file}:${code}[:${t0}[-${t1}]][:${tag}]`, refused past 64 bytes. */
export function recordId(file: string, code: string, times: readonly number[], tag?: string): string {
	const parts = [file, code];
	if (times.length) parts.push(times.join("-"));
	if (tag) parts.push(tag);
	const id = parts.join(":");
	if (idBytes(id) > ID_MAX_BYTES) throw new RecordShapeError(`record id ${id} is over ${ID_MAX_BYTES} bytes`);
	return id;
}

/** The file record's id. */
export function fileRecordId(file: string): string {
	return `${file}:${KIND_CODES.file}`;
}

/**
 * The person key a voice has in records: `voice:<file key>:<n>`. Today's
 * cards key a voice by its address (`voice:<provider>:<fileId>:<n>`,
 * lib/cards/types.ts voiceSignpost); a record never names an address.
 */
export function voiceKey(file: string, voice: number): string {
	return `voice:${file}:${voice}`;
}

/**
 * A voice key as this file's record key; other keys unchanged. A card is
 * only ever filed under its own file's voices (lib/cards/chunk.ts), so any
 * `voice:<address>:<n>` on it is voice n of this file.
 */
export function recordVoiceKey(file: string, key: string): string {
	const match = /^voice:(.+):(\d+)$/.exec(key);
	return match ? voiceKey(file, Number(match[2])) : key;
}

/**
 * recordVoiceKey the other way: a voice key named by the address it is read
 * through, as the rows key it (`voice:<provider>:<file id>:<n>`,
 * lib/cards/types.ts voiceSignpost), from the record's `voice:<file key>:<n>`.
 * Any other key is given back as it is.
 */
export function voiceKeyAt(key: string, address: { provider: string; fileId: string }): string {
	const voice = /^voice:.+:(\d+)$/.exec(key);
	return voice ? `voice:${address.provider}:${address.fileId}:${voice[1]}` : key;
}

/** Give repeated ids a `~2`, `~3` suffix in order, for kinds whose rows can repeat a time exactly (segments). */
export function suffixRepeats<T extends { id: string }>(records: T[]): T[] {
	const seen = new Map<string, number>();
	return records.map((r) => {
		const n = (seen.get(r.id) ?? 0) + 1;
		seen.set(r.id, n);
		if (n === 1) return r;
		const id = `${r.id}~${n}`;
		if (idBytes(id) > ID_MAX_BYTES) throw new RecordShapeError(`record id ${id} is over ${ID_MAX_BYTES} bytes`);
		return { ...r, id };
	});
}

/** Throw on an id named twice: one store write may not name an id twice, and a repeat here would lose a record. */
export function assertUniqueIds(records: ReadonlyArray<{ id: string }>): void {
	const seen = new Set<string>();
	for (const r of records) {
		if (seen.has(r.id)) throw new RecordShapeError(`record id ${r.id} is built twice`);
		seen.add(r.id);
	}
}
