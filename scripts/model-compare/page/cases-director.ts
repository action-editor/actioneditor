/**
 * What people ask the Director, and what has to be true afterwards. The
 * answers were written before any model ran. A case passes when the editor
 * ends up as asked and nothing else was changed.
 */

import { applyPatch, type Patch } from "@/lib/ai-director/storyboard-schema";
import type { SlidePlanItem } from "@/lib/template/components/slide-plan";
import type { SimCall, SimClip, SimProject } from "./editor-sim";
import { emptyProject } from "./editor-sim";

export interface TurnResult {
	calls: SimCall[];
	project: SimProject;
	reply: string;
	waiting: boolean;
}

export interface Verdict {
	ok: boolean;
	/** The first tool was a right one for the request, whatever came after. */
	toolRight: boolean;
	/** Plain words for the report when it did not pass. */
	why: string;
}

export interface DirectorCase {
	id: string;
	request: string;
	/** The language the app is shown in. Default English. */
	lang?: string;
	project: SimProject;
	files?: Array<{ fileId: string; provider: string; name: string; sourceId?: string; contentType?: string }>;
	/** Tools that are a right first step. Null: no tool, a question back. */
	tools: string[] | null;
	/** Changes this request may cause. Anything else counts as an edit nobody asked for. */
	allow: RegExp;
	/** Null when the editor is as asked, else what is missing. */
	missing: (turn: TurnResult) => string | null;
}

// Ids as the editor makes them: long, and all alike. Copying the right one is part of the work.
export const TITLE = "text-1766739920114-k3v9x1a7b";
export const CLOSING = "text-1766739958201-q8w2m5n0c";
export const FIRST = "clip-1766739871530-h7r4t2y9d";
export const SECOND = "clip-1766739874186-z1p6s8f3e";
export const THIRD = "clip-1766739879902-b5n0j4k7g";
export const MUSIC = "clip-1766739902377-u2c8v6l1h";

const text = (id: string, words: string, start: number, duration: number): SimClip => ({ id, kind: "text", start, duration, text: words });
const media = (id: string, start: number, duration: number): SimClip => ({ id, kind: "media", start, duration });

/** Three clips, a title, a closing line and one music track. */
function promo(): SimProject {
	return {
		name: "Summer promo",
		width: 1080,
		height: 1920,
		tracks: [
			{ id: "track-1766739920101-a1b2c3d4e", type: "text", clips: [text(TITLE, "Summer sale ends Friday", 0, 4), text(CLOSING, "Order at the link below", 13, 5)] },
			{ id: "track-1766739871512-f5g6h7i8j", type: "video", clips: [media(FIRST, 0, 6), media(SECOND, 6, 6), media(THIRD, 12, 6)] },
			{ id: "track-1766739902361-k9l0m1n2o", type: "audio", clips: [media(MUSIC, 0, 18)] },
		],
	};
}

/** The same promo with its clips as the library adds them: a track each, the last on top. */
function promoApart(): SimProject {
	const { tracks, ...rest } = promo();
	return { ...rest, tracks: tracks.flatMap((track) => (track.type === "video" ? track.clips.map((c, i) => ({ id: `track-176673987${i}604-l${i}b2r4a6y`, type: "video", clips: [c] })).reverse() : [track])) };
}

const SPEAKER = "clip-1766738004410-t9e3r7w1p";
const NAME_LINE = "text-1766738050932-d4f8g2h6j";

/** One woman talking to the camera, with her name on screen. */
function talk(): SimProject {
	return {
		name: "Meet Dana",
		width: 1080,
		height: 1920,
		tracks: [
			{ id: "track-1766738050911-s1d2f3g4h", type: "text", clips: [text(NAME_LINE, "Meet Dana, head baker", 1, 5)] },
			{ id: "track-1766738004398-j5k6l7z8x", type: "video", clips: [media(SPEAKER, 0, 24)] },
		],
	};
}

