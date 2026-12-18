/**
 * Repair an edit before it is sent to ShotStack's render API. ShotStack's validator rejects a few
 * shapes that stored templates and the editor carry (string backgrounds, empty style objects,
 * x/y shadow offsets, the editor's own clip keys and undo history, extra merge fields), with
 * errors such as `timeline.tracks.0.clips.0.asset.background: expected object, received string`.
 * Idempotent; the stored template is never changed, only the request body.
 *
 * The template format itself (and `toTextBackground`) is core: lib/template/normalize.ts.
 */
import { toTextBackground } from "@/lib/template/normalize";
import { narrationAsAudio, portableRichText } from "@/lib/template/portable";

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Asset types whose `background` must be a TextBackground object, not a string. */
const TEXT_BG_TYPES = new Set(["text", "rich-text", "caption", "rich-caption"]);

/** Style keys that ShotStack rejects when present as an empty `{}` object. */
const EMPTY_OBJECT_STYLE_KEYS = ["stroke", "shadow", "padding", "border", "style"];

/**
 * Normalize a shadow object to ShotStack's RichTextShadow schema
 * ({ offsetX, offsetY, blur, color, opacity }). The OpenReel inspector / legacy
 * templates use `x`/`y` for the offsets, which ShotStack rejects as unknown
 * properties. Mutates in place.
 */
function normalizeShadow(shadow: Record<string, unknown>): void {
	if ("x" in shadow) {
		if (!("offsetX" in shadow) && typeof shadow.x === "number") shadow.offsetX = shadow.x;
		delete shadow.x;
	}
	if ("y" in shadow) {
		if (!("offsetY" in shadow) && typeof shadow.y === "number") shadow.offsetY = shadow.y;
		delete shadow.y;
	}
}

function isEmptyObject(v: unknown): boolean {
	return isPlainObject(v) && Object.keys(v).length === 0;
}

/** Repair a single asset object in place. Exposed for targeted reuse. */
function normalizeAsset(asset: Record<string, unknown>): void {
	const type = typeof asset.type === "string" ? asset.type.toLowerCase() : "";

	// 1. Strip stray private fields (our internal markers) so only schema-valid
	//    properties reach ShotStack.
	for (const key of Object.keys(asset)) {
		if (key.startsWith("_")) delete asset[key];
	}

	// 2. rich-caption is sourced from `src`; inline text/words/meta are not
	//    schema and ShotStack rejects them as unknown properties.
	if (type === "rich-caption") {
		delete asset.words;
		delete asset.meta;
		delete asset.text;

		// A rich-caption `background` defaults to `wrap: false`, which fills the
		// FULL asset content area (effectively the frame) with an opaque box.
		// On the top caption track that blanks out everything beneath whenever a
		// word is on-screen. Caption backgrounds are meant to be a pill hugging
		// the text, so default `wrap: true` when the template didn't set it.
		if (isPlainObject(asset.background) && !("wrap" in (asset.background as Record<string, unknown>))) {
			(asset.background as Record<string, unknown>).wrap = true;
		}

		// `align` on a rich-caption is a RichTextAlignment (vertical/horizontal only).
		// OpenReel stashes free-drag placement as align.offsetX/offsetY which belong on
		// the clip `offset`, not the asset — strip any non-schema keys defensively so a
		// stray offset can never reach ShotStack.
		if (isPlainObject(asset.align)) {
			const align = asset.align as Record<string, unknown>;
			for (const key of Object.keys(align)) {
				if (key !== "vertical" && key !== "horizontal") delete align[key];
			}
			if (Object.keys(align).length === 0) delete asset.align;
		}
	}

	// 3. String background → TextBackground object (only where required).
	if (TEXT_BG_TYPES.has(type) && typeof asset.background === "string") {
		const bg = toTextBackground(asset.background);
		if (bg) asset.background = bg;
		else delete asset.background;
	}

	// 4. Drop empty-object style fields ShotStack rejects.
	for (const key of EMPTY_OBJECT_STYLE_KEYS) {
		if (isEmptyObject(asset[key])) delete asset[key];
	}

	// 5. Remap shadow offsets x/y → offsetX/offsetY (ShotStack RichTextShadow).
	if (isPlainObject(asset.shadow)) normalizeShadow(asset.shadow as Record<string, unknown>);

	// 6. Clean the active-word styling block (caption / rich-caption).
	if (isPlainObject(asset.active)) {
		const active = asset.active as Record<string, unknown>;
		for (const key of ["stroke", "shadow", "font"]) {
			if (isEmptyObject(active[key])) delete active[key];
		}
		if (isPlainObject(active.shadow)) normalizeShadow(active.shadow as Record<string, unknown>);
		if (Object.keys(active).length === 0) delete asset.active;
	}
}

