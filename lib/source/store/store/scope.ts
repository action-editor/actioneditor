/**
 * The scope a read runs in: which files, and through which addresses an
 * answer may name them. A scope is made by `sealScope` only, so a read can
 * tell a gate's scope from a list someone typed: on a server the gate
 * (lib/source/store/gate.ts) makes it from what the person can reach; in a
 * tab `localScope` makes it from the tab's own files. Pure.
 */

import { canonicalFileKey, FILE_KEY_HEX } from "../records/ids";
import { type ReadNotes, type ScopeAddress, type ScopeFile, type ScopeGap, type ScopeRange, type StoreScope, StoreScopeError } from "./types";

const FILE_KEY_RE = new RegExp(`^[0-9a-f]{${FILE_KEY_HEX}}$`);

/** Scopes made here. A read refuses anything else (`assertScope`). */
const SEALED = new WeakSet<object>();

export interface ScopeInput {
	files: Iterable<ScopeFile>;
	gaps?: readonly ScopeGap[];
	notSearched?: readonly string[];
	dropped?: number;
	truncated?: boolean;
	unnamed?: number;
}

/** True for a file key (canonicalFileKey's 20 hex). */
export function isFileKey(value: unknown): value is string {
	return typeof value === "string" && FILE_KEY_RE.test(value);
}

/** A file key as given, or the key of a canonical id. */
export async function fileKeyOf(file: string): Promise<string> {
	const value = String(file ?? "").trim();
	return isFileKey(value) ? value : canonicalFileKey(value);
}

/** Stretches in order, overlaps joined, empty ones left out. */
function cleanRanges(ranges: readonly ScopeRange[]): ScopeRange[] {
	const sorted = ranges
		.map((r) => ({ from: Math.max(0, Math.round(r.from)), to: r.to === null ? null : Math.round(r.to) }))
		.filter((r) => r.to === null || r.to > r.from)
		.sort((a, b) => a.from - b.from);
	const out: ScopeRange[] = [];
	for (const r of sorted) {
		const last = out[out.length - 1];
		if (last && (last.to === null || r.from <= last.to)) {
			last.to = last.to === null || r.to === null ? null : Math.max(last.to, r.to);
		} else out.push({ ...r });
	}
	return out;
}

/** Make a scope. Only the gate and `localScope` should call this; a test or a trial script may. */
export function sealScope(input: ScopeInput): StoreScope {
	const files = new Map<string, ScopeFile>();
	for (const f of input.files) {
		if (!isFileKey(f.key)) throw new StoreScopeError(`a scope file needs a file key, not ${JSON.stringify(f.key)}`);
		if (!f.addresses.length) throw new StoreScopeError("a scope file needs an address it was reached by");
		const addresses: ScopeAddress[] = f.addresses
			.map((a) => ({ ...a, offsetMs: Math.max(0, Math.round(Number(a.offsetMs) || 0)) }))
			.sort((a, b) => a.offsetMs - b.offsetMs);
		const ranges = f.ranges ? cleanRanges(f.ranges) : undefined;
		if (ranges && !ranges.length) continue;
		const held = files.get(f.key);
		if (held) {
			// The same file twice: its addresses together, and every stretch either could read.
			held.addresses.push(...addresses.filter((a) => !held.addresses.some((b) => b.provider === a.provider && b.fileId === a.fileId)));
			held.addresses.sort((a, b) => a.offsetMs - b.offsetMs);
			if (held.ranges && ranges) held.ranges = cleanRanges([...held.ranges, ...ranges]);
			else delete held.ranges;
			continue;
		}
		files.set(f.key, { key: f.key, canonical: String(f.canonical), addresses, ...(ranges ? { ranges } : {}) });
	}
	for (const file of files.values()) Object.freeze(file.addresses);
	const scope: StoreScope = Object.freeze({
		files,
		gaps: Object.freeze([...(input.gaps ?? [])]),
		notSearched: Object.freeze([...new Set(input.notSearched ?? [])]),
		dropped: Math.max(0, Math.floor(input.dropped ?? 0)),
		truncated: input.truncated === true,
		unnamed: Math.max(0, Math.floor(input.unnamed ?? 0)),
	});
	SEALED.add(scope);
	return scope;
}

export function isSealedScope(value: unknown): value is StoreScope {
	return typeof value === "object" && value !== null && SEALED.has(value);
}

