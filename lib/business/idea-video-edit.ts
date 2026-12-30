/** Pure: the template of an idea's video, as the editor saves one: captions, pictures and voice each on a track of their own. */
import { captionFontScaleForCanvas } from "@/lib/caption/chunks";
import { captionMetaKey } from "@/lib/caption/srt";
import { buildCaptionStyleFromSettings, DEFAULT_SUBTITLE_SETTINGS, getColorsFromPreset, groupWordsIntoSubtitles } from "@/lib/caption/subtitle-builder";
import { dimensionsForRatio } from "@/lib/mcp/video-format";
import type { IdeaDraft, SpokenWord } from "./idea-video";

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
/** The slowest a clip is played to last as long as its line. */
export const SLOWEST = 0.7;

const round = (n: number) => Math.round(n * 1000) / 1000;

export function ideaEdit(draft: IdeaDraft, spoken: readonly Spoken[]): Record<string, unknown> {
	const size = dimensionsForRatio(draft.ratio, "1080p");
	const pictures: Record<string, unknown>[] = [];
	const voice: Record<string, unknown>[] = [];
	const words: SpokenWord[] = [];
	let at = 0;
	draft.shots.forEach((shot, i) => {
		const said = spoken[i];
		const length = round(said.seconds + GAP);
		const start = round(at);
		const clip = shot.move === "ai" ? shot.video : undefined;
		pictures.push({
			start,
			length,
			position: "center",
			...(clip ? {} : { effect: i % 2 ? "kenBurnsOut" : "kenBurnsIn" }),
			asset: clip
				? { type: "video", src: clip.url, volume: 0, fit: "cover", ...(clip.seconds < length ? { speed: round(Math.max(SLOWEST, clip.seconds / length)) } : {}) }
				: { type: "image", src: shot.image?.url ?? "", fit: "cover" },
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
	tracks.push({ clips: pictures }, { clips: voice });
	return { timeline: { background: "#000000", tracks }, output: { format: "mp4", fps: 30, size }, merge };
}
