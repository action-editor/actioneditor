/**
 * Stands in for lib/ai-director/run-mcp-tool.ts while models are compared: a
 * small editor held in memory. It answers the calls a model makes the way the
 * real tools do (same results, same refusals), and writes each one down with
 * what it changed. Nothing leaves the page, so no account, file or post can be
 * touched, and every model starts each case from the same project.
 */

import { guestToolSchemaText } from "@/lib/ai-director/guest-tools";
import type { McpToolRun, RunDirectorToolOptions } from "@/lib/ai-director/run-mcp-tool";
import { languageCode } from "@/lib/ai-director/translate-request";
import { savedStateFields } from "@/lib/template/sync";

export type { McpToolRun, RunDirectorToolOptions };

export type SimKind = "media" | "text" | "svg" | "shape" | "caption";

export interface SimClip {
	id: string;
	kind: SimKind;
	start: number;
	duration: number;
	text?: string;
	/** Set by an edit. The real state does not print these either. */
	props?: Record<string, unknown>;
}

export interface SimTrack {
	id: string;
	type: string;
	clips: SimClip[];
}

export interface SimProject {
	name: string;
	width: number;
	height: number;
	tracks: SimTrack[];
}

export interface SimCall {
	tool: string;
	args: Record<string, unknown>;
	ok: boolean;
	/** The refusal, when it was refused. */
	error?: string;
	/** What the call changed, as short codes: "text:<clip id>", "removed:<clip id>", "size". */
	changes: string[];
}

type Args = Record<string, unknown>;

let project: SimProject = emptyProject();
let files: Array<{ fileId: string; name: string }> = [];
let calls: SimCall[] = [];
let made: { templateId: string; points: string[]; title: string } | null = null;
let nextId = 1;

export function emptyProject(): SimProject {
	return { name: "Untitled", width: 1080, height: 1920, tracks: [] };
}

/** Set the stage for one case. */
export function startCase(start: SimProject, listed: Array<{ fileId: string; name: string }>): void {
	project = structuredClone(start);
	files = [...listed];
	calls = [];
	made = null;
	ideas = [];
	nextId = 1;
}

/** Clip ideas found in this turn. */
let ideas: Array<{ title: string; startSec: number; endSec: number }> = [];

/** Tools that only read. Calling one is not an edit nobody asked for. */
const READS = /(^|_)(list|get|search|status|state|find|browse)(_|$)/;

/** What a clip has anyway: setting it again changes nothing to see. */
const NEUTRAL: Args = { opacity: 1, blendMode: "normal", blendOpacity: 1, rotation: 0, rotateX: 0, rotateY: 0, rotateZ: 0, perspective: 0, emphasis: "none", zoomScale: 1 };

/** The properties that make a difference on this clip. */
function felt(clip: SimClip, props: Args, names: string[]): string[] {
	const will = (name: string) => props[name] ?? clip.props?.[name] ?? NEUTRAL[name];
	return names.filter((name) => {
		if (/^emphasis./.test(name) && will("emphasis") === "none") return false;
		if (/^focus/.test(name) && will("zoomScale") === 1) return false;
		return props[name] !== (clip.props?.[name] ?? NEUTRAL[name]);
	});
}

