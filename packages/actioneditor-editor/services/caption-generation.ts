/**
 * caption-generation.ts — transcribe timeline audio into caption cues.
 *
 * The AI Gen tab could only caption the one clip that happened to be selected,
 * which made "caption this video" a per-clip chore and left no way to say where
 * the words should come from. This module answers that question explicitly: a
 * source (one clip, one track, or every audible track) is transcribed, and the
 * cues land on a nominated captions track.
 *
 * Cues are `Subtitle` entries in `timeline.subtitles`, not clips — a captions
 * track is only the lane they draw in.
 */

import type {
	CaptionStyle,
	Clip,
	MediaItem,
	Project,
	Subtitle,
	Track,
} from "@actioneditor/core";
import { DeviceRefusedError } from "@/lib/browser-ai/device-refused";
import type { DownloadMode } from "@/lib/browser-ai/download-consent";
import { trackWork } from "@/lib/browser-ai/work-gate";
import { alignScriptToTranscript } from "@/lib/caption/script-align";
import { getEditorHost } from "@/packages/editor-host";
import { phoneRefusedMessage } from "@/lib/device/phone-local-ai";
import { isSpeechModelLoadError, type SpeechLoadReason, speechModelFailure } from "@/lib/speech/model-errors";
import { defaultCaptionFontSize } from "@/lib/mcp/quality-defaults";
import { groupWordsIntoSubtitles } from "@/lib/caption/subtitle-builder";
import { captionStyleForLook } from "@/lib/template/components/caption-look";
import { isLook } from "@/lib/template/components/motion";
import { usePipelineBrandGuideStore } from "../stores/pipeline-brand-guide-store";

type ProjectStore = typeof import("../stores/project-store")["useProjectStore"];

/**
 * Reached lazily so that importing this module — which the unit tests do for the
 * source-picking helpers — does not drag in the editor store.
 */
async function getStore(): Promise<ProjectStore> {
	const mod = await import("../stores/project-store");
	return mod.useProjectStore;
}

/** Where the words come from. */
export type CaptionSource =
	| { kind: "timeline" }
	| { kind: "track"; trackId: string }
	| { kind: "clip"; clipId: string };

export interface CaptionProgress {
	message: string;
	/** 0–100. */
	progress: number;
}

export interface GenerateCaptionsOptions {
	source: CaptionSource;
	/** Captions track the cues land on. The first one, or a new one, when absent. */
	targetTrackId?: string;
	/**
	 * Clear the cues this pass covers before adding its own. Without a `range`
	 * that means every cue on the target track; with one, only the cues that
	 * overlap the window.
	 */
	replace?: boolean;
	/** Restrict the result to this window — how a single cue is regenerated. */
	range?: { start: number; end: number };
	animationStyle?: string;
	/** Carry an existing cue's look onto the new ones instead of the default. */
	captionStyle?: CaptionStyle;
	/** Two-letter code to write the cues in; empty means the language spoken. */
	language?: string;
	onProgress?: (progress: CaptionProgress) => void;
	/**
	 * Whisper's (and a translation model's) first load is a download: "ask"
	 * (the default) shows the question, "never" uses only a model that is here
	 * already (background work).
	 */
	download?: DownloadMode;
	signal?: AbortSignal;
}

export interface GenerateCaptionsResult {
	trackId: string;
	subtitleIds: string[];
	count: number;
	wordCount: number;
	/** Clips that held no decodable audio, by name — worth telling the user about. */
	skipped: string[];
	/**
	 * Set when another language was asked for and the cues were added as
	 * spoken instead: why (the translation model was not downloaded).
	 */
	notTranslated?: string;
}

/** Track types whose clips can carry a voice. */
const AUDIBLE_TRACK_TYPES: ReadonlySet<Track["type"]> = new Set([
	"video",
	"audio",
	"presenter",
]);

interface WordTiming {
	text: string;
	start: number;
	end: number;
}

/** Seconds of audio read either side of a regenerated window. */
const EDGE_PAD = 0.5;

