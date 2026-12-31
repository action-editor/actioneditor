/** Pure: the template of an idea's video, as the editor saves one: captions, pictures (on two tracks, so one fades into the next) and voice. */
import { captionFontScaleForCanvas } from "@/lib/caption/chunks";
import { captionMetaKey } from "@/lib/caption/srt";
import { buildCaptionStyleFromSettings, DEFAULT_SUBTITLE_SETTINGS, getColorsFromPreset, groupWordsIntoSubtitles } from "@/lib/caption/subtitle-builder";
import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { type IdeaDraft, keptPart, type Own, pictureOf, SLOWEST, type SpokenWord } from "./idea-video";

/** A shot's voice as it was made. `words`: when each is said, from the start of the shot. */
export interface Spoken {
	url: string;
	seconds: number;
	/** Where in the file it starts: after the silence before the first word. */
	from?: number;
	words: SpokenWord[];
}

/** The breath between two shots. */
export const GAP = 0.2;
/** How long one picture takes to give way to the next: the template format's "fadeFast". */
const FADE = 0.5;

/**
 * Pure: how long before each shot begins the fade into it starts; null where there is none. A still can be
 * shown for longer than its line, a clip cannot, so the fade beside a clip lies in the clip's own time. Two
 * clips are cut, and so is a shot too short to fade in and out.
 */
function fades(shots: ReadonlyArray<{ clip: boolean; length: number }>): Array<number | null> {
	return shots.map((shot, i) => {
		const was = shots[i - 1];
		if (!was || (was.clip && shot.clip) || Math.min(was.length, shot.length) < 2 * FADE) return null;
		return was.clip ? FADE : shot.clip ? 0 : FADE / 2;
	});
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** How far a clip that covers the canvas is moved for its chosen part to show, in shares of the canvas (up is positive). */
function moved(own: Own, ratio: IdeaDraft["ratio"]): { offset?: { x: number; y: number } } {
	const { width, height } = keptPart(own, ratio);
	const x = round((0.5 - own.focus) * (1 / width - 1)) || 0;
	const y = round((own.focus - 0.5) * (1 / height - 1)) || 0;
	return x || y ? { offset: { x, y } } : {};
}

export function ideaEdit(draft: IdeaDraft, spoken: readonly Spoken[]): Record<string, unknown> {
	const size = dimensionsForRatio(draft.ratio, "1080p");
	// Every second picture lies over its neighbours and fades, in both directions: the first one is there at once.
	const below: Record<string, unknown>[] = [];
	const above: Record<string, unknown>[] = [];
	const voice: Record<string, unknown>[] = [];
	const words: SpokenWord[] = [];
	let at = 0;
	const shown = draft.shots.map((shot, i) => {
		const own = shot.own?.kind === "clip" ? shot.own : undefined;
		const from = own?.from ?? 0;
		const clip = own ? { url: own.url, seconds: (own.seconds ?? 0) - from } : shot.move === "ai" ? shot.video : undefined;
		return { own, from, clip, length: round(spoken[i].seconds + GAP) };
	});
	const fadeInto = fades(shown.map((s) => ({ clip: Boolean(s.clip), length: s.length })));
	draft.shots.forEach((shot, i) => {
		const said = spoken[i];
		const { own, from, clip, length } = shown[i];
		const start = round(at);
		const before = fadeInto[i] ?? null;
		const next = fadeInto[i + 1] ?? null;
		const fade = i % 2 ? { ...(before === null ? {} : { in: "fadeFast" }), ...(next === null ? {} : { out: "fadeFast" }) } : {};
		(i % 2 ? above : below).push({
			start: round(at - (before ?? 0)),
			length: round(length + (before ?? 0) + (next === null ? 0 : FADE - next)),
			position: "center",
			...(own ? moved(own, draft.ratio) : {}),
			...(clip ? {} : { effect: i % 2 ? "kenBurnsOut" : "kenBurnsIn" }),
			...(Object.keys(fade).length ? { transition: fade } : {}),
			asset: clip
				? { type: "video", src: clip.url, volume: 0, fit: "cover", ...(from ? { trim: round(from) } : {}), ...(clip.seconds < length ? { speed: round(Math.max(SLOWEST, clip.seconds / length)) } : {}) }
				: { type: "image", src: pictureOf(shot)?.url ?? "", fit: "cover" },
		});
		voice.push({ start, length: round(said.seconds), asset: { type: "audio", src: said.url, volume: 1, ...(said.from ? { trim: round(said.from) } : {}) } });
		words.push(...said.words.map((w) => ({ text: w.text, start: round(at + w.start), end: round(at + w.end) })));
		at += length;
	});

	const merge: Array<{ find: string; replace: string }> = [];
	const tracks: Array<{ clips: Record<string, unknown>[] }> = [];
	if (draft.captions && words.length) {
		const scale = captionFontScaleForCanvas(size.height);
		const style = buildCaptionStyleFromSettings({ ...DEFAULT_SUBTITLE_SETTINGS, ...getColorsFromPreset(draft.captions), presetId: draft.captions, animationStyle: "karaoke", fontScale: scale, enabled: true });
		const cues = groupWordsIntoSubtitles(words, 0, "karaoke", style, undefined, undefined, { canvasWidth: size.width });
		const from = cues[0].startTime;
		const to = cues[cues.length - 1].endTime;
		const { align, ...look } = cues[0].captionStyle ?? style;
		tracks.push({
			clips: [
				{
					start: round(from),
					length: round(to - from),
					asset: JSON.parse(JSON.stringify({ type: "rich-caption", src: "{{ CAPTION_SRT_0 }}", ...look, align: { vertical: align?.vertical ?? "bottom", horizontal: align?.horizontal ?? "center" } })),
					// Above the buttons and the caption every app lays over the bottom of a video.
					offset: { x: 0, y: -0.22 },
				},
			],
		});
		merge.push({
			find: captionMetaKey(0, 0),
			replace: JSON.stringify({
				words: cues.flatMap((c) => (c.words ?? []).map((w) => ({ text: w.text, start: round(w.startTime - from), end: round(w.endTime - from) }))),
				cues: cues.map((c) => ({ start: round(c.startTime - from), end: round(c.endTime - from), words: c.words?.length ?? 0 })),
			}),
		});
	}
	tracks.push(...(above.length ? [{ clips: above }] : []), { clips: below }, { clips: voice });
	return { timeline: { background: "#000000", tracks }, output: { format: "mp4", fps: 30, size }, merge };
}
