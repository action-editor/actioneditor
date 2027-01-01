/**
 * The video of one idea of a plan: a script in shots of about five seconds, a picture for each, the settings
 * and the post's text. Claude writes the first version (idea-video-ask.ts), the plan's people edit it, and
 * the editor makes the video from it (packages/actioneditor-editor/editor/idea-video).
 */
import { cutText } from "@/lib/util/cut-text";

export const LENGTHS = [15, 30, 60] as const;
export type Length = (typeof LENGTHS)[number];
export const RATIOS = ["9:16", "1:1", "16:9"] as const;
export type Ratio = (typeof RATIOS)[number];
/** `ai`: the picture is made to move by a video model; `camera`: a slow zoom, which takes no GPU time. */
export type Move = "ai" | "camera";

export const SHOT_SECONDS = 5;
export const shotsFor = (length: Length): number => length / SHOT_SECONDS;
const MAX_SHOTS = 16;
export const MAX_CAPTION = 2200;

/** A photo or clip of the person's own that a shot shows in place of a drawn picture. */
export interface Own {
	kind: "photo" | "clip";
	url: string;
	name: string;
	width: number;
	height: number;
	/** Of a clip: how long it is, and the second it starts at. */
	seconds?: number;
	from?: number;
	/** Which part shows of a file wider or taller than the video: 0 its left or top edge, 1 its right or bottom one. */
	focus: number;
	/** Of a photo: the part that shows, as a picture of the video's shape, and what it was cut from. */
	cut?: { url: string; of: string };
}

export interface Shot {
	/** What the voice says. */
	line: string;
	/** What the picture shows. */
	prompt: string;
	/** What moves in it. */
	motion: string;
	move: Move;
	/** The picture, and what it was made from: another prompt or shape makes it another picture. */
	image?: { url: string; of: string };
	/** The clip, and the picture and motion it was made from. */
	video?: { url: string; of: string; seconds: number };
	/** Shown in place of `image`, which is kept for when it is taken off again. */
	own?: Own;
	/** Its line tells of a certain real thing of the business, which no drawn picture shows: the person is asked for a photo or clip of it. */
	real?: true;
}

export interface IdeaDraft {
	length: Length;
	ratio: Ratio;
	/** "" until one is picked: the usual voice. */
	voice: string;
	/** A caption preset (lib/caption/subtitle-builder.ts), or "" for no captions. */
	captions: string;
	shots: Shot[];
	post: { title: string; caption: string; hashtags: string[] };
	/** The template last made from it. */
	templateId?: string;
}

/** What Claude writes: a draft without the person's settings. */
export type Script = Pick<IdeaDraft, "shots" | "post">;