/**
 * Whether a clip is worth sending to speech-to-text.
 *
 * `channels` is only known for media the demuxer inspected, so an unset count
 * counts as "maybe" — offering to caption a clip that turns out to be silent is
 * a wasted click, but hiding the button on footage that does have a voice looks
 * like the feature is missing.
 */
export function clipHasAudio(clip: Clip, media: readonly MediaItem[]): boolean {
	const item = media.find((m) => m.id === clip.mediaId);
	if (!item || item.isPlaceholder) return false;
	if (item.type === "audio") return true;
	if (item.type !== "video") return false;
	return item.metadata?.channels === undefined || item.metadata.channels > 0;
}

/** Whether a track has any clip worth transcribing. */
export function trackHasAudio(
	track: Track,
	media: readonly MediaItem[],
): boolean {
	if (!AUDIBLE_TRACK_TYPES.has(track.type)) return false;
	return track.clips.some((clip) => clipHasAudio(clip, media));
}

export interface CaptionSourceOption {
	/** Stable value for a `<Select>`. */
	value: string;
	label: string;
	source: CaptionSource;
}

/**
 * The sources a caption panel can offer: the whole timeline, then each track
 * that has something to say.
 */
export function listCaptionSources(project: Project): CaptionSourceOption[] {
	const media = project.mediaLibrary.items;
	const tracks = project.timeline.tracks.filter((t) => trackHasAudio(t, media));
	const options: CaptionSourceOption[] = [];
	if (tracks.length > 0) {
		options.push({
			value: "timeline",
			label:
				tracks.length === 1
					? "Entire video"
					: `Entire video (${tracks.length} tracks)`,
			source: { kind: "timeline" },
		});
	}
	for (const track of tracks) {
		options.push({
			value: `track:${track.id}`,
			label: track.name || track.type,
			source: { kind: "track", trackId: track.id },
		});
	}
	return options;
}

/** Turn a source back into a `<Select>` value, so the two stay in step. */
export function captionSourceValue(source: CaptionSource): string {
	if (source.kind === "timeline") return "timeline";
	if (source.kind === "track") return `track:${source.trackId}`;
	return `clip:${source.clipId}`;
}

export function parseCaptionSourceValue(value: string): CaptionSource {
	if (value.startsWith("track:")) {
		return { kind: "track", trackId: value.slice("track:".length) };
	}
	if (value.startsWith("clip:")) {
		return { kind: "clip", clipId: value.slice("clip:".length) };
	}
	return { kind: "timeline" };
}

// ─── Audio extraction ────────────────────────────────────────────────────────

function audioBufferToWav(buffer: AudioBuffer): Blob {
	const sampleRate = buffer.sampleRate;
	const bytesPerSample = 2;
	const dataSize = buffer.length * bytesPerSample;
	const ab = new ArrayBuffer(44 + dataSize);
	const view = new DataView(ab);

	const writeStr = (offset: number, str: string) => {
		for (let i = 0; i < str.length; i++)
			view.setUint8(offset + i, str.charCodeAt(i));
	};

	writeStr(0, "RIFF");
	view.setUint32(4, 36 + dataSize, true);
	writeStr(8, "WAVE");
	writeStr(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * bytesPerSample, true);
	view.setUint16(32, bytesPerSample, true);
	view.setUint16(34, 16, true);
	writeStr(36, "data");
	view.setUint32(40, dataSize, true);

	const channelData = buffer.getChannelData(0);
	let offset = 44;
	for (let i = 0; i < buffer.length; i++) {
		const sample = Math.max(-1, Math.min(1, channelData[i]));
		view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
		offset += 2;
	}

	return new Blob([ab], { type: "audio/wav" });
}