export function takeCase(): { calls: SimCall[]; project: SimProject } {
	return { calls: structuredClone(calls), project: structuredClone(project) };
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const numOr = (value: unknown, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const newId = (kind: string): string => `${kind}-17667400${String(nextId).padStart(5, "0")}-n${(nextId++ * 7919).toString(36)}q`;

function clipsOf(): Array<{ track: SimTrack; clip: SimClip }> {
	return project.tracks.flatMap((track) => track.clips.map((clip) => ({ track, clip })));
}

function find(id: unknown): { track: SimTrack; clip: SimClip } {
	const clipId = str(id);
	const hit = clipsOf().find((row) => row.clip.id === clipId);
	if (!hit) throw new Error(`No clip "${clipId}" on the timeline. Call editor_state to list them.`);
	return hit;
}

function trackFor(type: string, trackId?: unknown): SimTrack {
	const named = str(trackId);
	const hit = named ? project.tracks.find((t) => t.id === named) : project.tracks.find((t) => t.type === type);
	if (hit) return hit;
	const track: SimTrack = { id: newId("track"), type, clips: [] };
	// Text and graphics go in front, sound at the back, as the editor stacks them.
	if (type === "audio") project.tracks.push(track);
	else project.tracks.unshift(track);
	return track;
}

function add(type: string, kind: SimKind, args: Args, fields: Partial<SimClip>): { track: SimTrack; clip: SimClip } {
	const track = trackFor(type, args.trackId);
	const clip: SimClip = {
		id: newId(kind === "media" ? "clip" : kind),
		kind,
		start: Math.max(0, numOr(args.start, 0)),
		duration: Math.max(0.1, numOr(args.duration, 5)),
		...fields,
	};
	track.clips.push(clip);
	return { track, clip };
}

function lengthOf(p: SimProject): number {
	return Math.max(0, ...p.tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration)));
}

/** The answer of `editor_state` (services/mcp-editor-ops/lifecycle.ts), field for field. */
function state(): Record<string, unknown> {
	const print = (c: SimClip) => ({
		id: c.id,
		kind: c.kind,
		start: c.start,
		duration: c.duration,
		...(c.text !== undefined ? { text: c.text.slice(0, 40) } : {}),
	});
	const tracks = project.tracks.map((t, index) => ({
		id: t.id,
		type: t.type,
		index,
		hidden: false,
		clips: [...t.clips].sort((a, b) => a.start - b.start).map(print),
	}));
	const count = (type: string) => project.tracks.filter((t) => t.type === type).flatMap((t) => t.clips.filter((c) => c.kind === "media")).length;
	const video = count("video");
	const image = count("image");
	const text = clipsOf().filter((row) => row.clip.kind === "text");
	return {
		name: project.name,
		...savedStateFields({ templateId: null, savedVersion: null, unsavedEdits: project.tracks.length > 0 }),
		width: project.width,
		height: project.height,
		duration: lengthOf(project),
		trackCount: tracks.length,
		tracks,
		textClips: text.map(({ clip }) => ({ id: clip.id, start: clip.start, duration: clip.duration, text: clip.text?.slice(0, 40) })),
		subtitleCount: clipsOf().filter((row) => row.clip.kind === "caption").length,
		videoClipCount: video,
		imageClipCount: image,
		mediaItemCount: clipsOf().filter((row) => row.clip.kind === "media").length,
		hasFootage: video + image > 0,
		...(video + image === 0
			? {
					warnings: [
						"No media clips on any video or image track. Footage is missing — call editor_add_media (kind:video or kind:image) and re-check editor_state before save/generate.",
					],
				}
			: {}),
	};
}

const TEXT_STYLE = [
	"fontFamily", "fontSize", "color", "fontWeight", "bold", "italic", "underline", "fontStyle", "textDecoration", "textAlign", "verticalAlign",
	"backgroundColor", "strokeColor", "strokeWidth", "shadowColor", "shadowBlur", "lineHeight", "letterSpacing", "maxWidth",
];

const given = (args: Args, names: readonly string[]): Args => Object.fromEntries(names.filter((n) => args[n] !== undefined && args[n] !== null).map((n) => [n, args[n]]));

const RATIOS: Record<string, [number, number]> = { "9:16": [1080, 1920], "16:9": [1920, 1080], "1:1": [1080, 1080], "4:5": [1080, 1350], "4:3": [1440, 1080], "3:2": [1620, 1080], "2:3": [1080, 1620], "21:9": [2520, 1080] };

const SOUNDS = [
	{ id: "music-upbeat-corporate-01", name: "Bright Morning", category: "music", subcategory: "corporate", mood: ["happy", "bright"], duration: 30, bpm: 118 },
	{ id: "music-pop-upbeat-02", name: "Weekend Drive", category: "music", subcategory: "pop", mood: ["energetic", "happy"], duration: 45, bpm: 124 },
	{ id: "music-lofi-calm-01", name: "Slow Window", category: "music", subcategory: "lofi", mood: ["calm"], duration: 60, bpm: 78 },
	{ id: "sfx-whoosh-short-01", name: "Short Whoosh", category: "sfx", subcategory: "whoosh", mood: [], duration: 0.6 },
];