const words = (value: unknown, max: number): string => (typeof value === "string" ? cutText(value.replace(/\s+/g, " ").trim(), max) : "");
const lines = (value: unknown, max: number): string => (typeof value === "string" ? cutText(value.replace(/\r/g, "").trim(), max) : "");
const web = (value: unknown): string => (typeof value === "string" && value.length <= 2000 && /^https?:\/\//.test(value) ? value : "");
const oneOf = <T>(all: readonly T[], value: unknown, usual: T): T => all.find((x) => x === value) ?? usual;
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

export const tagsIn = (value: unknown): string[] => {
	const all = (Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : []).map((t) => words(t, 60).replace(/^#+/, "").replace(/\s+/g, ""));
	return [...new Set(all.filter(Boolean))].slice(0, 15);
};

function ownIn(value: unknown): Own | undefined {
	const o = record(value);
	const cut = record(o.cut);
	const [width, height, seconds, from, focus] = [o.width, o.height, o.seconds, o.from, o.focus].map(Number);
	if ((o.kind !== "photo" && o.kind !== "clip") || !web(o.url) || !(width > 0 && width < 100_000) || !(height > 0 && height < 100_000)) return undefined;
	if (o.kind === "clip" && !(seconds > 0 && seconds < 1_000_000)) return undefined;
	return {
		kind: o.kind,
		url: web(o.url),
		name: words(o.name, 200),
		width,
		height,
		focus: focus >= 0 && focus <= 1 ? focus : 0.5,
		...(o.kind === "clip" ? { seconds, from: from > 0 && from < seconds ? from : 0 } : {}),
		...(o.kind === "photo" && web(cut.url) ? { cut: { url: web(cut.url), of: cutText(String(cut.of ?? ""), 2200) } } : {}),
	};
}

function shotIn(value: unknown): Shot {
	const s = record(value);
	const image = record(s.image);
	const video = record(s.video);
	const seconds = Number(video.seconds);
	const own = ownIn(s.own);
	return {
		line: words(s.line, 400),
		prompt: words(s.prompt, 800),
		motion: words(s.motion, 300),
		move: s.move === "ai" ? "ai" : "camera",
		...(web(image.url) ? { image: { url: web(image.url), of: cutText(String(image.of ?? ""), 900) } } : {}),
		...(web(video.url) && seconds > 0 && seconds < 120 ? { video: { url: web(video.url), of: cutText(String(video.of ?? ""), 3000), seconds } } : {}),
		...(own ? { own } : {}),
		...(s.real === true ? { real: true } : {}),
	};
}

/** Pure: a draft out of anything, or null when it has nothing to say. */
export function readDraft(value: unknown): IdeaDraft | null {
	const d = record(value);
	const post = record(d.post);
	const shots = (Array.isArray(d.shots) ? d.shots : []).slice(0, MAX_SHOTS).map(shotIn).filter((s) => s.line || s.prompt);
	if (!shots.some((s) => s.line)) return null;
	return {
		length: oneOf(LENGTHS, d.length, 30),
		ratio: oneOf(RATIOS, d.ratio, "9:16"),
		voice: words(d.voice, 200),
		captions: d.captions === undefined ? "default" : words(d.captions, 60),
		shots,
		post: { title: words(post.title, 100), caption: lines(post.caption, MAX_CAPTION), hashtags: tagsIn(post.hashtags) },
		...(typeof d.templateId === "string" && d.templateId ? { templateId: d.templateId.slice(0, 80) } : {}),
	};
}

/** Pure: Claude's script with settings: those of `was` where there is one. The first shot moves, the rest have the camera move. */
export function draftOf(script: Script, length: Length, was?: IdeaDraft | null): IdeaDraft {
	return {
		length,
		ratio: was?.ratio ?? "9:16",
		voice: was?.voice ?? "",
		captions: was?.captions ?? "default",
		shots: script.shots.map((s, i) => ({ ...s, move: i === 0 ? "ai" : "camera" })),
		post: script.post,
	};
}

const shapeOf = (ratio: Ratio): number => {
	const [w, h] = ratio.split(":").map(Number);
	return w / h;
};

/** Pure: the side of a file that is cropped to fill the video, or null when it has the video's shape. */
export function spareSide(own: Pick<Own, "width" | "height">, ratio: Ratio): "x" | "y" | null {
	const is = own.width / own.height / shapeOf(ratio);
	return is > 1.01 ? "x" : is < 0.99 ? "y" : null;
}

/** Pure: the part of a file the video shows, in shares of its width and height. */
export function keptPart(own: Pick<Own, "width" | "height" | "focus">, ratio: Ratio): { x: number; y: number; width: number; height: number } {
	const is = own.width / own.height / shapeOf(ratio);
	return is > 1 ? { x: own.focus * (1 - 1 / is), y: 0, width: 1 / is, height: 1 } : { x: 0, y: own.focus * (1 - is), width: 1, height: is };
}

/** The slowest a clip is played to last as long as its line. */
export const SLOWEST = 0.7;
/** Whether the person's clip, from where it starts, lasts for this many seconds. */
export const clipLasts = (own: Own, seconds: number): boolean => (own.seconds ?? 0) - (own.from ?? 0) >= seconds * SLOWEST;

/** Pure: about how long a voice takes for a line, before it is recorded: 13 words, or 32 Chinese or Japanese characters, in SHOT_SECONDS. */
export function aboutSeconds(line: string): number {
	const signs = (line.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
	const rest = line.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
	return (rest / 13 + signs / 32) * SHOT_SECONDS;
}

/** Pure: how much of a video is drawn by an image model, and so is not what it looks like. */
export function drawnIn(shots: readonly Shot[]): "all" | "some" | "none" {
	const drawn = shots.filter((s) => !s.own).length;
	return drawn === 0 ? "none" : drawn === shots.length ? "all" : "some";
}
const SAYS_SO = /\bAI[- ](made|generated|drawn)\b/i;
/** Pure: whether the post has to be given a note that pictures in it are drawn: its own text does not say so yet. */
export const needsNote = (draft: Pick<IdeaDraft, "shots" | "post">): boolean => drawnIn(draft.shots) !== "none" && !SAYS_SO.test(draft.post.caption);
/** Pure: the post's text with that note at its end, which is never what is cut off. */
export function notedCaption(draft: Pick<IdeaDraft, "shots" | "post">, note: string): string {
	const caption = draft.post.caption.trim();
	if (!needsNote(draft) || caption.includes(note)) return draft.post.caption;
	return [cutText(caption, MAX_CAPTION - note.length - 2), note].filter(Boolean).join("\n\n");
}

/** What the shown part of a photo is cut from: another photo, part or shape makes it another picture. */
export const cutOf = (own: Own, ratio: Ratio): string => `${ratio} ${own.focus} ${own.url}`;
/** The still picture a shot shows: the person's photo, else the drawn one. */
export const pictureOf = (shot: Shot): Shot["image"] => (shot.own ? shot.own.cut : shot.image);

/** What a shot's picture is made from, and its clip. */
export const imageOf = (shot: Shot, ratio: Ratio): string => `${ratio} ${shot.prompt}`;
export const videoOf = (shot: Shot): string => `${pictureOf(shot)?.url ?? ""} ${shot.motion}`;
export const hasImage = (shot: Shot, ratio: Ratio): boolean => (shot.own ? shot.own.kind === "clip" || shot.own.cut?.of === cutOf(shot.own, ratio) : shot.image?.of === imageOf(shot, ratio));
export const hasVideo = (shot: Shot, ratio: Ratio): boolean => shot.own?.kind === "clip" || shot.move === "camera" || (hasImage(shot, ratio) && shot.video?.of === videoOf(shot));

/** GPU seconds of a picture and of a five-second clip at 480p on the studio Space, and minutes a person waits for each (measured 2026-12-05). */
const COST = { image: { gpu: 5, wait: 0.5 }, video: { gpu: 70, wait: 3 } };

/** Pure: what is still to be made, and about what that takes. A photo of the person's own is cropped in the browser, which takes neither. */
export function workLeft(draft: IdeaDraft): { images: number; videos: number; gpuMinutes: number; waitMinutes: number } {
	const images = draft.shots.filter((s) => !s.own && !hasImage(s, draft.ratio)).length;
	const videos = draft.shots.filter((s) => !hasVideo(s, draft.ratio)).length;
	const total = (of: "gpu" | "wait") => images * COST.image[of] + videos * COST.video[of];
	return { images, videos, gpuMinutes: Math.round(total("gpu") / 6) / 10, waitMinutes: Math.ceil(total("wait")) };
}

export interface SpokenWord {
	text: string;
	start: number;
	end: number;
}

/**
 * Pure: when each word of a line is said, from the line alone: a long word takes longer than a short one, and
 * the voice rests at a comma and longer at a full stop. For a browser that has no speech recognition loaded.
 */
export function spokenTimes(line: string, seconds: number, parts: readonly Part[] = []): SpokenWord[] {
	const said = line.split(/\s+/).filter(Boolean);
	if (!said.length || !(seconds > 0)) return [];
	const weight = said.map((w) => Math.max(2, [...w.replace(/[^\p{L}\p{N}]/gu, "")].length) + 1.5);
	const stop = said.map((w, i) => (i === said.length - 1 ? 0 : /[.!?…]["”']?$/.test(w) ? 6 : /[,;:]$/.test(w) ? 3 : 0));
	const fill = (from: number, to: number, start: number, end: number, rest: readonly number[]) => {
		const each = (end - start) / [...weight.slice(from, to), ...rest.slice(from, to)].reduce((a, b) => a + b, 0);
		let at = start;
		return said.slice(from, to).map((text, k) => {
			const begun = at;
			const done = begun + weight[from + k] * each;
			at = done + rest[from + k] * each;
			return { text, start: begun, end: done };
		});
	};
	if (!parts.length) return fill(0, said.length, 0, seconds, stop);
	const none = said.map(() => 0);
	if (parts.length > said.length) return fill(0, said.length, parts[0].start, parts[parts.length - 1].end, stop);
	// Each pause goes between the two words it fits best: near where the line would be by then, and rather at a stop than inside a phrase.
	const whole = weight.reduce((a, b) => a + b, 0);
	const sound = parts.reduce((sum, p) => sum + p.end - p.start, 0);
	let done = 0;
	const due = weight.map((w) => ((done += w) / whole) * sound);
	const dear = stop.map((s) => (s === 6 ? 0 : s === 3 ? 0.25 : 0.8));
	let heard = 0;
	let best: Array<{ cost: number; after: number[] }> = [{ cost: 0, after: [] }];
	for (const [k, p] of parts.slice(0, -1).entries()) {
		heard += p.end - p.start;
		// `best[i]`: the pauses so far, the last of them after word i.
		const next: typeof best = [];
		for (let i = k; i < said.length - (parts.length - 1 - k); i++) {
			let from: (typeof best)[number] | undefined;
			for (let was = k ? k - 1 : 0; was < (k ? i : 1); was++) if (best[was] && (!from || best[was].cost < from.cost)) from = best[was];
			if (from) next[i] = { cost: from.cost + Math.abs(due[i] - heard) + dear[i], after: [...from.after, i + 1] };
		}
		best = next;
	}
	const { after } = best.filter(Boolean).reduce((a, b) => (b.cost < a.cost ? b : a));
	const ends = [...after, said.length];
	return parts.flatMap((p, k) => fill(k ? ends[k - 1] : 0, ends[k], p.start, p.end, none));
}

/** A stretch of a recording with a voice in it. */
export interface Part {
	start: number;
	end: number;
}

/** Where a recording has sound: between silences of a fifth of a second or more. */
export function soundIn(samples: Float32Array, rate: number): Part[] {
	const size = Math.max(1, Math.round(rate / 50));
	const loud: number[] = [];
	for (let i = 0; i < samples.length; i += size) {
		let sum = 0;
		const end = Math.min(samples.length, i + size);
		for (let k = i; k < end; k++) sum += samples[k] * samples[k];
		loud.push(Math.sqrt(sum / (end - i)));
	}
	const floor = loud.reduce((a, b) => Math.max(a, b), 0) * 0.04;
	const parts: Part[] = [];
	if (!(floor > 0)) return parts;
	loud.forEach((level, i) => {
		if (level < floor) return;
		const start = (i * size) / rate;
		const end = Math.min(samples.length, (i + 1) * size) / rate;
		const last = parts[parts.length - 1];
		if (last && start - last.end < 0.2) last.end = end;
		else parts.push({ start, end });
	});
	return parts;
}