async function mediaBytes(item: MediaItem): Promise<ArrayBuffer | null> {
	if (item.blob) return item.blob.arrayBuffer();
	if (item.fileHandle) {
		const file = await item.fileHandle.getFile();
		return file.arrayBuffer();
	}
	if (item.originalUrl) {
		const res = await fetch(item.originalUrl, { credentials: "omit" });
		if (res.ok) return (await res.blob()).arrayBuffer();
	}
	return null;
}

/**
 * Mono WAV of the part of `item` the clip plays, or of `extract` within it.
 *
 * `extract` is in source seconds after the clip's in-point. Regenerating a
 * single cue only needs a couple of seconds of audio, and transcribing a
 * ten-minute clip to rewrite two words of it is the difference between an
 * instant fix and a coffee break.
 */
/**
 * Words from the Sources transcript of the clip's file, for the timeline
 * window `from..to`, in the shape Whisper returns for that window: seconds
 * past the window's start, at source rate. Null when the file has none.
 */
async function wordsFromLocalTranscript(
	clip: Clip,
	item: MediaItem,
	from: number,
	to: number,
): Promise<WordTiming[] | null> {
	const { findLocalSourceForMedia, localTranscriptWords } = await import("./local-sources");
	const row = await findLocalSourceForMedia(item.id, { name: item.name, size: item.blob?.size ?? null }).catch(
		() => null,
	);
	// Words as they read: each once, in time order, none running on over a pause.
	const { normalizeTranscriptWords } = await import("@/lib/transcript/words");
	const words = normalizeTranscriptWords(localTranscriptWords(row));
	if (!words.length) return null;
	const inPoint = clip.inPoint || 0;
	const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
	// The window's start and end in source seconds.
	const windowStart = inPoint + (from - clip.startTime) * speed;
	const windowEnd = inPoint + (to - clip.startTime) * speed;
	const out: WordTiming[] = [];
	for (const w of words) {
		if (w.end <= windowStart || w.start >= windowEnd) continue;
		out.push({ text: w.text, start: Math.max(0, w.start - windowStart), end: Math.max(0, w.end - windowStart) });
	}
	return out.length ? out : null;
}

async function clipAudioAsWav(
	clip: Clip,
	item: MediaItem,
	extract?: { offset: number; span: number },
): Promise<Blob> {
	const bytes = await mediaBytes(item);
	if (!bytes) throw new Error("no audio data");

	const audioCtx = new AudioContext();
	try {
		const decoded = await audioCtx.decodeAudioData(bytes);
		const inPoint = clip.inPoint || 0;
		const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
		// `duration` is timeline time, which a speed change has already stretched;
		// the span to read out of the source is that time back at source rate.
		const playedSpan = Math.min(
			clip.duration * speed,
			Math.max(0, (clip.outPoint || decoded.duration) - inPoint),
		);
		const offset = Math.max(0, Math.min(extract?.offset ?? 0, playedSpan));
		const sourceSpan = Math.min(
			extract?.span ?? playedSpan,
			playedSpan - offset,
		);

		const sampleRate = decoded.sampleRate;
		const startSample = Math.floor((inPoint + offset) * sampleRate);
		const numSamples = Math.max(
			1,
			Math.min(
				Math.floor(sourceSpan * sampleRate),
				decoded.length - startSample,
			),
		);

		const offlineCtx = new OfflineAudioContext(1, numSamples, sampleRate);
		const trimmed = offlineCtx.createBuffer(1, numSamples, sampleRate);
		const out = trimmed.getChannelData(0);
		const src = decoded.getChannelData(0);
		for (let i = 0; i < numSamples; i++) out[i] = src[startSample + i] || 0;

		const node = offlineCtx.createBufferSource();
		node.buffer = trimmed;
		node.connect(offlineCtx.destination);
		node.start(0);
		return audioBufferToWav(await offlineCtx.startRendering());
	} finally {
		audioCtx.close().catch(() => {});
	}
}

// ─── Source resolution ───────────────────────────────────────────────────────

interface SourceClip {
	clip: Clip;
	media: MediaItem;
	label: string;
}

