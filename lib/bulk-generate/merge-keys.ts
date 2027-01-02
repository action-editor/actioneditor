/**
 * merge-keys.ts — one spelling rule for merge-field names.
 *
 * A merge field's name is the CSV column, the `{{ TOKEN }}` in the template, and
 * the label in the inspector all at once. There is no mapping table, so all
 * three have to normalize identically or a template silently stops matching its
 * own spreadsheet. Historically the editor stripped non-alphanumerics while
 * generate only compared case, which meant a column named `First Name` looked
 * bound in the UI and rendered as a blank at generate time.
 *
 * Kept dependency-free so the browser editor, the server generate path, and the
 * MCP tools can all import it.
 */

/** Canonical merge-key spelling: trim, upper-case, spaces to `_`, drop the rest. */
export function normalizeMergeKey(raw: unknown): string {
	if (typeof raw !== "string") return "";
	return raw
		.trim()
		.toUpperCase()
		.replace(/\s+/g, "_")
		.replace(/[^A-Z0-9_]/g, "");
}

/** A whole value that is nothing but a single `{{ TOKEN }}`. */
const WHOLE_TOKEN_RE = /^\s*\{\{\s*([A-Za-z0-9_]+)\s*\}\}\s*$/;

/** Any `{{ TOKEN }}` inside a larger string (e.g. `Hi {{ FIRST_NAME }}`). */
const ANY_TOKEN_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** The merge token wrapper we write. Keep in one place so spacing stays stable. */
export function mergeToken(key: string): string {
	return `{{ ${normalizeMergeKey(key)} }}`;
}

/**
 * The key this value is entirely bound to, or null when it is static (or only
 * mentions a token inside other text).
 */
export function wholeMergeKey(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const m = WHOLE_TOKEN_RE.exec(value);
	return m ? normalizeMergeKey(m[1]) : null;
}

/** Every key mentioned anywhere in a string, normalized and deduped. */
export function mergeKeysInString(value: unknown): string[] {
	if (typeof value !== "string" || !value.includes("{{")) return [];
	const out = new Set<string>();
	for (const m of value.matchAll(ANY_TOKEN_RE)) {
		const key = normalizeMergeKey(m[1]);
		if (key) out.add(key);
	}
	return [...out];
}

/** True when the value contains at least one merge token. */
export function hasMergeToken(value: unknown): boolean {
	return mergeKeysInString(value).length > 0;
}

/**
 * The tokens of `template` put back into `shown`, the same text as the editor
 * shows it with each token filled in from `defaults` (upper-cased key → value).
 *
 * A title like `Hi {{ NAME }}, welcome` opens as `Hi Ada, welcome`: the editor
 * draws values, not tokens. Saving wrote the drawn text, so the template lost
 * its merge field. Here a token comes back wherever the text around it is
 * still the template's and the value in its place is still the default; a part
 * the person retyped keeps what they typed. When the text around the tokens was
 * changed, each token whose default still appears exactly once is put back
 * there. A token with no default was shown as itself and is found as itself.
 */
export function restoreMergeTokens(
	template: unknown,
	shown: string,
	defaults: ReadonlyMap<string, string>,
): string {
	if (typeof template !== "string" || !hasMergeToken(template)) return shown;
	const shownFor = (token: string): string => {
		const key = normalizeMergeKey(token.replace(/[{}\s]/g, ""));
		const value = defaults.get(key);
		return value !== undefined && mergeValueIsReal(key, value) ? value : token;
	};
	const parts = template.split(/(\{\{\s*[A-Za-z0-9_]+\s*\}\})/);
	const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`^${parts.map((p, i) => (i % 2 ? "([\\s\\S]*?)" : literal(p))).join("")}$`);
	const m = pattern.exec(shown);
	if (m) {
		return parts
			.map((p, i) => {
				if (i % 2 === 0) return p;
				const value = m[(i + 1) / 2];
				return value === shownFor(p) ? p : value;
			})
			.join("");
	}
	let out = shown;
	for (let i = 1; i < parts.length; i += 2) {
		const value = shownFor(parts[i]);
		if (value === parts[i] || value.length < 2) continue;
		const at = out.indexOf(value);
		if (at === -1 || out.indexOf(value, at + 1) !== -1) continue;
		out = out.slice(0, at) + parts[i] + out.slice(at + value.length);
	}
	return out;
}

/**
 * True when a merge entry's value resolves its key to something: not empty,
 * and not the key's own token, which a bound clip with no default carries as
 * its content and which would resolve to itself.
 */
export function mergeValueIsReal(key: string, value: unknown): boolean {
	const text = typeof value === "string" ? value : value == null ? "" : String(value);
	if (text.trim() === "") return false;
	return wholeMergeKey(text) !== normalizeMergeKey(key);
}

/**
 * Keys that are plumbing rather than merge fields, and so must survive a save
 * even when nothing in the edit references them as a token: the CFS generator's
 * `__CFS_*` metadata, the caption pipeline's `CAPTION_SRT_*` sidecars, the
 * reserved footage keys generate injects itself, and the editor's saved undo
 * steps (EDIT_HISTORY_MERGE_KEY), which the save's token scan dropped from
 * every template from 2026-08-24 until this was added.
 */