function svgProblem(markup: string): string | null {
	if (!/<svg[\s>]/i.test(markup)) return "svg must include an <svg …> root.";
	const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
	const bad = doc.querySelector("parsererror");
	if (bad) return `The SVG could not be read: ${(bad.textContent ?? "").replace(/\s+/g, " ").slice(0, 160)}`;
	if (!doc.documentElement.querySelector("path,circle,rect,ellipse,line,polyline,polygon,text,g")) return "The SVG draws nothing.";
	return null;
}

/** One call: its result, and what it changed. Throws what the real tool would refuse with. */
function run(tool: string, args: Args, changed: (code: string) => void): Record<string, unknown> {
	switch (tool) {
		case "editor_state":
			return state();
		case "editor_get_clip": {
			const { track, clip } = find(args.clipId);
			return { ok: true, clip: { ...clip, trackId: track.id, volume: 1, speed: 1 } };
		}
		case "editor_add_text": {
			if (!str(args.text)) throw new Error("text is required");
			const { track, clip } = add("text", "text", args, { text: str(args.text), props: given(args, [...TEXT_STYLE, "x", "y", "scale", "animation"]) });
			changed("added:text");
			return { ok: true, clipId: clip.id, trackId: track.id, start: clip.start, duration: clip.duration };
		}
		case "editor_set_text": {
			const { clip } = find(args.clipId);
			if (clip.kind !== "text") throw new Error(`Clip "${clip.id}" is not a text clip.`);
			const style = given(args, TEXT_STYLE);
			const applied = [...Object.keys(style)];
			if (args.text !== undefined && args.text !== null) {
				if (!str(args.text)) throw new Error("text must not be empty");
				if (str(args.text) !== clip.text) changed(`text:${clip.id}`);
				clip.text = str(args.text);
				applied.unshift("text");
			}
			if (applied.length === 0 && !Array.isArray(args.runs)) throw new Error("editor_set_text needs text or at least one style field.");
			for (const key of Object.keys(style)) changed(`${key === "color" ? "color" : "style"}:${clip.id}`);
			clip.props = { ...clip.props, ...style };
			return { ok: true, clipId: clip.id, applied, text: clip.text, style: clip.props };
		}
		case "editor_set_props": {
			const { clip } = find(args.clipId);
			const { clipId: _id, sessionId: _s, ...props } = args;
			const applied = Object.keys(props).filter((k) => props[k] !== undefined && props[k] !== null);
			if (applied.length === 0) throw new Error("editor_set_props needs at least one property.");
			const real = felt(clip, props, applied);
			clip.props = { ...clip.props, ...given(props, applied) };
			if (real.length) changed(real.some((k) => /^(x|y|align|pipPreset)$/.test(k)) ? `moved:${clip.id}` : `props:${clip.id}`);
			return { ok: true, clipId: clip.id, applied };
		}
		case "editor_animate_text":
		case "editor_set_transition": {
			const { track, clip } = find(args.clipId);
			if (tool === "editor_set_transition" && str(args.nextClipId)) {
				const next = find(args.nextClipId);
				if (next.track.id !== track.id) throw new Error("Both clips of a cross-clip transition must sit on the same track.");
				if (next.clip.id === clip.id) throw new Error("nextClipId must be the clip after clipId.");
				if (next.clip.start < clip.start) throw new Error("nextClipId must come after clipId on the track.");
				const type = str(args.type) || "crossfade";
				clip.props = { ...clip.props, transitionTo: next.clip.id, transitionType: type };
				changed(`transition:${clip.id}`);
				return { ok: true, clipId: clip.id, nextClipId: next.clip.id, type, duration: numOr(args.duration, 1) };
			}
			const entry = str(args.entry) || str(args.preset) || (str(args.type) ? str(args.type) : "");
			const exit = str(args.exit);
			if (!entry && !exit) throw new Error("Pass entry or exit, or nextClipId and type for a transition between two clips.");
			clip.props = { ...clip.props, ...(entry ? { entry } : {}), ...(exit ? { exit } : {}) };
			changed(`anim:${clip.id}`);
			return { ok: true, clipId: clip.id, kind: clip.kind, entry: entry || null, exit: exit || null };
		}
		case "editor_set_speed": {
			const { clip } = find(args.clipId);
			const speed = numOr(args.speed, 1);
			if (speed < 0.1 || speed > 20) throw new Error("speed must be between 0.1 and 20.");
			clip.duration = Number((clip.duration / speed).toFixed(3));
			clip.props = { ...clip.props, speed, ...(args.reversed === true ? { reversed: true } : {}) };
			changed(`speed:${clip.id}`);
			return { ok: true, clipId: clip.id, applied: Object.keys(given(args, ["speed", "reversed", "keyframes", "freezeFrames"])), speed, reversed: args.reversed === true, duration: clip.duration };
		}
		case "editor_set_audio": {
			const { clip } = find(args.clipId);
			const applied = Object.keys(given(args, ["volume", "pan", "fadeIn", "fadeOut", "effects", "ducking", "volumeAutomation"]));
			if (applied.length === 0) throw new Error("editor_set_audio needs at least one setting.");
			clip.props = { ...clip.props, ...given(args, applied) };
			changed(`${applied.includes("volume") ? "volume" : "audio"}:${clip.id}`);
			return { ok: true, clipId: clip.id, applied, volume: numOr(clip.props?.volume, 1), pan: numOr(clip.props?.pan, 0) };
		}
		case "editor_edit_clip":
			return editClip(args, changed);
		case "editor_set_project": {
			const op = str(args.op);
			if (op === "rename") {
				if (!str(args.name)) throw new Error("rename needs name");
				project.name = str(args.name);
				changed("renamed");
				return { ok: true, op, name: project.name };
			}
			if (op !== "updateSettings") throw new Error(`editor_set_project ${op || "without op"} needs more fields.`);
			const byShape = { portrait: "9:16", landscape: "16:9", square: "1:1" }[str(args.orientation)] ?? "";
			const size = RATIOS[str(args.ratio) || byShape];
			const width = numOr(args.width, size?.[0] ?? project.width);
			const height = numOr(args.height, size?.[1] ?? project.height);
			if (width !== project.width || height !== project.height) changed("size");
			project.width = width;
			project.height = height;
			return { ok: true, op, width, height, ratio: str(args.ratio) || byShape || undefined };
		}
		case "editor_set_crop": {
			const { clip } = find(args.clipId);
			clip.props = { ...clip.props, crop: true };
			changed(`crop:${clip.id}`);
			return { ok: true, clipId: clip.id };
		}
		case "editor_add_sound": {
			if (str(args.op) === "list") {
				const said = [str(args.search), str(args.subcategory), ...(Array.isArray(args.mood) ? args.mood.map(str) : [str(args.mood)])].join(" ").toLowerCase();
				const matches = SOUNDS.filter((s) => (!str(args.category) || s.category === str(args.category)) && (!said.trim() || s.category === "music" || said.includes(s.subcategory)));
				return { ok: true, op: "list", count: matches.length, sounds: matches, truncated: false, nextStep: "Insert one with op:'add' and its soundId." };
			}
			// As the tool itself: one that names no id takes the sound that fits what it says of it (mcp-editor-ops/sound-choice.ts).
			const kinds = [args.subcategory, args.mood, args.search].flat().map((one) => str(one).toLowerCase()).filter(Boolean);
			const sound = str(args.soundId)
				? SOUNDS.find((s) => s.id === str(args.soundId))
				: SOUNDS.filter((s) => !str(args.category) || s.category === str(args.category)).find((s) => !kinds.length || kinds.some((kind) => s.id.includes(kind) || s.mood.includes(kind)));
			if (!sound) throw new Error(str(args.soundId) ? `No sound "${str(args.soundId)}" in the catalog. Call op:'list' first.` : "editor_add_sound add requires soundId, or what kind of sound it is: category, subcategory, mood, search.");
			const { track, clip } = add("audio", "media", { ...args, duration: numOr(args.duration, sound.duration) }, { props: { sound: sound.id, volume: numOr(args.volume, 1) } });
			changed(`added:sound:${sound.id}`);
			return { ok: true, op: "add", clipId: clip.id, trackId: track.id, soundId: sound.id, duration: clip.duration };
		}
		case "editor_add_voiceover": {
			const script = str(args.script);
			if (!script) throw new Error("script is required");
			const words = script.split(/\s+/).filter(Boolean).length;
			const duration = Number((words / 2.6).toFixed(1));
			const { track, clip } = add("audio", "media", { start: args.start, duration }, { props: { script } });
			if (args.captions !== false) add("captions", "caption", { start: args.start, duration }, { text: script });
			changed("added:voiceover");
			return { ok: true, clipId: clip.id, trackId: track.id, voiceId: str(args.voiceId) || "af_heart", durationSec: duration, words, captionsAdded: args.captions !== false };
		}
		case "editor_make_slideshow": {
			const points = Array.isArray(args.points) ? args.points.map(str).filter(Boolean) : [];
			if (!str(args.title) || points.length === 0) throw new Error("A slideshow needs a title and at least one point.");
			made = { templateId: `local_${newId("t").slice(2)}`, points, title: str(args.title) };
			changed("made:slideshow");
			return {
				ok: true, templateId: made.templateId, name: made.title, ratio: str(args.ratio) || "9:16", slides: points.length + 1,
				durationSec: (points.length + 1) * 4, savedTo: "this device",
				nextStep: { tool: "editor_open", args: { templateId: made.templateId }, label: "Open the new slideshow in the editor." },
			};
		}
		case "editor_open": {
			const templateId = str(args.templateId);
			if (!made || made.templateId !== templateId) throw new Error(`No saved template "${templateId}" in this browser.`);
			project = emptyProject();
			project.name = made.title;
			[made.title, ...made.points].forEach((text, i) => {
				add("text", "text", { start: i * 4, duration: 4 }, { text });
			});
			changed("opened");
			return { ok: true, templateId, name: made.title, opened: true };
		}
		case "editor_add_svg": {
			const problem = svgProblem(str(args.svg));
			if (problem) throw new Error(problem);
			const { track, clip } = add("graphics", "svg", args, { props: given(args, ["svg", "x", "y", "scale", "animation"]) });
			changed("added:svg");
			return { ok: true, clipId: clip.id, trackId: track.id, start: clip.start, duration: clip.duration, animation: str(args.animation) || "none" };
		}
		case "editor_add_shape": {
			if (!str(args.shape) && !str(args.emoji)) throw new Error("editor_add_shape needs shape or emoji.");
			const { track, clip } = add("graphics", "shape", args, { props: given(args, ["shape", "emoji", "x", "y", "fill"]) });
			changed("added:shape");
			return { ok: true, clipId: clip.id, trackId: track.id };
		}
		case "editor_captions_from_audio": {
			const { track, clip } = find(args.clipId);
			if (clip.kind !== "media" || !["video", "audio"].includes(track.type)) throw new Error(`Clip "${clip.id}" has no sound to transcribe.`);
			add("captions", "caption", { start: clip.start, duration: clip.duration }, { text: "Hi, I'm Dana, and I bake two hundred loaves a day." });
			changed("captions");
			return { ok: true, clipId: clip.id, captionsAdded: 14, language: "en" };
		}
		case "editor_add_captions": {
			const words = Array.isArray(args.words) ? args.words.length : 0;
			if (!words && !str(args.text)) throw new Error("Pass words with timings, or text.");
			add("captions", "caption", args, { text: str(args.text) || "…" });
			changed("captions:typed");
			return { ok: true, captionsAdded: Math.max(1, words) };
		}
		case "editor_export_video":
			changed("exported");
			return { ok: true, url: "local://export-1.mp4", format: str(args.format) || "mp4", quality: str(args.quality) || "project", durationSec: lengthOf(project), note: "Exported. It is in your downloads." };
		case "generate_social_meta":
			changed("social");
			return {
				ok: true,
				platforms: (Array.isArray(args.platforms) && args.platforms.length ? args.platforms : ["tiktok"]).map((p) => ({
					platform: str(p),
					title: "Two hundred loaves before sunrise",
					description: "Dana bakes two hundred loaves a day, and she starts at three in the morning. Would you?",
					tags: ["bakery", "sourdough", "smallbusiness"],
				})),
			};
		case "clip_generate_ideas": {
			const fileId = str(args.fileId);
			const file = files.find((f) => f.fileId === fileId);
			if (!file) throw new Error(`No file "${fileId}" on This computer.`);
			changed(`clips:${fileId}`);
			ideas = [
				{ title: "The mistake that cost us a year", startSec: 62, endSec: 96 },
				{ title: "Why we open at three", startSec: 241, endSec: 275 },
				{ title: "One loaf, one rule", startSec: 410, endSec: 448 },
			];
			return { ok: true, fileId, name: file.name, count: ideas.length, ideas };
		}
		// Word for word what lib/ai-director/guest-tools.ts answers.
		case "clip_list_ideas": {
			const fileId = str(args.fileId);
			if (!fileId) throw new Error("fileId is required");
			if (!files.some((f) => f.fileId === fileId)) throw new Error("No such file on this computer.");
			return { fileId, clips: ideas, note: ideas.length ? `${ideas.length} clip ideas.` : "No clip ideas yet: open the file's pipeline and generate them on this device." };
		}
		case "media_understand": {
			const times = Array.isArray(args.canvasTimes) ? args.canvasTimes.filter((t) => typeof t === "number") : [];
			if (times.length === 0 && !str(args.videoUrl) && !str(args.fileId) && !Array.isArray(args.images)) throw new Error("Pass canvasTimes, images, videoUrl or fileId.");
			if (times.length === 0) throw new Error("That video could not be opened.");
			changed("looked");
			const answer = "The title sits over the lower half of the woman's face and hides her mouth.";
			return {
				ok: true,
				mode: str(args.mode) || "describe",
				text: answer,
				structured: { answer, evidence: "White letters cross her chin and lips." },
				frames: times.map((time) => ({ time })),
				where: "browser",
				canvasTimes: times,
				note: answer,
			};
		}
		case "translate": {
			const target = languageCode(args.target);
			if (!target) throw new Error(`target is required: the language to translate into, as a two-letter code such as es.${str(args.target) ? ` "${str(args.target)}" is none.` : ""}`);
			const named = (Array.isArray(args.clipIds) ? args.clipIds : [args.clipIds]).map(str).filter(Boolean);
			if (named.length) {
				const texts = clipsOf().map((row) => row.clip).filter((c) => c.kind === "text").sort((a, b) => a.start - b.start);
				const captions = clipsOf().map((row) => row.clip).filter((c) => c.kind === "caption");
				const names: Record<string, SimClip[]> = { title: texts.slice(0, 1), text: texts, captions, everything: [...texts, ...captions] };
				const clips = named.flatMap((id) => names[id.toLowerCase()] ?? [find(id).clip]);
				const without = clips.find((c) => c.text === undefined);
				if (without) throw new Error(`Clip "${without.id}" holds no words to translate.`);
				if (!clips.length) throw new Error(`There is no ${named.join(" or ")} on the timeline.`);
				for (const clip of new Set(clips)) {
					clip.text = inLanguage(clip.text ?? "", target);
					changed(`text:${clip.id}`);
				}
				return { ok: true, note: `Now in ${target}: “${clips[0].text}”.`, target, changed: clips.length };
			}
			const text = str(args.text);
			if (!text) throw new Error("Pass clipIds (words on the timeline) or text.");
			return { text: inLanguage(text, target), target, where: "this browser" };
		}
		case "source_list_files":
			return { ok: true, files: files.map((f) => ({ fileId: f.fileId, name: f.name, provider: "Local" })) };
		case "ai_list_voices":
			return { ok: true, voices: [{ id: "af_heart", language: "en" }, { id: "ef_dora", language: "es" }, { id: "hf_alpha", language: "hi" }] };
		default: {
			// Any other tool: it runs, and the case decides whether it was wanted.
			if (args.clipId !== undefined) find(args.clipId);
			if (!READS.test(tool)) changed(`other:${tool}`);
			return { ok: true };
		}
	}
}