function resolveSourceClips(
	project: Project,
	source: CaptionSource,
	range?: { start: number; end: number },
): SourceClip[] {
	const media = project.mediaLibrary.items;
	const tracks = project.timeline.tracks;

	let clips: Clip[] = [];
	if (source.kind === "clip") {
		const clip = tracks
			.flatMap((t) => t.clips)
			.find((c) => c.id === source.clipId);
		clips = clip ? [clip] : [];
	} else if (source.kind === "track") {
		clips = tracks.find((t) => t.id === source.trackId)?.clips ?? [];
	} else {
		// Muted tracks are the ones the viewer will not hear, so they are not the
		// ones the captions should be reading from.
		clips = tracks
			.filter((t) => AUDIBLE_TRACK_TYPES.has(t.type) && !t.muted)
			.flatMap((t) => t.clips);
	}

	return clips
		.filter((clip) => clipHasAudio(clip, media))
		.filter(
			(clip) =>
				!range ||
				(clip.startTime < range.end &&
					clip.startTime + clip.duration > range.start),
		)
		.sort((a, b) => a.startTime - b.startTime)
		.map((clip) => {
			const item = media.find((m) => m.id === clip.mediaId) as MediaItem;
			return { clip, media: item, label: item.name || clip.id.slice(0, 8) };
		});
}

// ─── Styling ─────────────────────────────────────────────────────────────────
// Caption size comes from defaultCaptionFontSize (lib/mcp/quality-defaults.ts),
// the same short-side rule the MCP caption tools use: ~48px at 1080p, ~96px at 4K.

/** The look new cues get when nothing existing is being matched. */
export function defaultCaptionStyle(
	project: Project,
	animationStyle: string,
): CaptionStyle {
	const { width, height } = project.settings;
	// Captions follow the Look once the project (or its brand) has one, so the
	// karaoke highlight, plate and face match the motion graphics. A project
	// with no Look keeps the style it always had.
	const brand = usePipelineBrandGuideStore.getState().effective ?? null;
	const projectLook = project.motion?.settings?.look;
	const look = isLook(projectLook) ? projectLook : isLook(brand?.look) ? brand?.look : null;
	const lookStyle = look ? captionStyleForLook(look, brand) : null;
	return {
		font: {
			family: lookStyle?.fontFamily ?? "Open Sans",
			size: defaultCaptionFontSize(width, height),
			color: "#ffffff",
			weight: lookStyle?.fontWeight ?? 700,
			opacity: 1,
		},
		active: {
			font: { color: lookStyle?.highlightColor ?? "#efbf04" },
			stroke: { color: "#000000", width: 0 },
		},
		stroke: { color: "#000000", width: 0, opacity: 1 },
		shadow: { color: "#000000", blur: 4, x: 0, y: 2 },
		background: {
			color: lookStyle?.plateRgb ?? "#000000",
			padding: 10,
			borderRadius: 8,
			opacity: lookStyle?.plateOpacity ?? 0.7,
		},
		animation: {
			style: animationStyle === "word-highlight" ? "karaoke" : animationStyle,
		},
		display: { wordsPerLine: 4, lines: 2 },
		align: { vertical: "bottom" },
	};
}

// ─── Target track ────────────────────────────────────────────────────────────

async function ensureCaptionsTrack(
	store: ProjectStore,
	targetTrackId?: string,
): Promise<string> {
	const state = () => store.getState();
	const tracks = () => state().project.timeline.tracks;

	const named = targetTrackId
		? tracks().find((t) => t.id === targetTrackId && t.type === "captions")
		: undefined;
	if (named) return named.id;

	const existing = tracks().find((t) => t.type === "captions");
	if (existing) return existing.id;

	const before = new Set(tracks().map((t) => t.id));
	const result = await state().addTrack("captions");
	if (!result?.success) throw new Error("Could not add a captions track");
	const created = tracks().find((t) => !before.has(t.id));
	if (!created) throw new Error("Could not add a captions track");
	return created.id;
}

