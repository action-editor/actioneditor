/**
 * The ShotStack JSON a person copies out of the editor, in a form ShotStack's
 * own schema accepts, and back.
 *
 * A saved template carries fields ShotStack's schema has no room for: the
 * editor's clip markers (`openreelTrack`, `openreelClip`, `openreelMerge`,
 * `openreelTiming`, …), a `type` on each merge entry, a name on a track, and a
 * few asset shapes only our renderer reads (`align` on a `text` asset, a
 * `title` asset, a `"bold"` weight). ShotStack Studio refuses the whole paste
 * on the first of them ("merge.0: Unrecognized key: \"type\"").
 *
 * `toPortableShotstack` moves all of it into one more merge entry,
 * `__OPENREEL_SHOTSTACK__`, whose `replace` is JSON. A merge entry is the one
 * place ShotStack keeps text it does not read, and a key with no `{{ }}` token
 * in the edit changes nothing at render. `fromPortableShotstack` puts it all
 * back, so a template copied to ShotStack and pasted back in opens as it was.
 *
 * Clips are matched by their `id`, else by position (Studio drops the ids
 * when it shows the JSON again). An
 * asset whose original was changed to fit the schema gets that original back
 * only if it is still exactly what was copied out: an asset someone edited in
 * ShotStack keeps their edit.
 *
 * The render request has its own repair (integrations/shotstack/normalize.ts),
 * which drops these fields instead of keeping them.
 */

export const PORTABLE_META_MERGE_KEY = "__OPENREEL_SHOTSTACK__";

type Obj = Record<string, unknown>;

interface PortableMeta {
	v: 1;
	/** Per clip ("track.clip" when copied): the clip keys ShotStack has no field for, and its id. */
	clips?: Record<string, Obj>;
	/** Per clip: the asset as saved, where the copy had to change it. */
	assets?: Record<string, Obj>;
	/** Per track index: the track keys other than `clips`. */
	tracks?: Record<string, Obj>;
	/** Per merge key: the entry's fields other than `find` / `replace` (its `type`, …). */
	merge?: Record<string, Obj>;
}

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Clip keys ShotStack's schema has. Anything else on a clip is ours. */
const SHOTSTACK_CLIP_KEYS = new Set([
	"id",
	"asset",
	"start",
	"length",
	"fit",
	"scale",
	"width",
	"height",
	"position",
	"offset",
	"transition",
	"effect",
	"filter",
	"opacity",
	"transform",
	"alias",
]);

/** The keys of a ShotStack rich-text animation. */
const RICH_TEXT_ANIMATION_KEYS = ["preset", "speed", "duration", "style", "direction"];

/**
 * A rich-text asset as ShotStack takes it, or null when it already is. Our
 * saves write `align.vertical: "center"` (ShotStack's word is `"middle"`)
 * and keep `inDuration` / `outDuration` / `unit` / `stagger` on the
 * animation for our own renderer; Studio and the render API refuse both.
 * Used by the copy and by the render request (integrations/shotstack/normalize.ts).
 */
export function portableRichText(asset: Obj): Obj | null {
	if (asset.type !== "rich-text") return null;
	let out: Obj | null = null;
	const align = asset.align;
	if (isObj(align) && align.vertical === "center") {
		out = { ...asset, align: { ...align, vertical: "middle" } };
	}
	const anim = asset.animation;
	if (isObj(anim) && Object.keys(anim).some((k) => !RICH_TEXT_ANIMATION_KEYS.includes(k))) {
		const kept: Obj = {};
		for (const k of RICH_TEXT_ANIMATION_KEYS) if (k in anim) kept[k] = anim[k];
		out = { ...(out ?? asset), animation: kept };
	}
	return out;
}

/** The keys of ShotStack's text-to-speech asset. */
const TTS_ASSET_KEYS = ["type", "text", "voice", "language", "newscaster"];

/**
 * A text-to-speech asset whose narration the editor has already made (it
 * keeps the audio's `src`), as an `audio` asset playing that file: ShotStack
 * plays the voice heard in the editor, and makes none of its own. Null for
 * any other asset. Used by the copy and by the render request
 * (integrations/shotstack/normalize.ts).
 */
