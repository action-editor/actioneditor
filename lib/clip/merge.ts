/**
 * clip-merge.ts — the marker that records which merge field a clip is bound to.
 *
 * The obvious implementation is to put `{{ FIRST_NAME }}` in the clip's own text
 * or `src` and be done with it. That does not survive a round-trip once the field
 * has a fallback: import substitutes the fallback in (otherwise the canvas would
 * display a literal `{{ FIRST_NAME }}`), and export then sees ordinary copy with
 * no token left to recognise. That is why bindings used to be stored with an
 * empty `replace` — an empty fallback was the only kind a template could keep.
 *
 * So the binding lives beside the content instead of inside it:
 *
 *  - the clip keeps the **fallback** as its real value, which is what the editor
 *    renders and what the author edits directly;
 *  - `openreelMerge` says which key it is bound to;
 *  - export writes the token into `asset.text` / `asset.src` and copies the
 *    clip's current value into `edit.merge[].replace`, so ShotStack (and every
 *    existing render path) sees exactly the template it always did.
 *
 * Hand-typed tokens still work — `template-converter` scans for them — which is
 * what mixed copy (`Hi {{ FIRST_NAME }}`) and MCP-authored templates rely on.
 */

import { applyRowValuesToMerge, hasMergeToken, mergeToken, normalizeMergeKey } from "../bulk-generate/merge-keys";

/** Property carried on the ShotStack clip (not the asset). */
export const MERGE_CLIP_META_KEY = "openreelMerge";

type ClipLike = Record<string, unknown>;

/** The key this clip is bound to, or null when it is static. */
export function readClipMergeKey(
	clip: ClipLike | null | undefined,
): string | null {
	if (!clip || typeof clip !== "object") return null;
	const raw = clip[MERGE_CLIP_META_KEY];
	if (!raw || typeof raw !== "object") return null;
	const key = normalizeMergeKey((raw as Record<string, unknown>).key);
	return key || null;
}

/**
 * Stamp the binding onto a ShotStack clip, returning a new object. An empty key
 * strips the marker so an unbound clip round-trips byte-identical.
 *
 * `clipId` is written as the clip's `id` so the editor can match the binding back
 * to the same clip on reload.
 */
export function withClipMergeKey<T extends ClipLike>(
	clip: T,
	key: string | null | undefined,
	clipId?: string,
): T {
	const norm = normalizeMergeKey(key);
	if (!norm) {
		if (!(MERGE_CLIP_META_KEY in clip)) return clip;
		const { [MERGE_CLIP_META_KEY]: _drop, ...rest } = clip;
		return rest as T;
	}
	return {
		...clip,
		[MERGE_CLIP_META_KEY]: { key: norm },
		...(clipId ? { id: clipId } : {}),
	};
}

type EditLike = Parameters<typeof applyRowValuesToMerge>[0];

/**
 * Puts a row's values into an edit: for the video of that row, or for the row's own template.
 *
 * A clip is bound in one of two shapes. A save in the editor writes the token into its text or `src`. The composer
 * (lib/template/components/build-edit.ts) leaves the words or the file there and sets the marker alone, and the merge
 * list on its own reaches no such clip: every video of a table came out with the template's own words until somebody had
 * opened the template and saved it. So a field that the row fills gets its token here, as that save writes it. One that
 * the row leaves empty keeps what the clip shows.
 */
export function applyRowToEdit(
	edit: EditLike,
	rowValues: Record<string, string> | null | undefined,
): ReturnType<typeof applyRowValuesToMerge> {
	const filled = new Map<string, string>();
	for (const [key, value] of Object.entries(rowValues ?? {})) {
		const text = typeof value === "string" ? value.trim() : "";
		if (text) filled.set(normalizeMergeKey(key), text);
	}
	const tracks = (edit as { timeline?: { tracks?: Array<{ clips?: ClipLike[] } | null> } }).timeline?.tracks ?? [];
	for (const clip of tracks.flatMap((track) => track?.clips ?? [])) {
		const key = readClipMergeKey(clip);
		const value = key ? filled.get(key) : undefined;
		const asset = clip?.asset as Record<string, unknown> | null | undefined;
		if (!key || value === undefined || !asset) continue;
		// A caption's words are read as they stand, without looking for a token.
		if (asset.type === "caption" || asset.type === "rich-caption") asset.text = value;
		else if (asset.type === "video" || asset.type === "image" || asset.type === "audio") {
			if (!hasMergeToken(asset.src)) asset.src = mergeToken(key);
		} else if (typeof asset.text === "string" && !hasMergeToken(asset.text)) asset.text = mergeToken(key);
	}
	return applyRowValuesToMerge(edit, rowValues);
}