/**
 * The cues a regeneration is about to stand in for.
 *
 * Cues written before captions tracks could be told apart carry no `trackId`,
 * and the lane draws those on the first captions track — so that track has to
 * claim them here too, or a replace would leave them behind as duplicates.
 */
function cuesToReplace(
	project: Project,
	trackId: string,
	range?: { start: number; end: number },
): string[] {
	const isFirstCaptionsTrack =
		project.timeline.tracks.find((t) => t.type === "captions")?.id === trackId;
	return project.timeline.subtitles
		.filter((s) => (s.trackId ? s.trackId === trackId : isFirstCaptionsTrack))
		.filter(
			(s) => !range || (s.startTime < range.end && s.endTime > range.start),
		)
		.map((s) => s.id);
}

// ─── Why no captions came out ────────────────────────────────────────────────

/**
 * The speech model did not load, so no clip was heard: said in plain words
 * with what to do (lib/speech/model-errors.ts). `reason` "declined" is the
 * person's own no to the download, which is an answer, not a failure.
 */
export class CaptionSpeechModelError extends Error {
	override readonly name = "CaptionSpeechModelError";
	constructor(
		readonly reason: SpeechLoadReason,
		message: string,
	) {
		super(message);
	}
}

/**
 * The line for a run that made no captions, the model having loaded: every
 * clip's audio failed to decode, the model failed on them, or it heard no
 * speech at all.
 */
export function captionsFailureMessage(run: {
	clips: number;
	skipped: number;
	undecodable: number;
	firstHearingError?: unknown;
}): string {
	if (run.clips > 0 && run.skipped >= run.clips) {
		if (run.undecodable >= run.clips) {
			return run.clips === 1
				? "That clip's audio could not be decoded. Try another file, or convert it and import it again."
				: "None of those clips had audio that could be decoded. Try other files, or convert them and import them again.";
		}
		const why = run.firstHearingError instanceof Error ? run.firstHearingError.message.replace(/[.\s]+$/, "") : "";
		return why
			? `The speech model could not transcribe that audio: ${why}. Try again, or reload the page.`
			: "The speech model could not transcribe that audio. Try again, or reload the page.";
	}
	return "No speech was found in that audio, so there is nothing to caption.";
}

// ─── Generation ──────────────────────────────────────────────────────────────

/** Every place in the captions order is out; `cause` is the last place's error. */
class NowhereToHearError extends Error {
	override readonly name = "NowhereToHearError";
}

type HearingStep = import("./peer-captions").CaptionsStep;

interface HearWhat {
	media: MediaItem;
	label: string;
	/** The run's progress when this clip started, for the lines a place reports. */
	at: number;
	/** Where the WAV starts in the file, and how long it runs, in file seconds. */
	windowStart: number;
	span: number;
}

/**
 * The person's captions order for one run of the Captions button: each clip's
 * audio goes to the first place still in the order; when that place fails the
 * next one hears it. A place that cannot hear anything (the speech model will
 * not load here, the Space is down, the cloud refuses) is left out for the
 * rest of the run; a failure that may be this clip's alone keeps the place.
 * Words come back in seconds past the WAV's start, at source rate.
 */