/**
 * Drop the keys the editor writes on a clip for its own use: the clip's `id`
 * (every saved clip carries one, so a reopened template keeps its ids) and the
 * `openreel*` markers (keyframes, timing, merge binding, track, zone, …).
 * ShotStack's clip has no field for any of them. Only the request body loses
 * them: the caller's edit, and the copy stored with the render, keep them.
 */
function stripEditorClipKeys(clip: Record<string, unknown>): void {
	for (const key of Object.keys(clip)) {
		if (key === "id" || key.startsWith("openreel")) delete clip[key];
	}
}

/**
 * Deep-clone an edit and repair known schema mismatches before sending to
 * ShotStack. Idempotent and safe to run on any stored template.
 */
export function normalizeEditForRender<T extends Record<string, unknown>>(edit: T): T {
	let clone: T;
	try {
		clone = JSON.parse(JSON.stringify(edit)) as T;
	} catch {
		return edit;
	}

	// Map of CAPTION_SRT_<n> → url so we can backfill a rich-caption `src` that
	// the async upload step never wrote onto the asset (the asset would otherwise
	// fail validation with `asset.src: expected string, received undefined`).
	const srtByIndex = new Map<number, string>();
	const rawMerge = (clone as { merge?: unknown }).merge;
	if (Array.isArray(rawMerge)) {
		for (const entry of rawMerge) {
			if (isPlainObject(entry) && typeof entry.find === "string" && typeof entry.replace === "string") {
				const m = /^CAPTION_SRT_(\d+)$/.exec(entry.find);
				if (m && entry.replace) srtByIndex.set(Number(m[1]), entry.replace);
			}
		}
	}

	const timeline = (clone as { timeline?: { tracks?: unknown } }).timeline;
	const tracks = timeline && Array.isArray(timeline.tracks) ? timeline.tracks : [];
	let captionClipIndex = 0;
	for (const track of tracks) {
		const clips = isPlainObject(track) && Array.isArray((track as { clips?: unknown }).clips)
			? ((track as { clips: unknown[] }).clips)
			: [];
		for (const clip of clips) {
			if (isPlainObject(clip)) stripEditorClipKeys(clip);
			if (isPlainObject(clip) && isPlainObject((clip as { asset?: unknown }).asset)) {
				// A narration the editor already made renders as that audio, the
				// voice heard in the editor; one not made yet stays text-to-speech,
				// without the editor's own keys, which ShotStack refuses.
				const made = narrationAsAudio((clip as { asset: Record<string, unknown> }).asset);
				if (made) (clip as { asset: Record<string, unknown> }).asset = made;
				const richText = portableRichText((clip as { asset: Record<string, unknown> }).asset);
				if (richText) (clip as { asset: Record<string, unknown> }).asset = richText;
				const asset = (clip as { asset: Record<string, unknown> }).asset;
				if (asset.type === "text-to-speech") {
					delete asset.src;
					delete asset.localVoice;
				}
				normalizeAsset(asset);
				const type = typeof asset.type === "string" ? asset.type.toLowerCase() : "";
				if (type === "rich-caption") {
					if (typeof asset.src !== "string" || asset.src.trim().length === 0) {
						const url = srtByIndex.get(captionClipIndex);
						if (url) asset.src = url;
					}
					captionClipIndex += 1;
				}
			}
		}
	}

	// The editor's saved undo steps (EDIT_HISTORY_MERGE_KEY, up to 256 KB) are
	// the template's own record, not something to render: the stored edit keeps
	// them, the request body does not.
	const withHistory = (clone as { merge?: unknown }).merge;
	if (Array.isArray(withHistory)) {
		(clone as Record<string, unknown>).merge = withHistory.filter(
			(entry) => !(isPlainObject(entry) && typeof entry.find === "string" && entry.find.trim().toUpperCase() === "EDIT_HISTORY"),
		);
	}

	// Merge entries accept only `find` / `replace`. Our templates (and the CFS
	// generator convention) often carry a `type` field, which ShotStack's render
	// API rejects as an unknown property. Strip anything else defensively.
	const merge = (clone as { merge?: unknown }).merge;
	if (Array.isArray(merge)) {
		for (const entry of merge) {
			if (isPlainObject(entry)) {
				for (const key of Object.keys(entry)) {
					if (key !== "find" && key !== "replace") delete (entry as Record<string, unknown>)[key];
				}
			}
		}
	}

	return clone;
}