export function narrationAsAudio(asset: Obj): Obj | null {
	if (asset.type !== "text-to-speech") return null;
	const src = typeof asset.src === "string" ? asset.src.trim() : "";
	if (!/^https?:\/\//i.test(src)) return null;
	const out: Obj = { type: "audio", src };
	if (typeof asset.volume === "number") out.volume = asset.volume;
	return out;
}

const WEIGHTS: Record<string, number> = { thin: 100, light: 300, normal: 400, regular: 400, medium: 500, semibold: 600, bold: 700, black: 900 };

/** A `font.weight` ShotStack takes: a number (or a numeric string), or a merge token. */
function portableWeight(w: unknown): number | string | undefined {
	if (typeof w === "number") return w;
	if (typeof w !== "string") return undefined;
	const s = w.trim().toLowerCase();
	if (/^\{\{\s*[a-z0-9_]+\s*\}\}$/i.test(s)) return w;
	if (/^\d+$/.test(s)) return w;
	return WEIGHTS[s];
}

function portableFont(font: unknown): Obj | undefined {
	if (!isObj(font)) return undefined;
	const out = { ...font };
	if ("weight" in out) {
		const w = portableWeight(out.weight);
		if (w === undefined) delete out.weight;
		else out.weight = w;
	}
	return out;
}

function portableAlignment(align: unknown): Obj | undefined {
	if (!isObj(align)) return undefined;
	const out: Obj = {};
	if (typeof align.horizontal === "string") out.horizontal = align.horizontal;
	if (typeof align.vertical === "string") out.vertical = align.vertical;
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The asset as ShotStack's schema takes it. Returns the same object when
 * nothing had to change.
 */
function portableAsset(asset: Obj): Obj {
	const type = typeof asset.type === "string" ? asset.type : "";
	if (type === "shape") return portableShape(asset);
	if (type === "text-to-speech") {
		// Once the editor has made the narration it keeps the audio's `src` (and
		// a browser voice, `localVoice`) on the asset; Studio refuses both
		// ("asset: Unrecognized key: \"src\""). A made narration plays as the
		// audio we made; one not made yet stays text-to-speech.
		const audio = narrationAsAudio(asset);
		if (audio) return audio;
		const out: Obj = {};
		for (const k of TTS_ASSET_KEYS) if (k in asset) out[k] = asset[k];
		return Object.keys(out).length === Object.keys(asset).length ? asset : out;
	}
	if (type === "rich-text") return portableRichText(asset) ?? asset;
	if (type === "rich-caption") {
		// A caption background with no `wrap` fills the whole frame, and caption
		// tracks are on top: a pill hugging the words, as the render request
		// sends it (integrations/shotstack/normalize.ts).
		if (isObj(asset.background) && !("wrap" in asset.background)) {
			return { ...asset, background: { ...asset.background, wrap: true } };
		}
		return asset;
	}
	if (type !== "text" && type !== "title") return asset;

	// A `text` asset: `alignment`, not `align`; a whole-pixel box; a numeric
	// weight; an animation of `preset` and `duration` only. A `title` (which
	// Studio does not support) becomes the `text` asset closest to it.
	const out: Obj = type === "title" ? { type: "text", text: asset.text ?? "" } : { ...asset };
	const font = portableFont(asset.font);
	if (font) out.font = font;
	else delete out.font;
	const alignment = portableAlignment(asset.alignment) ?? portableAlignment(asset.align);
	delete out.align;
	if (alignment) out.alignment = alignment;
	else delete out.alignment;
	for (const dim of ["width", "height"]) {
		const n = (type === "title" ? undefined : asset[dim]) as unknown;
		if (typeof n === "number") out[dim] = Math.round(n);
	}
	// The render API takes only "typewriter" on a `text` asset ("expected
	// \"typewriter\" at ...animation.preset", 2026-12-20); a fade or a slide is
	// kept with the saved asset and comes back on a paste into the editor.
	if (type === "text" && isObj(asset.animation)) {
		const { preset, duration } = asset.animation;
		if (preset === "typewriter") {
			const anim: Obj = { preset };
			if (duration !== undefined) anim.duration = duration;
			out.animation = anim;
		} else delete out.animation;
	} else delete out.animation;
	if (type === "title" && typeof asset.background === "string" && asset.background) {
		out.background = { color: asset.background };
	}
	return JSON.stringify(out) === JSON.stringify(asset) ? asset : out;
}

const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback);
const esc = (v: unknown): string => String(v).replace(/[<>&"]/g, "");

/** Points of a regular polygon (or a star, with `inner` < 1) filling a w×h box. */
function ringPoints(w: number, h: number, corners: number, inner: number): string {
	const n = inner < 1 ? corners * 2 : corners;
	const pts: string[] = [];
	for (let i = 0; i < n; i++) {
		const r = inner < 1 && i % 2 === 1 ? inner : 1;
		const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
		pts.push(`${round2(w / 2 + (Math.cos(a) * r * w) / 2)},${round2(h / 2 + (Math.sin(a) * r * h) / 2)}`);
	}
	return pts.join(" ");
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A shape ShotStack can draw. ShotStack's `shape` asset has `rectangle`,
 * `circle` and `line` only, each with its own size object; the editor's other
 * shapes (ellipse, triangle, star, arrow, polygon) go as an inline SVG of the
 * same size and colours.
 */
function portableShape(asset: Obj): Obj {
	const shape = typeof asset.shape === "string" ? asset.shape : "rectangle";
	const rect = isObj(asset.rectangle) ? asset.rectangle : {};
	const w = num(rect.width, num(asset.width, 100));
	const h = num(rect.height, num(asset.height, 100));
	const fill = isObj(asset.fill) ? asset.fill : {};
	const stroke = isObj(asset.stroke) ? asset.stroke : {};
	if (shape === "rectangle") return asset;
	if (shape === "circle") {
		if (isObj(asset.circle)) return asset;
		const { rectangle: _r, ...rest } = asset;
		return { ...rest, circle: { radius: Math.round(Math.min(w, h) / 2) } };
	}
	if (shape === "line") {
		if (isObj(asset.line)) return asset;
		const { rectangle: _r, ...rest } = asset;
		return { ...rest, line: { length: Math.round(w), thickness: Math.max(1, Math.round(num(stroke.width, h))) } };
	}
	const sw = typeof stroke.width === "number" ? stroke.width : 0;
	const paint = [
		`fill="${esc(fill.color ?? "#000000")}"`,
		typeof fill.opacity === "number" ? `fill-opacity="${fill.opacity}"` : "",
		sw > 0 ? `stroke="${esc(stroke.color ?? "#000000")}" stroke-width="${sw}"` : "",
	]
		.filter(Boolean)
		.join(" ");
	let el: string;
	if (shape === "ellipse") el = `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2}" ry="${h / 2}" ${paint}/>`;
	else if (shape === "triangle") el = `<polygon points="${w / 2},0 ${w},${h} 0,${h}" ${paint}/>`;
	else if (shape === "star") el = `<polygon points="${ringPoints(w, h, 5, 0.45)}" ${paint}/>`;
	else if (shape === "polygon") el = `<polygon points="${ringPoints(w, h, 6, 1)}" ${paint}/>`;
	else if (shape === "arrow")
		el = `<polygon points="0,${h * 0.3} ${w * 0.6},${h * 0.3} ${w * 0.6},0 ${w},${h / 2} ${w * 0.6},${h} ${w * 0.6},${h * 0.7} 0,${h * 0.7}" ${paint}/>`;
	else el = `<rect width="${w}" height="${h}" ${paint}/>`;
	return {
		type: "svg",
		src: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" overflow="visible">${el}</svg>`,
	};
}

/** Where a clip's fields are kept: its place on the timeline when copied. */
const clipKey = (ti: number, ci: number): string => `${ti}.${ci}`;

/**
 * The key a clip's fields were kept under. Studio drops clip ids when it shows
 * the JSON again, so an id finds its clip wherever it moved, and a clip with
 * no id is matched by its place.
 */
function keyFor(meta: PortableMeta, clip: Obj, ti: number, ci: number): string {
	if (typeof clip.id === "string" && clip.id) {
		for (const [key, extra] of Object.entries(meta.clips ?? {})) if (extra.id === clip.id) return key;
	}
	return clipKey(ti, ci);
}

/**
 * A copy of the edit that ShotStack accepts as pasted, with everything else
 * kept in the `__OPENREEL_SHOTSTACK__` merge entry. The edit passed in is not
 * changed.
 */
export function toPortableShotstack<T extends object>(edit: T): T {
	const out = clone(edit) as Obj;
	const meta: PortableMeta = { v: 1 };
	const put = (bucket: "clips" | "assets" | "tracks" | "merge", key: string, value: Obj) => {
		meta[bucket] ??= {};
		(meta[bucket] as Record<string, Obj>)[key] = value;
	};

	const timeline = isObj(out.timeline) ? out.timeline : undefined;
	const tracks = Array.isArray(timeline?.tracks) ? (timeline.tracks as unknown[]) : [];
	tracks.forEach((track, ti) => {
		if (!isObj(track)) return;
		const extraTrack: Obj = {};
		for (const k of Object.keys(track)) {
			if (k === "clips") continue;
			extraTrack[k] = track[k];
			delete track[k];
		}
		if (Object.keys(extraTrack).length > 0) put("tracks", String(ti), extraTrack);
		const clips = Array.isArray(track.clips) ? track.clips : [];
		clips.forEach((clip, ci) => {
			if (!isObj(clip)) return;
			const key = clipKey(ti, ci);
			const extra: Obj = {};
			for (const k of Object.keys(clip)) {
				if (SHOTSTACK_CLIP_KEYS.has(k)) continue;
				extra[k] = clip[k];
				delete clip[k];
			}
			// The id stays on the clip (ShotStack accepts it) and is kept here too,
			// for a paste back from Studio, which drops it.
			if (typeof clip.id === "string" && clip.id) extra.id = clip.id;
			if (Object.keys(extra).length > 0) put("clips", key, extra);
			if (isObj(clip.asset)) {
				const fixed = portableAsset(clip.asset);
				if (fixed !== clip.asset) {
					put("assets", key, clip.asset);
					clip.asset = fixed;
				}
			}
		});
	});

	const merge = Array.isArray(out.merge) ? (out.merge as unknown[]) : [];
	const kept: Obj[] = [];
	for (const entry of merge) {
		if (!isObj(entry)) continue;
		// An entry from an earlier copy is rebuilt below, not nested.
		if (entry.find === PORTABLE_META_MERGE_KEY) continue;
		const { find, replace, ...rest } = entry;
		if (Object.keys(rest).length > 0 && typeof find === "string") put("merge", find, rest);
		kept.push({ find, replace: typeof replace === "string" ? replace : JSON.stringify(replace ?? "") });
	}
	if (meta.clips || meta.assets || meta.tracks || meta.merge) {
		kept.push({ find: PORTABLE_META_MERGE_KEY, replace: JSON.stringify(meta) });
	}
	if (kept.length > 0 || "merge" in out) out.merge = kept;
	return out as T;
}

/**
 * Undo `toPortableShotstack`: the edit as it was saved, for an edit pasted
 * back in. An edit without the entry is returned as it is (same object).
 */
export function fromPortableShotstack<T extends object>(edit: T): T {
	const merge = (edit as Obj).merge;
	if (!Array.isArray(merge)) return edit;
	const entry = merge.find((m) => isObj(m) && m.find === PORTABLE_META_MERGE_KEY) as Obj | undefined;
	if (!entry) return edit;
	let meta: PortableMeta;
	try {
		meta = JSON.parse(String(entry.replace ?? "")) as PortableMeta;
	} catch {
		meta = { v: 1 };
	}
	const out = clone(edit) as Obj;
	out.merge = (out.merge as unknown[]).filter((m) => !(isObj(m) && m.find === PORTABLE_META_MERGE_KEY));
	// The entry was the only one: the copy added the array for it.
	if ((out.merge as unknown[]).length === 0) delete out.merge;

	const timeline = isObj(out.timeline) ? out.timeline : undefined;
	const tracks = Array.isArray(timeline?.tracks) ? (timeline.tracks as unknown[]) : [];
	tracks.forEach((track, ti) => {
		if (!isObj(track)) return;
		const extraTrack = meta.tracks?.[String(ti)];
		if (isObj(extraTrack)) for (const [k, v] of Object.entries(extraTrack)) if (!(k in track)) track[k] = v;
		const clips = Array.isArray(track.clips) ? track.clips : [];
		clips.forEach((clip, ci) => {
			if (!isObj(clip)) return;
			const key = keyFor(meta, clip, ti, ci);
			const extra = meta.clips?.[key];
			if (isObj(extra)) for (const [k, v] of Object.entries(extra)) if (!(k in clip)) clip[k] = v;
			const original = meta.assets?.[key];
			if (isObj(original) && isObj(clip.asset)) {
				// Only an asset left as it was copied: an edit made in ShotStack stays.
				if (JSON.stringify(portableAsset(original)) === JSON.stringify(clip.asset)) clip.asset = original;
			}
		});
	});

	if (isObj(meta.merge)) {
		for (const m of out.merge as unknown[]) {
			if (!isObj(m) || typeof m.find !== "string") continue;
			const extra = meta.merge[m.find];
			if (isObj(extra)) for (const [k, v] of Object.entries(extra)) if (!(k in m)) m[k] = v;
		}
	}
	return out as T;
}