function makeHearing(
	plan: readonly HearingStep[],
	ctx: {
		download?: DownloadMode;
		signal?: AbortSignal;
		report: (message: string, progress: number) => void;
	},
) {
	const places = [...plan];
	const drop = (step: HearingStep) => {
		const i = places.indexOf(step);
		if (i >= 0) places.splice(i, 1);
	};
	let deviceLoaded = false;
	let deviceErr: unknown = null;
	const cloudWords = new Map<string, Promise<WordTiming[]>>();

	const onDevice = async (wav: Blob): Promise<WordTiming[]> => {
		// A guest on a phone whose browser cannot hold Whisper: the line says why,
		// before anything downloads.
		const phoneRefused = !getEditorHost().compute.cloud ? phoneRefusedMessage("whisper") : null;
		if (phoneRefused) throw new DeviceRefusedError(phoneRefused);
		const { ensureSTTLoaded, generateSTT } = await import("@/lib/editor/service-bridge");
		if (!deviceLoaded) {
			ctx.report("Loading speech recognition…", 5);
			await ensureSTTLoaded();
			deviceLoaded = true;
		}
		const stt = await generateSTT(wav, { download: ctx.download, signal: ctx.signal });
		return stt.words ?? [];
	};

	const onSpace = async (space: NonNullable<HearingStep["space"]>, wav: Blob, what: HearWhat): Promise<WordTiming[]> => {
		const { captionWordsOnSpace } = await import("./peer-captions");
		return captionWordsOnSpace({
			space,
			blob: wav,
			name: what.label,
			signal: ctx.signal,
			onProgress: (p) => ctx.report(p.message, what.at),
		});
	};

	const onCloud = async (what: HearWhat): Promise<WordTiming[]> => {
		const { cloudFileWords, wordsInWindow } = await import("./cloud-caption-words");
		let file = cloudWords.get(what.media.id);
		if (!file) {
			file = cloudFileWords(what.media, (m) => ctx.report(m, what.at));
			cloudWords.set(what.media.id, file);
			// A failed upload or transcript is tried again for the next clip of the file.
			file.catch(() => cloudWords.delete(what.media.id));
		}
		return wordsInWindow(await file, what.windowStart, what.span);
	};

	return {
		async hear(wav: Blob, what: HearWhat): Promise<WordTiming[]> {
			let lastErr: unknown = null;
			for (const step of [...places]) {
				if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error("Stopped.");
				if (step.place === "cloud") {
					// A failure on this device that the cloud would meet too is said as it is.
					const { localFailureGoesToCloud } = await import("@/lib/transcript/stt-model");
					const why = deviceErr === null ? "" : deviceErr instanceof Error ? deviceErr.message : String(deviceErr);
					if (deviceErr !== null && lastErr === deviceErr && !localFailureGoesToCloud(why)) {
						drop(step);
						continue;
					}
				}
				try {
					if (step.place === "device") return await onDevice(wav);
					if (step.place === "space" && step.space) {
						const words = await onSpace(step.space, wav, what);
						if (words.length > 0) return words;
						throw new Error(`No words were heard on ${step.space.name || "your Space"}.`);
					}
					if (step.place === "cloud") return await onCloud(what);
				} catch (err) {
					if (ctx.signal?.aborted) throw err;
					lastErr = err;
					if (step.place === "device") {
						deviceErr = err;
						const failure = speechModelFailure(err);
						// "Not now" to the download is the person's answer: nowhere else.
						if (failure?.reason === "declined") throw new CaptionSpeechModelError(failure.reason, failure.message);
						// The model will not load here (or this phone cannot hold it): out for the run.
						if (failure || err instanceof DeviceRefusedError || isSpeechModelLoadError(err)) drop(step);
						console.warn("[captions] this device could not hear it:", err);
					} else {
						// A Space that is down, or the cloud refusing, would refuse the next clip too.
						const name = step.place === "space" ? step.space?.name || "Your Space" : "The cloud";
						console.warn(`[captions] ${name} could not hear it:`, err);
						drop(step);
						if (places.length > 0) {
							const why = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 160);
							ctx.report(`${name} could not (${why}) — trying the next place…`, what.at);
						}
					}
				}
			}
			if (places.length > 0 && lastErr !== null) throw lastErr;
			if (lastErr instanceof DeviceRefusedError) throw lastErr;
			throw new NowhereToHearError(
				lastErr instanceof Error
					? lastErr.message
					: "Captions are turned off in every place in your order (Settings → AI Models → Where work runs).",
				{ cause: lastErr ?? undefined },
			);
		},
	};
}

/**
 * Transcribe `source` and write the cues onto a captions track.
 *
 * Each clip is transcribed on its own and its words shifted onto timeline time,
 * so a source spanning several clips still produces one continuous run of cues.
 *
 * The run has a row in the work list until it ends, however it ends; the
 * transcription inside, and Whisper's download, show on that row.
 */