/** Refuse anything but a sealed scope: a list of files from a client is never read. */
export function assertScope(value: unknown): asserts value is StoreScope {
	if (!isSealedScope(value)) throw new StoreScopeError("a read takes a scope made by the gate, not a list of files");
}

/**
 * A tab's scope: its own files, each its own canonical file at offset 0,
 * named by `provider` (Local by default) and its id.
 */
export async function localScope(files: ReadonlyArray<{ id: string; name?: string; provider?: string }>): Promise<StoreScope> {
	const out: ScopeFile[] = [];
	for (const f of files) {
		const canonical = String(f.id ?? "").trim();
		if (!canonical) continue;
		out.push({
			key: await canonicalFileKey(canonical),
			canonical,
			addresses: [{ provider: f.provider ?? "Local", fileId: canonical, offsetMs: 0, ...(f.name ? { name: f.name } : {}) }],
		});
	}
	return sealScope({ files: out });
}

/** The scope's files, narrowed to `only` when given; a key outside the scope is dropped and counted. */
export function filesIn(scope: StoreScope, only?: readonly string[]): { files: ScopeFile[]; dropped: number } {
	if (!only) return { files: [...scope.files.values()], dropped: 0 };
	const files: ScopeFile[] = [];
	let dropped = 0;
	for (const key of new Set(only)) {
		const file = scope.files.get(key);
		if (file) files.push(file);
		else dropped += 1;
	}
	return { files, dropped };
}

/** Whether a record of `file` at [t0, t1] lies where the person may read it: wholly inside one stretch. */
export function readable(file: ScopeFile, t0: number, t1: number): boolean {
	if (!file.ranges) return true;
	return file.ranges.some((r) => t0 >= r.from && (r.to === null || t1 <= r.to));
}

/**
 * The address an answer names a record of `file` starting at `t0` by: the
 * reachable address that starts latest at or before it (its part), the first
 * in reach order among equals. Null when none does.
 */
export function addressAt(file: ScopeFile, t0: number): ScopeAddress | null {
	let best: ScopeAddress | null = null;
	for (const a of file.addresses) {
		if (a.offsetMs > t0) break;
		if (!best || a.offsetMs > best.offsetMs) best = a;
	}
	return best;
}

/** What every answer read in this scope carries: its gaps, what was not searched, what was dropped. */
export function scopeNotes(scope: StoreScope, extra: { dropped?: number } = {}): ReadNotes {
	const notSearched = [...scope.notSearched];
	const gaps = [...scope.gaps];
	const dropped = scope.dropped + (extra.dropped ?? 0);
	return {
		complete: notSearched.length === 0 && gaps.length === 0 && !scope.truncated,
		...(notSearched.length ? { notSearched } : {}),
		...(gaps.length ? { gaps } : {}),
		...(dropped ? { dropped } : {}),
		...(scope.unnamed ? { unnamed: scope.unnamed } : {}),
		...(scope.truncated ? { truncated: true } : {}),
	};
}

/** The notes with a pass that did not run: never complete, the pass named, the reason kept. */
export function skipped<T extends ReadNotes>(notes: T, pass: string, why: string): T {
	const notSearched = [...(notes.notSearched ?? [])];
	if (!notSearched.includes(pass)) notSearched.push(pass);
	return { ...notes, complete: false, notSearched, why: notes.why ? `${notes.why}; ${why}` : why };
}

/** Two reads' notes as one: complete only when both were. */
export function joinNotes(a: ReadNotes, b: ReadNotes): ReadNotes {
	const notSearched = [...new Set([...(a.notSearched ?? []), ...(b.notSearched ?? [])])];
	const gaps = [...(a.gaps ?? [])];
	for (const g of b.gaps ?? []) if (!gaps.some((x) => x.source === g.source && x.how === g.how && x.reason === g.reason)) gaps.push(g);
	const why = [a.why, b.why].filter(Boolean).join("; ");
	const dropped = Math.max(a.dropped ?? 0, b.dropped ?? 0);
	const unnamed = Math.max(a.unnamed ?? 0, b.unnamed ?? 0);
	return {
		complete: a.complete && b.complete,
		...(notSearched.length ? { notSearched } : {}),
		...(why ? { why } : {}),
		...(gaps.length ? { gaps } : {}),
		...(dropped ? { dropped } : {}),
		...(unnamed ? { unnamed } : {}),
		...(a.truncated || b.truncated ? { truncated: true } : {}),
		...(a.more || b.more ? { more: true } : {}),
	};
}