const TRANSLATED: Record<string, Record<string, string>> = {
	"Summer sale ends Friday": { es: "La oferta de verano termina el viernes", hi: "समर सेल शुक्रवार को ख़त्म हो रही है", fr: "Les soldes d'été se terminent vendredi" },
};

/** The words in another language, or marked with it when the translation is not listed. */
const inLanguage = (text: string, target: string): string => TRANSLATED[text]?.[target] ?? `[${target}] ${text}`;

/** The ops one call can do to several clips (services/mcp-editor-ops/timeline.ts). */
const SEVERAL = ["delete", "rippleDelete", "setVolume", "setPan"];

function editClip(args: Args, changed: (code: string) => void): Record<string, unknown> {
	const op = str(args.op);
	const named = [...new Set([args.clipId, ...(Array.isArray(args.clipIds) ? args.clipIds : [args.clipIds])].map(str).filter(Boolean))];
	if (named.length > 1 && !["rippleDeleteRange", "paste", "roll", "nest", "copy"].includes(op)) {
		if (!SEVERAL.includes(op)) throw new Error(`editor_edit_clip "${op}" works on one clip at a time: call it once for each, with clipId. In one call for several clips: ${SEVERAL.join(", ")}.`);
		for (const id of named) find(id);
		for (const clipId of named) editClip({ ...args, clipId, clipIds: undefined }, changed);
		return { ok: true, op, clipIds: named };
	}
	if (op === "rippleDeleteRange") {
		const start = numOr(args.start, Number.NaN);
		const end = numOr(args.end, Number.NaN);
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("rippleDeleteRange needs start and end.");
		for (const track of project.tracks) {
			for (const clip of [...track.clips]) {
				const from = clip.start;
				const to = clip.start + clip.duration;
				if (from >= start && to <= end) {
					track.clips = track.clips.filter((c) => c.id !== clip.id);
					changed(`removed:${clip.id}`);
				} else if (from >= end) clip.start = Number((from - (end - start)).toFixed(3));
				else if (from < end && to > start) {
					clip.duration = Number((clip.duration - (Math.min(to, end) - Math.max(from, start))).toFixed(3));
					changed(`trimmed:${clip.id}`);
				}
			}
		}
		return { ok: true, op, start, end };
	}
	if (["paste", "roll", "nest"].includes(op)) {
		changed(`other:edit_clip.${op}`);
		return { ok: true, op };
	}
	const { track, clip } = find(named[0]);
	switch (op) {
		case "delete":
		case "rippleDelete": {
			track.clips = track.clips.filter((c) => c.id !== clip.id);
			if (op === "rippleDelete") for (const c of track.clips) if (c.start > clip.start) c.start = Number((c.start - clip.duration).toFixed(3));
			changed(`removed:${clip.id}`);
			return { ok: true, op, clipId: clip.id, trackId: track.id };
		}
		case "split": {
			const time = numOr(args.time, Number.NaN);
			if (!Number.isFinite(time)) throw new Error("split needs time");
			if (time <= clip.start || time >= clip.start + clip.duration) throw new Error(`${time}s is not inside the clip (${clip.start}s to ${clip.start + clip.duration}s).`);
			const rest: SimClip = { ...clip, id: `${clip.id}-b`, start: time, duration: Number((clip.start + clip.duration - time).toFixed(3)) };
			clip.duration = Number((time - clip.start).toFixed(3));
			track.clips.push(rest);
			changed(`split:${clip.id}@${time}`);
			return { ok: true, op, clipId: clip.id, trackId: track.id, time, clipIds: [clip.id, rest.id] };
		}
		case "move": {
			const time = numOr(args.time, Number.NaN);
			if (!Number.isFinite(time) && !str(args.trackId)) throw new Error("move needs time");
			if (Number.isFinite(time)) clip.start = Math.max(0, time);
			changed(`moved:${clip.id}`);
			return { ok: true, op, clipId: clip.id, start: clip.start };
		}
		case "trim": {
			if (typeof args.inPoint !== "number" && typeof args.outPoint !== "number") throw new Error("trim requires inPoint and/or outPoint");
			// Text and drawings have no source: their in and out are seconds on the timeline.
			const drawn = clip.kind !== "media";
			const from = numOr(args.inPoint, drawn ? clip.start : 0);
			const to = numOr(args.outPoint, drawn ? clip.start + clip.duration : clip.duration);
			if (to > from && drawn) clip.start = from;
			if (to <= from) throw new Error("trim needs an outPoint after inPoint.");
			clip.duration = Number((to - from).toFixed(3));
			changed(`trimmed:${clip.id}`);
			return { ok: true, op, clipId: clip.id, inPoint: from, outPoint: to, duration: clip.duration };
		}
		case "setVolume": {
			clip.props = { ...clip.props, volume: numOr(args.volume, 1) };
			changed(`volume:${clip.id}`);
			return { ok: true, op, clipId: clip.id, volume: clip.props.volume };
		}
		case "duplicate": {
			const copy: SimClip = { ...clip, id: newId("clip"), start: clip.start + clip.duration };
			track.clips.push(copy);
			changed("added:copy");
			return { ok: true, op, clipId: clip.id, newClipId: copy.id };
		}
		default: {
			if (!op) throw new Error("editor_edit_clip needs op.");
			changed(`other:edit_clip.${op}`);
			return { ok: true, op, clipId: clip.id };
		}
	}
}