export async function generateCaptions(
	options: GenerateCaptionsOptions,
): Promise<GenerateCaptionsResult> {
	const work = trackWork("stt", { label: "Making captions" });
	try {
		return await generateCaptionsNow({
			...options,
			onProgress: (p) => {
				work.update({ detail: p.message, pct: p.progress });
				options.onProgress?.(p);
			},
		});
	} finally {
		work.done();
	}
}

async function generateCaptionsNow(
	options: GenerateCaptionsOptions,
): Promise<GenerateCaptionsResult> {
	const {
		source,
		targetTrackId,
		replace = false,
		range,
		animationStyle = "word-highlight",
		captionStyle,
		language,
		onProgress,
	} = options;
	const report = (message: string, progress: number) =>
		onProgress?.({ message, progress });

	const store = await getStore();
	const project = store.getState().project;
	const sourceClips = resolveSourceClips(project, source, range);
	if (sourceClips.length === 0) {
		throw new Error(
			"Nothing to transcribe — that source has no audio or video clips.",
		);
	}

	// Where the audio is heard: the person's captions order (AI Models → Where
	// work runs → Captions, lib/node-link/router.ts), tried just in time.
	// The site's cloud is a place only where it has one open to this account.
	const cloud = getEditorHost().compute.cloud && (await (await import("./site-gpu-offer")).siteCloudForMe("transcribe"));
	const { captionsPlan } = await import("./peer-captions");
	const hearing = makeHearing(captionsPlan(cloud), {
		download: options.download,
		signal: options.signal,
		report,
	});
	// Lazy for the same reason `getStore` is: the recipe reader pulls in the
	// editor stores, and the source-picking helpers above are unit-tested
	// outside a browser.
	const { authoredScriptForClip } = await import("./authored-script");

	const words: WordTiming[] = [];
	const skipped: string[] = [];
	// Why each skipped clip was skipped: its audio would not decode, or the
	// model heard it and failed (the model itself not loading stops the run).
	let undecodable = 0;
	let firstHearingError: unknown = null;
	for (const [index, entry] of sourceClips.entries()) {
		let step: "decode" | "hear" | "other" = "other";
		const share = 85 / sourceClips.length;
		const base = 10 + index * share;
		report(
			sourceClips.length > 1
				? `Transcribing ${entry.label} (${index + 1}/${sourceClips.length})…`
				: `Transcribing ${entry.label}…`,
			Math.round(base),
		);
		try {
			const speed =
				entry.clip.speed && entry.clip.speed > 0 ? entry.clip.speed : 1;
			const clipEnd = entry.clip.startTime + entry.clip.duration;
			// Read a little either side of the window so a word straddling its edge
			// is still heard whole; the word filter below trims the overspill.
			const from = range
				? Math.max(entry.clip.startTime, range.start - EDGE_PAD)
				: entry.clip.startTime;
			const to = range ? Math.min(clipEnd, range.end + EDGE_PAD) : clipEnd;
			const extract = {
				offset: (from - entry.clip.startTime) * speed,
				span: (to - from) * speed,
			};

			// A file from This computer that Sources already transcribed: reuse
			// those words (in source seconds past the clip's in point) instead of
			// hearing the audio again.
			const kept = await wordsFromLocalTranscript(entry.clip, entry.media, from, to);
			let heard: WordTiming[];
			if (kept) {
				heard = kept;
			} else {
				step = "decode";
				const wav = await clipAudioAsWav(entry.clip, entry.media, extract);
				step = "hear";
				heard = await hearing.hear(wav, {
					media: entry.media,
					label: entry.label,
					at: Math.round(base),
					windowStart: (entry.clip.inPoint || 0) + extract.offset,
					span: extract.span,
				});
				step = "other";
			}

			/*
			 * Speech the editor synthesized is captioned from its own script.
			 *
			 * Whisper stays the clock, but for a voiceover, talking portrait or AI
			 * Scene line we already have the exact words, and asking a recognizer to
			 * guess them back is how a narration saying "Kokoro Adam" reached the
			 * export captioned "Cocurro Adam".
			 *
			 * Only when this pass covers the whole clip: with a `range` the audio is
			 * a sub-window, and a whole-clip script does not correspond to part of
			 * it — aligning them would spread the entire script over one cue.
			 */
			if (!range) {
				const script = authoredScriptForClip(entry.clip.id);
				if (script) {
					const aligned = alignScriptToTranscript(script, heard);
					if (aligned.length > 0) heard = aligned;
				}
			}

			for (const word of heard) {
				const start = from + word.start / speed;
				const end = from + word.end / speed;
				if (start >= clipEnd) continue;
				words.push({ text: word.text, start, end: Math.min(end, clipEnd) });
			}
		} catch (err) {
			// Every place in the order is out (or the person said no to a
			// download): every other clip would fail the same way. Stop and say so.
			if (err instanceof NowhereToHearError) {
				const failure = speechModelFailure(err.cause);
				if (failure) throw new CaptionSpeechModelError(failure.reason, failure.message);
				throw err.cause instanceof Error ? err.cause : err;
			}
			if (err instanceof DeviceRefusedError || err instanceof CaptionSpeechModelError) throw err;
			// The speech model did not load (no connection, no room in the browser,
			// a no to its download): every other clip would fail the same way, and
			// it is not the clips' audio. Stop and say so.
			if (step === "hear" || isSpeechModelLoadError(err)) {
				const failure = speechModelFailure(err);
				if (failure) throw new CaptionSpeechModelError(failure.reason, failure.message);
			}
			if (options.signal?.aborted) throw err;
			console.warn("[captions] could not transcribe clip", entry.clip.id, err);
			skipped.push(entry.label);
			if (step === "decode") undecodable += 1;
			else firstHearingError ??= err;
		}
	}

	words.sort((a, b) => a.start - b.start);
	const inRange = range
		? words.filter(
				(w) => (w.start + w.end) / 2 >= range.start && w.start < range.end,
			)
		: words;

	if (inRange.length === 0) {
		throw new Error(captionsFailureMessage({ clips: sourceClips.length, skipped: skipped.length, undecodable, firstHearingError }));
	}

	report("Building captions…", 95);
	const style =
		captionStyle ??
		defaultCaptionStyle(store.getState().project, animationStyle);
	const groupId = `caption-run-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
	// Times are already on the timeline, so there is no clip offset left to add.
	let subtitles: Subtitle[] = groupWordsIntoSubtitles(
		inRange,
		0,
		animationStyle,
		style,
	).map((sub) => ({ ...sub, captionGroupId: groupId }));
	let notTranslated: string | undefined;
	if (language) {
		const { translateSubtitles } = await import("./caption-translate");
		subtitles = await translateSubtitles(subtitles, language, {
			onStatus: (m) => report(m, 96),
			signal: options.signal,
			download: options.download,
			onNotTranslated: (reason) => {
				notTranslated = reason;
			},
		});
	}

	// The row where it is new, the old cues and the new ones: one step to take back.
	const { actionHistory } = store.getState();
	let trackId: string;
	actionHistory.beginGroup("Add captions");
	try {
		trackId = await ensureCaptionsTrack(store, targetTrackId);
		if (replace) {
			const stale = cuesToReplace(store.getState().project, trackId, range);
			if (stale.length > 0) store.getState().removeSubtitles(stale);
		}
		await store.getState().addSubtitles(subtitles.map((sub) => ({ ...sub, trackId })));
	} finally {
		actionHistory.endGroup();
	}

	report("Captions added", 100);
	return {
		trackId,
		subtitleIds: subtitles.map((s) => s.id),
		count: subtitles.length,
		wordCount: inRange.length,
		skipped,
		...(notTranslated ? { notTranslated } : {}),
	};
}