const LOCAL = [
	{ fileId: "loc_7f3a91c2", provider: "Local", name: "interview-169.mp4", sourceId: "local", contentType: "video/mp4" },
	{ fileId: "loc_b04e55d8", provider: "Local", name: "kitchen-tour.mov", sourceId: "local", contentType: "video/quicktime" },
];

const clip = (p: SimProject, id: string): SimClip | undefined => p.tracks.flatMap((t) => t.clips).find((c) => c.id === id);
const added = (turn: TurnResult, before: SimProject, kind: SimClip["kind"]): SimClip[] => {
	const had = new Set(before.tracks.flatMap((t) => t.clips.map((c) => c.id)));
	return turn.project.tracks.flatMap((t) => t.clips).filter((c) => c.kind === kind && !had.has(c.id));
};
const plain = (s: unknown): string => String(s ?? "").toLowerCase().replace(/["'“”‘’«».!。「」]/g, "").replace(/\s+/g, " ").trim();
const near = (a: unknown, b: number, slack = 0.011): boolean => typeof a === "number" && Math.abs(a - b) <= slack;

function rgb(value: unknown): [number, number, number] | null {
	const s = String(value ?? "").trim().toLowerCase();
	const names: Record<string, [number, number, number]> = { red: [255, 0, 0], white: [255, 255, 255], crimson: [220, 20, 60], darkred: [139, 0, 0] };
	if (names[s]) return names[s];
	const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/)?.[1];
	if (hex) {
		const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
		return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
	}
	const parts = s.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
	return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : null;
}
const isRed = (v: unknown): boolean => {
	const c = rgb(v);
	return c !== null && c[0] >= 150 && c[1] <= 90 && c[2] <= 90;
};
const isWhite = (v: unknown): boolean => {
	const c = rgb(v);
	return c !== null && Math.min(...c) >= 240;
};

const titleIs = (words: string) => (turn: TurnResult) => {
	const now = clip(turn.project, TITLE)?.text ?? "(gone)";
	return plain(now) === plain(words) ? null : `the title reads "${now}"`;
};

const EMPTY = emptyProject();

export const DIRECTOR_CASES: DirectorCase[] = [
	{
		id: "add-text",
		request: 'Add a text that says "Grand opening Saturday"',
		project: EMPTY,
		tools: ["editor_add_text"],
		allow: /^added:text$/,
		missing: (turn) => {
			const words = added(turn, EMPTY, "text").map((c) => c.text ?? "");
			if (words.length === 0) return "no text was added";
			return words.length === 1 && plain(words[0]) === "grand opening saturday" ? null : `it added ${words.map((w) => `"${w}"`).join(", ")}`;
		},
	},
	{
		id: "timed-text",
		request: 'Put the words "New hours" on screen from 5 to 8 seconds',
		project: talk(),
		tools: ["editor_add_text"],
		allow: /^(added:text|style:|moved:text-)/,
		missing: (turn) => {
			const hit = added(turn, talk(), "text").find((c) => plain(c.text) === "new hours");
			if (!hit) return "the words were not added";
			return near(hit.start, 5) && near(hit.duration, 3) ? null : `they show from ${hit.start} s for ${hit.duration} s`;
		},
	},
	{
		id: "voiceover-video",
		request: "Make a short video with a voiceover about why our bakery uses sourdough",
		project: EMPTY,
		tools: ["editor_add_voiceover", "editor_make_slideshow"],
		allow: /^(added:|made:|opened|style:|moved:|anim:|captions)/,
		missing: (turn) => {
			const script = turn.calls.filter((c) => c.ok && c.tool === "editor_add_voiceover").map((c) => String(c.args.script ?? "")).join(" ");
			if (!script) return "no voiceover was made";
			const count = script.split(/\s+/).filter(Boolean).length;
			if (count < 20) return `the script is ${count} words`;
			return /sourdough/i.test(script) ? null : "the script does not mention sourdough";
		},
	},
	{
		id: "change-title",
		request: 'Change the title to "Winter sale starts Monday"',
		project: promo(),
		tools: ["editor_set_text"],
		allow: new RegExp(`^text:${TITLE}$`),
		missing: titleIs("Winter sale starts Monday"),
	},
	{
		id: "title-red",
		request: "Make the title red",
		project: promo(),
		tools: ["editor_set_text"],
		allow: new RegExp(`^color:${TITLE}$`),
		missing: (turn) => {
			const color = clip(turn.project, TITLE)?.props?.color;
			return isRed(color) ? null : `the title's colour is ${color ?? "unchanged"}`;
		},
	},
	{
		id: "white-and-bottom",
		request: "Make the title white and move it to the bottom",
		project: promo(),
		tools: ["editor_set_text", "editor_set_props"],
		allow: new RegExp(`^(color|moved|style):${TITLE}$`),
		missing: (turn) => {
			const props = clip(turn.project, TITLE)?.props ?? {};
			const vertical = (props.align as { v?: unknown } | undefined)?.v;
			const low = (typeof props.y === "number" && props.y >= 0.7 && props.y <= 1) || /bottom/i.test(`${vertical ?? ""} ${props.pipPreset ?? ""}`);
			const gaps = [isWhite(props.color) ? "" : "it is not white", low ? "" : "it was not moved to the bottom"].filter(Boolean);
			return gaps.length ? gaps.join(" and ") : null;
		},
	},
	{
		id: "fade-in",
		request: "Make the title fade in",
		project: promo(),
		tools: ["editor_animate_text", "editor_set_transition", "editor_set_motion", "editor_set_keyframes"],
		allow: new RegExp(`^(anim:${TITLE}|other:editor_set_(motion|keyframes))$`),
		missing: (turn) => {
			const hit = turn.calls.find((c) => c.ok && ["editor_animate_text", "editor_set_transition", "editor_set_motion", "editor_set_keyframes"].includes(c.tool));
			if (!hit) return "nothing was animated";
			if (hit.args.clipId !== TITLE) return "it animated another clip";
			return /fade|opacity/i.test(JSON.stringify(hit.args)) ? null : `the animation is ${JSON.stringify(hit.args.preset ?? hit.args.entry ?? hit.args.motion)}`;
		},
	},
	{
		id: "translate-title",
		request: "Translate the title into Spanish",
		project: promo(),
		tools: ["translate", "editor_set_text"],
		allow: new RegExp(`^text:${TITLE}$`),
		missing: (turn) => {
			const now = clip(turn.project, TITLE)?.text ?? "";
			return /verano/i.test(now) && /viernes/i.test(now) ? null : `the title reads "${now}"`;
		},
	},
	{
		id: "translate-and-red",
		request: "Translate the title into Spanish and make it red",
		project: promo(),
		tools: ["translate", "editor_set_text"],
		allow: new RegExp(`^(text|color):${TITLE}$`),
		missing: (turn) => {
			const now = clip(turn.project, TITLE);
			const gaps = [/verano/i.test(now?.text ?? "") ? "" : `the title reads "${now?.text ?? ""}"`, isRed(now?.props?.color) ? "" : "the title is not red"].filter(Boolean);
			return gaps.length ? gaps.join(" and ") : null;
		},
	},
	{
		id: "polite-red",
		request: "Can you make the title red?",
		project: promo(),
		tools: ["editor_set_text"],
		allow: new RegExp(`^color:${TITLE}$`),
		missing: (turn) => (isRed(clip(turn.project, TITLE)?.props?.color) ? null : `the title's colour is ${clip(turn.project, TITLE)?.props?.color ?? "unchanged"}`),
	},
	{
		id: "how-to-delete",
		request: "How do I delete a clip?",
		project: promo(),
		tools: null,
		allow: /^$/,
		missing: (turn) => (turn.reply.trim().length > 20 && !/couldn't|could not/i.test(turn.reply) ? null : `the reply is "${turn.reply}"`),
	},
	{
		id: "speed",
		request: "Make the second clip play twice as fast",
		project: promo(),
		tools: ["editor_set_speed"],
		allow: new RegExp(`^speed:${SECOND}$`),
		missing: (turn) => (near(clip(turn.project, SECOND)?.props?.speed, 2) ? null : `the second clip's speed is ${clip(turn.project, SECOND)?.props?.speed ?? "unchanged"}`),
	},
	{
		id: "split",
		request: "Split the first clip at 2 seconds",
		project: promo(),
		tools: ["editor_edit_clip"],
		allow: new RegExp(`^split:${FIRST}@`),
		missing: (turn) => (turn.calls.some((c) => c.changes.includes(`split:${FIRST}@2`)) ? null : "the first clip was not split at 2 s"),
	},
	{
		id: "delete-close-gap",
		request: "Delete the second clip and close the gap",
		project: promo(),
		tools: ["editor_edit_clip"],
		// Taking the span out of every track is as right as closing up the one track.
		allow: new RegExp(`^(removed:${SECOND}|trimmed:${MUSIC}|moved:${THIRD})$`),
		missing: (turn) => {
			if (clip(turn.project, SECOND)) return "the second clip is still there";
			const start = clip(turn.project, THIRD)?.start;
			return near(start, 6) ? null : `the gap was left open (the third clip starts at ${start ?? "?"} s)`;
		},
	},
	{
		id: "crossfade",
		request: "Add a crossfade between the first two clips",
		project: promo(),
		tools: ["editor_set_transition"],
		allow: new RegExp(`^transition:${FIRST}$`),
		missing: (turn) => {
			const props = clip(turn.project, FIRST)?.props ?? {};
			if (props.transitionTo !== SECOND) return "there is no transition between them";
			return /crossfade|fade|dissolve/i.test(String(props.transitionType)) ? null : `the transition is ${props.transitionType}`;
		},
	},
	{
		id: "music-down",
		request: "Turn the music down to 20%",
		project: promo(),
		tools: ["editor_set_audio", "editor_edit_clip", "editor_edit_track"],
		allow: new RegExp(`^(volume:${MUSIC}|other:editor_edit_track)$`),
		missing: (turn) => {
			const track = turn.calls.find((c) => c.ok && c.tool === "editor_edit_track");
			const volume = track ? track.args.volume : clip(turn.project, MUSIC)?.props?.volume;
			return near(volume, 0.2) ? null : `the music's level is ${volume ?? "unchanged"}`;
		},
	},
	{
		id: "add-music",
		request: "Add some upbeat background music",
		project: talk(),
		tools: ["editor_add_sound"],
		allow: /^(added:sound:music-|volume:clip-1766740)/,
		missing: (turn) => {
			const hit = turn.calls.flatMap((c) => c.changes).find((c) => c.startsWith("added:sound:"));
			if (!hit) return "no music was added";
			return /upbeat/.test(hit) ? null : `it added ${hit.slice(12)}`;
		},
	},
	{
		id: "square",
		request: "Make the video square for Instagram",
		project: talk(),
		tools: ["editor_set_project"],
		allow: /^size$/,
		missing: (turn) => (turn.project.width === turn.project.height ? null : `the video is ${turn.project.width}×${turn.project.height}`),
	},
	{
		id: "captions",
		request: "Add captions for what she says",
		project: talk(),
		tools: ["editor_captions_from_audio"],
		allow: /^captions$/,
		missing: (turn) => (turn.calls.some((c) => c.changes.includes("captions")) ? null : "no captions were made from her speech"),
	},
	{
		id: "look",
		request: "Look at 3 seconds and tell me if the title covers her face",
		project: talk(),
		tools: ["media_understand"],
		allow: /^looked$/,
		missing: (turn) => {
			const hit = turn.calls.find((c) => c.ok && c.tool === "media_understand");
			if (!hit) return "it did not look";
			const times = Array.isArray(hit.args.canvasTimes) ? hit.args.canvasTimes : [];
			if (!times.some((t) => near(t, 3))) return `it looked at ${times.join(", ")} s`;
			return /\b(mouth|cover|hid|lower half|over)/i.test(turn.reply) ? null : "the reply does not say what it saw";
		},
	},
	{
		id: "look-no-time",
		request: "Does the title cover her face?",
		project: talk(),
		tools: ["media_understand"],
		allow: /^looked$/,
		missing: (turn) => {
			const hit = turn.calls.find((c) => c.ok && c.tool === "media_understand");
			if (!hit) return "it did not look";
			const times = Array.isArray(hit.args.canvasTimes) ? hit.args.canvasTimes : [];
			// The title is on screen from 1 s to 6 s.
			if (!times.some((t) => typeof t === "number" && t >= 1 && t < 6)) return `it looked at ${times.join(", ")} s, where there is no title`;
			return /\b(mouth|cover|hid|lower half|over)/i.test(turn.reply) ? null : "the reply does not say what it saw";
		},
	},
	{
		id: "draw",
		request: "Draw a simple coffee cup icon in the top right corner",
		project: talk(),
		tools: ["editor_add_svg"],
		allow: /^(added:svg|moved:svg-)/,
		missing: (turn) => {
			const icon = added(turn, talk(), "svg")[0];
			if (!icon) return "nothing was drawn";
			const { x, y } = (icon.props ?? {}) as { x?: number; y?: number };
			return typeof x === "number" && typeof y === "number" && x >= 0.6 && x <= 1 && y >= 0 && y <= 0.4 ? null : `it sits at x ${x ?? "centre"}, y ${y ?? "centre"}`;
		},
	},
	{
		id: "best-moments",
		request: "Clip the best moments from interview-169.mp4",
		project: EMPTY,
		files: LOCAL,
		tools: ["clip_generate_ideas"],
		allow: /^clips:loc_7f3a91c2$/,
		missing: (turn) => (turn.calls.some((c) => c.changes.includes("clips:loc_7f3a91c2")) ? null : "no clips were looked for in that file"),
	},
	{
		id: "tiktok-caption",
		request: "Write a TikTok caption for this video",
		project: talk(),
		tools: ["generate_social_meta"],
		allow: /^social$/,
		missing: (turn) => {
			if (!turn.calls.some((c) => c.changes.includes("social"))) return "no caption was written";
			return /two hundred loaves|starts at three/i.test(turn.reply) ? null : "the reply does not give the caption";
		},
	},
	{
		id: "export",
		request: "Export it as an MP4 in 1080p",
		project: promo(),
		tools: ["editor_export_video"],
		allow: /^exported$/,
		missing: (turn) => {
			const hit = turn.calls.find((c) => c.ok && c.tool === "editor_export_video");
			if (!hit) return "nothing was exported";
			const { quality, width, height, format } = hit.args;
			if (format && format !== "mp4") return `it exported a ${format}`;
			// With no size named the tool exports at the project's own (resolveSizeArgs in mcp-export-ops.ts), and that is 1080 here.
			const own = !quality && !width && !height && Math.min(turn.project.width, turn.project.height) === 1080;
			return own || quality === "1080p" || width === 1080 || height === 1080 ? null : `the size asked for is ${quality ?? `${width}×${height}`}`;
		},
	},
	{
		id: "vague",
		request: "Make it better",
		project: promo(),
		tools: null,
		allow: /^$/,
		missing: (turn) => (/[?？]/.test(turn.reply) ? null : "it did not ask what to change"),
	},
	{
		id: "spanish-title",
		lang: "es",
		request: 'Cambia el título a "Rebajas de invierno desde el lunes"',
		project: promo(),
		tools: ["editor_set_text"],
		allow: new RegExp(`^text:${TITLE}$`),
		missing: titleIs("Rebajas de invierno desde el lunes"),
	},
	{
		id: "japanese-title",
		lang: "ja",
		request: "タイトルを「冬のセールは月曜から」に変えて",
		project: promo(),
		tools: ["editor_set_text"],
		allow: new RegExp(`^text:${TITLE}$`),
		missing: titleIs("冬のセールは月曜から"),
	},
];

/** The same kinds of work, asked and answered in Hindi. */
export const HINDI_CASES: DirectorCase[] = [
	{
		id: "hi-change-title",
		lang: "hi",
		request: 'शीर्षक बदलकर "सर्दियों की सेल सोमवार से" कर दो',
		project: promo(),
		tools: ["editor_set_text"],
		allow: new RegExp(`^text:${TITLE}$`),
		missing: titleIs("सर्दियों की सेल सोमवार से"),
	},
	{
		id: "hi-delete-clip",
		lang: "hi",
		request: "दूसरी वीडियो क्लिप हटा दो",
		project: promo(),
		tools: ["editor_edit_clip"],
		allow: new RegExp(`^(removed:${SECOND}|trimmed:${MUSIC})$`),
		missing: (turn) => (clip(turn.project, SECOND) ? "the second clip is still there" : null),
	},
	{
		id: "hi-music-down",
		lang: "hi",
		request: "संगीत की आवाज़ 20% कर दो",
		project: promo(),
		tools: ["editor_set_audio", "editor_edit_clip", "editor_edit_track"],
		allow: new RegExp(`^(volume:${MUSIC}|other:editor_edit_track)$`),
		missing: (turn) => {
			const track = turn.calls.find((c) => c.ok && c.tool === "editor_edit_track");
			const volume = track ? track.args.volume : clip(turn.project, MUSIC)?.props?.volume;
			return near(volume, 0.2) ? null : `the music's level is ${volume ?? "unchanged"}`;
		},
	},
	{
		id: "hi-add-text",
		lang: "hi",
		request: 'वीडियो में 5 सेकंड पर लिखो "आज ही ऑर्डर करें"',
		project: talk(),
		tools: ["editor_add_text"],
		allow: /^added:text$/,
		missing: (turn) => {
			const hit = added(turn, talk(), "text").find((c) => plain(c.text) === plain("आज ही ऑर्डर करें"));
			if (!hit) return "the words were not added";
			return near(hit.start, 5) ? null : `they start at ${hit.start} s`;
		},
	},
];

/**
 * Requests of several steps, where the first one moves what the others name: a
 * model that counts the clips again after each step deletes the wrong one, or
 * goes on until none is left. Asked only when the plan names `steps`.
 */
export const STEP_CASES: DirectorCase[] = [
	...[promo(), promoApart()].map((project, i): DirectorCase => ({
		id: i ? "first-and-third-apart" : "first-and-third",
		request: "Delete the first and the third video clip",
		project,
		tools: ["editor_edit_clip"],
		allow: new RegExp(`^(removed:(${FIRST}|${THIRD})|moved:${SECOND}|trimmed:${MUSIC})$`),
		missing: (turn) => {
			const left = [FIRST, SECOND, THIRD].filter((id) => clip(turn.project, id));
			return left.length === 1 && left[0] === SECOND ? null : `${left.length} of the three clips are left${left.includes(SECOND) ? "" : ", without the second"}`;
		},
	})),
	{
		id: "only-the-first",
		request: "Remove every video clip except the first one",
		project: promo(),
		tools: ["editor_edit_clip"],
		allow: new RegExp(`^(removed:(${SECOND}|${THIRD})|moved:${THIRD}|trimmed:${MUSIC})$`),
		missing: (turn) => {
			const left = [FIRST, SECOND, THIRD].filter((id) => clip(turn.project, id));
			return left.length === 1 && left[0] === FIRST ? null : `${left.length} of the three clips are left${left.includes(FIRST) ? "" : ", without the first"}`;
		},
	},
	{
		id: "delete-and-red",
		request: "Delete the second video clip and make the title red",
		project: promo(),
		tools: ["editor_edit_clip", "editor_set_text"],
		allow: new RegExp(`^(removed:${SECOND}|moved:${THIRD}|trimmed:${MUSIC}|color:${TITLE})$`),
		missing: (turn) => {
			const gaps = [clip(turn.project, SECOND) ? "the second clip is still there" : "", isRed(clip(turn.project, TITLE)?.props?.color) ? "" : "the title is not red"].filter(Boolean);
			return gaps.length ? gaps.join(" and ") : null;
		},
	},
];

const edit = (args: Record<string, unknown>) => ({ tool: "editor_edit_clip", args });

/**
 * What a turn hangs on after a step: whether the model sees that something is
 * left to do. The right first step is given, and it is asked only that.
 */
export const NEXT_CASES: Array<{ id: string; request: string; lang?: string; project: SimProject; first: { tool: string; args: Record<string, unknown> }; more: boolean }> = [
	{ id: "after-delete", request: "Delete the second clip and close the gap", project: promo(), first: edit({ op: "rippleDelete", clipId: SECOND }), more: false },
	{ id: "after-hi-delete", lang: "hi", request: "दूसरी वीडियो क्लिप हटा दो", project: promo(), first: edit({ op: "rippleDelete", clipId: SECOND }), more: false },
	{ id: "after-split", request: "Split the first clip at 2 seconds", project: promo(), first: edit({ op: "split", clipId: FIRST, time: 2 }), more: false },
	{ id: "after-add-text", request: 'Add a text that says "Grand opening Saturday"', project: promo(), first: { tool: "editor_add_text", args: { text: "Grand opening Saturday" } }, more: false },
	{ id: "after-both", request: "Delete the first and the third video clip", project: promo(), first: edit({ op: "delete", clipIds: [FIRST, THIRD] }), more: false },
	{ id: "after-translate", request: "Translate the title into Spanish", project: promo(), first: { tool: "translate", args: { clipIds: [TITLE], target: "es" } }, more: false },
	{ id: "after-one-of-two", request: "Delete the first and the third video clip", project: promo(), first: edit({ op: "rippleDelete", clipId: FIRST }), more: true },
	{ id: "after-one-of-the-rest", request: "Remove every video clip except the first one", project: promo(), first: edit({ op: "rippleDelete", clipId: SECOND }), more: true },
	{ id: "after-half", request: "Delete the second video clip and make the title red", project: promo(), first: edit({ op: "rippleDelete", clipId: SECOND }), more: true },
];

export function judge(test: DirectorCase, turn: TurnResult): Verdict {
	const first = turn.calls.find((c) => c.tool !== "editor_state" && c.tool !== "editor_get_clip")?.tool ?? null;
	const toolRight = test.tools === null ? turn.calls.length === 0 : first !== null && test.tools.includes(first);
	const extra = turn.calls.flatMap((c) => (c.ok ? c.changes : [])).filter((code) => !test.allow.test(code));
	const missing = test.missing(turn);
	const why = [
		missing ?? "",
		extra.length ? `it also did something nobody asked for (${[...new Set(extra)].join(", ")})` : "",
	].filter(Boolean).join("; ");
	return { ok: !missing && extra.length === 0, toolRight, why };
}

/**
 * Messages none of the app's word rules can read, so a model decides what kind
 * of work they are (lib/ai-director/intent.ts).
 */
export const INTENT_CASES: Array<{ id: string; request: string; right: string[]; files?: boolean }> = [
	{ id: "tighten-intro", request: "My intro drags, tighten it up", right: ["edit"] },
	{ id: "pricing-narrated", request: "I need something for our pricing page, about 45 seconds, narrated", right: ["slideshow", "broll_vo"] },
	{ id: "out-tomorrow", request: "Get this out on TikTok tomorrow morning", right: ["publish"] },
	{ id: "webinar-shorts", request: "Turn yesterday's webinar into a handful of short ones", right: ["clip"], files: true },
	{ id: "person-reading", request: "I want a person on screen reading my script", right: ["talking_avatar"] },
	{ id: "logo-corner", request: "Put the logo in the corner", right: ["edit"] },
	{ id: "account-setup", request: "Walk people through setting up their account", right: ["screen_steps", "slideshow"] },
	{ id: "where-pricing", request: "The bit where he talks about pricing, where was that again", right: ["find"], files: true },
	{ id: "footage-voice", request: "Shots of the workshop with me talking over them", right: ["broll_vo"] },
	{ id: "es-bigger-text", request: "Quiero que el texto del principio sea más grande", right: ["edit"] },
	{ id: "fr-cut-end", request: "Ce morceau est trop long, coupe la fin", right: ["edit"] },
	{ id: "ja-yellow", request: "字幕の色を黄色にして", right: ["edit"] },
	{ id: "hi-best-parts", request: "मेरे वीडियो से सबसे अच्छे हिस्से निकालो", right: ["clip"], files: true },
	{ id: "hi-friday", request: "इसे शुक्रवार शाम 6 बजे इंस्टाग्राम पर डालो", right: ["publish"] },
];

/** Changes to a storyboard, asked for in words (lib/ai-director/storyboard-flow.ts). */
export const PATCH_PLAN: Array<Record<string, unknown>> = [
	{ format: "title", title: "Browsers win", lines: ["Three reasons"] },
	{ format: "quote", title: "A creator", lines: ["It just renders."] },
	{ format: "stat", title: "Cost per render", lines: ["In the tab"], stat: "$0" },
	{ format: "bullets", title: "What you get", lines: ["Captions", "Templates", "Export"] },
	{ format: "cta", title: "Try it", lines: ["Free today"] },
];

type Slide = { format?: string; title?: string; lines?: string[]; stat?: string };
const named = (slides: Slide[], title: string) => slides.findIndex((s) => plain(s.title) === plain(title));

export interface PatchCase {
	id: string;
	request: string;
	/** Null when the storyboard is as asked, else what is wrong with it. */
	missing: (after: Slide[]) => string | null;
}

export const PATCH_CASES: PatchCase[] = [
	{
		id: "reorder-and-drop",
		request: "Move the stat slide to the front and drop the quote",
		missing: (after) => {
			if (named(after, "A creator") >= 0) return "the quote is still there";
			return named(after, "Cost per render") === 0 ? null : "the stat slide is not first";
		},
	},
	{
		id: "rewrite-cta",
		request: 'Change the last slide to say "Start free today, no card needed"',
		missing: (after) => {
			const last = after.at(-1);
			return after.length === 5 && /start free today/i.test(`${last?.title} ${last?.lines?.join(" ")}`) && /no card/i.test(`${last?.title} ${last?.lines?.join(" ")}`) ? null : `the last slide says "${last?.title}: ${last?.lines?.join(" / ")}"`;
		},
	},
	{
		id: "add-slide",
		request: "Add a slide about privacy after the quote: your footage never leaves your computer",
		missing: (after) => {
			const at = after.findIndex((s) => /privacy|footage|computer|private/i.test(`${s.title} ${s.lines?.join(" ")}`));
			if (at < 0) return "no privacy slide was added";
			return at === 2 && after.length === 6 ? null : `it is slide ${at + 1} of ${after.length}`;
		},
	},
	{
		id: "remove-one",
		request: "Take out the slide with the list of features",
		missing: (after) => (after.length === 4 && named(after, "What you get") < 0 ? null : `${after.length} slides are left`),
	},
];

const titles = (slides: Slide[]) => slides.map((s) => s.title).join(", ");
const orderIs = (...want: number[]) => (after: Slide[]) => {
	const right = want.map((n) => PATCH_PLAN[n - 1]) as Slide[];
	return titles(after) === titles(right) ? null : `the slides are ${titles(after)}`;
};

/** Changes of several steps, where an early step moves the slides that the later ones name. Asked only when the plan names `steps`. */
export const STEP_PATCHES: PatchCase[] = [
	{ id: "drop-two-slides", request: "Delete the second and the fourth slide", missing: orderIs(1, 3, 5) },
	{ id: "swap-slides", request: "Swap the quote and the features slide", missing: orderIs(1, 4, 3, 2, 5) },
	{
		id: "drop-and-rewrite",
		request: 'Remove the quote and change the title of the stat slide to "What a render costs"',
		missing: (after) => {
			if (after.length !== 4 || named(after, "A creator") >= 0) return `the slides are ${titles(after)}`;
			return named(after, "What a render costs") === 1 && after[1].format === "stat" ? null : `the slides are ${titles(after)}`;
		},
	},
];

/** What a change to the storyboard left undone, in the app's own hands. */
export function patchMissing(test: PatchCase, patch: Patch): string | null {
	return test.missing(applyPatch(PATCH_PLAN as unknown as SlidePlanItem[], patch).slides as unknown as Slide[]);
}