export function isMetadataMergeKey(key: unknown): boolean {
	const k = typeof key === "string" ? key.trim().toUpperCase() : "";
	if (!k) return false;
	return (
		k.startsWith("__") ||
		k.startsWith("CAPTION_SRT") ||
		k === "CLIP_SRC" ||
		k === "CLIP_START" ||
		k === "CLIP_END" ||
		k === "PRESENTER_OVERLAY" ||
		k === "EDIT_HISTORY"
	);
}

/* ------------------------------------------------------------------ */
/*  Fallbacks                                                          */
/* ------------------------------------------------------------------ */

interface MergeEntry {
	find: string;
	replace: string;
	[key: string]: unknown;
}

interface EditWithMerge {
	merge?: MergeEntry[];
	[key: string]: unknown;
}

/** The field an entry is for. The composer (lib/template/components) writes its name with the braces. */
function entryKey(entry: { find?: unknown } | null | undefined): string {
	return wholeMergeKey(entry?.find) ?? normalizeMergeKey(entry?.find);
}

/**
 * The authored fallback for a key: what the clip showed before it was bound, and
 * what generate renders when a row has no value.
 */
export function mergeFallback(
	edit: EditWithMerge | null | undefined,
	key: string,
): string {
	const want = normalizeMergeKey(key);
	if (!want) return "";
	for (const m of edit?.merge ?? []) {
		if (entryKey(m) === want) return String(m.replace ?? "");
	}
	return "";
}

/**
 * Upsert a merge entry, preserving the existing fallback unless a new non-empty
 * one is supplied.
 *
 * Writing `replace: ""` is what used to blank a clip on every generate: the
 * entry existed, so substitution ran, and it substituted nothing. An entry's
 * `replace` is the fallback, so it is only ever overwritten with real content.
 */
export function upsertMergeEntry(
	edit: EditWithMerge,
	key: string,
	fallback?: string,
	type?: string,
): MergeEntry[] {
	const want = normalizeMergeKey(key);
	if (!want) return edit.merge ?? [];
	const list = Array.isArray(edit.merge) ? [...edit.merge] : [];
	const idx = list.findIndex((m) => entryKey(m) === want);
	const nextFallback = fallback ?? "";
	if (idx >= 0) {
		const existing = list[idx];
		list[idx] = {
			...existing,
			find: want,
			replace: nextFallback !== "" ? nextFallback : String(existing.replace ?? ""),
			...(type ? { type } : {}),
		};
	} else {
		list.push({ find: want, replace: nextFallback, ...(type ? { type } : {}) });
	}
	edit.merge = list;
	return list;
}

/** Drop a key's merge entry entirely (used when the last binding goes away). */
export function removeMergeEntry(edit: EditWithMerge, key: string): MergeEntry[] {
	const want = normalizeMergeKey(key);
	const list = (edit.merge ?? []).filter((m) => entryKey(m) !== want);
	edit.merge = list;
	return list;
}

type BoundClip = { asset?: { src?: unknown; trim?: unknown } | null };

/**
 * A row's own file plays from its start. The in-point of a bound clip was set on
 * the template's file: kept, it cut the first seconds off every row's clip.
 * Several clips on one key are cuts of the same file, so they keep the time
 * between them.
 */
function startMediaAtItsStart(edit: EditWithMerge, key: string): void {
	const tracks = (edit as { timeline?: { tracks?: Array<{ clips?: unknown[] }> } }).timeline?.tracks ?? [];
	const assets = tracks
		.flatMap((t) => (t?.clips ?? []) as BoundClip[])
		.map((c) => c?.asset)
		.filter((a): a is { src: string; trim?: unknown } => !!a && wholeMergeKey(a.src) === key);
	const trims = assets.map((a) => Math.max(0, Number(a.trim) || 0));
	const first = Math.min(...trims);
	if (!(first > 0) || !Number.isFinite(first)) return;
	for (const [i, asset] of assets.entries()) {
		const trim = Math.round((trims[i] - first) * 1000) / 1000;
		if (trim > 0) asset.trim = trim;
		else delete asset.trim;
	}
}

/**
 * Fold a row's values into an edit's merge list for rendering.
 *
 * A missing or blank cell leaves the authored fallback in place — the row says
 * "nothing to override here", not "render an empty clip".
 */
export function applyRowValuesToMerge(
	edit: EditWithMerge,
	rowValues: Record<string, string> | null | undefined,
): MergeEntry[] {
	const byKey = new Map<string, MergeEntry>();
	for (const m of edit.merge ?? []) {
		const key = entryKey(m);
		if (!key) continue;
		// Saves before the reconcile kept one entry per key left duplicates behind,
		// the later ones empty or self-referencing; the real value is the fallback.
		const prior = byKey.get(key);
		if (prior && mergeValueIsReal(key, prior.replace) && !mergeValueIsReal(key, m.replace)) continue;
		byKey.set(key, { ...m, find: key });
	}
	for (const [rawKey, rawValue] of Object.entries(rowValues ?? {})) {
		const key = normalizeMergeKey(rawKey);
		if (!key) continue;
		const value = typeof rawValue === "string" ? rawValue.trim() : "";
		if (!value) continue;
		const existing = byKey.get(key);
		if (existing?.replace !== value) startMediaAtItsStart(edit, key);
		byKey.set(key, existing ? { ...existing, replace: value } : { find: key, replace: value });
	}
	const list = [...byKey.values()];
	edit.merge = list;
	return list;
}