// ─── The surface of run-mcp-tool.ts ──────────────────────────────────────────

const raw = new WeakMap<McpToolRun, unknown>();

export function rawToolResult(result: McpToolRun): unknown {
	return raw.get(result);
}

/** The limits the Director reads the timeline with for its own notes, which no model asked for. */
const NOTE_READS = new Set([8000, 20000]);

export async function runDirectorMcpTool(tool: string, args: Args = {}, opts: RunDirectorToolOptions = {}): Promise<McpToolRun> {
	if (args.__schema === true) {
		const text = (await guestToolSchemaText(tool)) ?? `No tool named ${tool}.`;
		return { ok: !text.startsWith("No tool named"), summary: text, detail: text };
	}
	const asked = !(tool === "editor_state" && NOTE_READS.has(opts.detailLimit ?? 0));
	const changes: string[] = [];
	try {
		const result = run(tool, structuredClone(args), (code) => {
			if (!changes.includes(code)) changes.push(code);
		});
		if (asked) calls.push({ tool, args: structuredClone(args), ok: true, changes });
		const text = JSON.stringify(result);
		const limit = opts.detailLimit ?? 1200;
		const note = typeof result.note === "string" ? result.note : "";
		const out: McpToolRun = { ok: true, summary: note || `Ran ${tool}.`, detail: `${tool}: ${text.length > limit ? `${text.slice(0, limit)}…` : text}` };
		raw.set(out, result);
		return out;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (asked) calls.push({ tool, args: structuredClone(args), ok: false, error: message, changes });
		const summary = `Couldn't run ${tool}: ${message}`;
		return { ok: false, summary, detail: /required/i.test(summary) ? `${summary} Ask the user for that, then retry.` : summary };
	}
}

export async function invokeDirectorServerTool(tool: string, args: Args): Promise<{ ok: boolean; result?: unknown; error?: string }> {
	const out = await runDirectorMcpTool(tool, args);
	return out.ok ? { ok: true, result: raw.get(out) } : { ok: false, error: out.summary };
}

export function takeUpgradeNotice(): null {
	return null;
}

export function browserEditNeeded(tool: string): string {
	return `${tool} runs in this browser on the open video.`;
}

export function pluginToolUnavailable(tool: string): string {
	return `${tool} is a plugin's tool and is not available now.`;
}

export function directorYieldsTool(): boolean {
	return false;
}
