/**
 * editor_add_captions and editor_captions_from_audio.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type { Clip } from "@actioneditor/core";
import {
	defaultCaptionFontSize,
	resolveCaptionFontSize,
} from "@/lib/mcp/quality-defaults";
import { getEditorHost } from "@/packages/editor-host";
import { num, str } from "../mcp-arg-coercion";
import { requireCaptionAnimation } from "../mcp-registered-ids";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import type { LinkedSpace } from "@/lib/node-link/browser-spaces";
import {
	type ProjectStore,
	type Report,
	addTrackAndGet,
	bumpTimelineDuration,
	getStore,
	noop,
	rowForNewClip,
	setMediaOriginalUrl,
} from "./shared";

// ── captions ──────────────────────────────────────────────────────────────────
// Caption size in canvas pixels: defaultCaptionFontSize when the caller omits
// it, and resolveCaptionFontSize swaps a size under 4% of the short side for
// that default and reports it (lib/mcp/quality-defaults.ts).

export interface WordTiming {
	text: string;
	start: number;
	end: number;
}

/**
 * Words of a file, in its own seconds, as the clip plays them: second `t` of the file is heard at
 * `startTime + (t - inPoint) / speed`, and what is cut off is not heard.
 */
export function wordsAsPlayed(clip: Pick<Clip, "startTime" | "duration" | "inPoint" | "speed">, words: ReadonlyArray<WordTiming>): WordTiming[] {
	const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
	const end = clip.startTime + clip.duration;
	const at = (second: number) => clip.startTime + (second - (clip.inPoint || 0)) / speed;
	return words
		.map((w) => ({ text: w.text, start: at(w.start), end: at(w.end) }))
		.filter((w) => w.end > clip.startTime && w.start < end)
		.map((w) => ({ ...w, start: Math.max(clip.startTime, w.start), end: Math.min(end, w.end) }));
}

/** The captions, and their row where it is new, are one step to take back: undo left an empty row behind. */
async function addOnRow<Row extends { trackId: string }>(store: ProjectStore, cues: ReadonlyArray<object>, row: () => Promise<Row>): Promise<Row> {
	const { actionHistory } = store.getState();
	actionHistory.beginGroup("Add captions");
	try {
		const on = await row();
		await store.getState().addSubtitles(cues.map((cue) => ({ ...cue, trackId: on.trackId })) as never);
		return on;
	} finally {
		actionHistory.endGroup();
	}
}

export function buildSubtitlesFromWords(
	words: WordTiming[],
	opts: {
		wordsPerChunk: number;
		maxChunkDuration: number;
		trackId: string;
		fontFamily: string;
		fontSize: number;
		color: string;
		backgroundColor: string;
		position: "top" | "center" | "bottom";
		wordsPerLine: number;
		lines: number;
		animationStyle: string;
	},
): Array<Record<string, unknown>> {
	const groupId = `cap-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
	const out: Array<Record<string, unknown>> = [];
	let chunk: WordTiming[] = [];
	const flush = () => {
		if (chunk.length === 0) return;
		out.push({
			id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
			text: joinCaptionWords(chunk.map((w) => w.text)),
			startTime: chunk[0].start,
			endTime: chunk[chunk.length - 1].end,
			style: {
				fontFamily: opts.fontFamily,
				fontSize: opts.fontSize,
				color: opts.color,
				backgroundColor: opts.backgroundColor,
				position: opts.position,
				wordsPerLine: opts.wordsPerLine,
				linesToShow: opts.lines,
			},
			// A word stays the current one until the next starts: the renderers
			// highlight (or, word by word, show) only a word whose span holds the
			// time, and a transcript ends a word at its sound (lib/transcript/words.ts).
			words: chunk.map((w, i) => ({
				text: w.text,
				startTime: w.start,
				endTime: Math.max(w.end, chunk[i + 1]?.start ?? w.end),
			})),
			animationStyle: opts.animationStyle,
			captionStyle: {
				font: {
					family: opts.fontFamily,
					size: opts.fontSize,
					color: opts.color,
					weight: 700,
					opacity: 1,
				},
				active: {
					font: { color: "#efbf04" },
					stroke: { color: "#000000", width: 0 },
				},
				stroke: { color: "#000000", width: 0, opacity: 1 },
				shadow: { color: "#000000", blur: 4, x: 0, y: 2 },
				background: {
					color: "#000000",
					padding: 10,
					borderRadius: 8,
					opacity: 0.7,
				},
				animation: {
					style:
						opts.animationStyle === "word-highlight"
							? "karaoke"
							: opts.animationStyle,
				},
				display: { wordsPerLine: opts.wordsPerLine, lines: opts.lines },
				align: { vertical: opts.position },
			},
			captionGroupId: groupId,
			trackId: opts.trackId,
		});
		chunk = [];
	};
	for (const wt of words) {
		const full = chunk.length >= opts.wordsPerChunk;
		if (chunk.length > 0 && (full || wt.end - chunk[0].start > opts.maxChunkDuration)) flush();
		chunk.push(wt);
		if (/[.!?。！？]$/.test(wt.text) && chunk.length >= 3) flush();
	}
	flush();
	// A pause under a second keeps a chunk up, its last word current, until the
	// next starts (lib/caption/subtitle-builder.ts holds cues the same way).
	for (let i = 0; i + 1 < out.length; i++) {
		const next = out[i + 1].startTime as number;
		const end = out[i].endTime as number;
		if (!(next > end) || next - end > 1) continue;
		out[i].endTime = next;
		const last = (out[i].words as Array<{ endTime: number }>).at(-1);
		if (last && last.endTime < next) last.endTime = next;
	}
	return out;
}

export function evenlyDistribute(
	text: string,
	start: number,
	duration: number,
): WordTiming[] {
	const words = text.split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const per = duration / words.length;
	return words.map((w, i) => ({
		text: w,
		start: start + i * per,
		end: start + (i + 1) * per,
	}));
}

export async function editorAddCaptions(args: Record<string, unknown>) {
	const store = await getStore();
	// A built-in caption animation or one a plugin registered here. Checked
	// first, so a wrong name adds no track.
	const animationStyle = requireCaptionAnimation(
		str(args.animationStyle) || "word-highlight",
		"animationStyle",
		"editor_add_captions",
	);
	let words: WordTiming[] = [];
	if (Array.isArray(args.words) && args.words.length > 0) {
		words = (args.words as Array<Record<string, unknown>>)
			.map((w) => ({
				text: str(w.text),
				start: num(w.start, 0),
				end: num(w.end, 0),
			}))
			.filter((w) => w.text);
	} else if (typeof args.text === "string" && args.text.trim()) {
		words = evenlyDistribute(
			args.text.trim(),
			num(args.start, 0),
			num(args.duration, 5),
		);
	}
	if (words.length === 0)
		throw new Error(
			"Provide words[{text,start,end}] or text (+start,duration)",
		);
	const { width, height } = store.getState().project.settings;
	const sized = resolveCaptionFontSize(args.fontSize, { width, height });
	const built = buildSubtitlesFromWords(words, {
		wordsPerChunk: Math.round(num(args.wordsPerChunk, 8)),
		maxChunkDuration: num(args.maxChunkDuration, 5),
		trackId: "",
		fontFamily: str(args.fontFamily, "Arial"),
		fontSize: sized.fontSize,
		color: str(args.color, "#ffffff"),
		backgroundColor: str(args.backgroundColor, "rgba(0, 0, 0, 0.7)"),
		position: str(args.position, "bottom") as "top" | "center" | "bottom",
		wordsPerLine: Math.round(num(args.wordsPerLine, 4)),
		lines: Math.round(num(args.lines, 2)),
		animationStyle,
	});
	const { translateSubtitles } = await import("../caption-translate");
	const subs = await translateSubtitles(built, str(args.language));
	// The captions row that is there, else a new one; always a new one when asked for.
	const newRow = args.newTrack === true;
	const { trackId, trackNote } = await addOnRow(store, subs, () =>
		rowForNewClip(store, newRow ? "" : args.trackId, "captions", async () => {
			const existing = store.getState().project.timeline.tracks.find((t) => t.type === "captions");
			return (newRow ? undefined : existing?.id) ?? addTrackAndGet(store, "captions");
		}),
	);

	const end = words[words.length - 1].end;
	bumpTimelineDuration(store, end);
	return {
		ok: true,
		trackId,
		count: subs.length,
		wordCount: words.length,
		...(sized.corrected ? { fontSizeCorrected: sized.corrected } : {}),
		...(trackNote ? { trackNote } : {}),
	};
}

/**
 * Words a Sources transcript already holds for the clip's file, moved onto the
 * timeline. Null when the file was not transcribed here, so Whisper runs as before.
 */
async function captionsFromLocalTranscript(
	store: Awaited<ReturnType<typeof getStore>>,
	clip: Clip,
	media: { id: string; name?: string | null; size?: number | null } | null,
	report: Report,
	language = "",
	/** Already through resolveCaptionFontSize; omitted means the canvas default. */
	fontSize?: number,
): Promise<{ ok: true; trackId: string; count: number; wordCount: number; reusedTranscript: true } | null> {
	if (!media) return null;
	const { findLocalSourceForMedia, localTranscriptWords } = await import("../local-sources");
	const row = await findLocalSourceForMedia(media.id, { name: media.name, size: media.size }).catch(() => null);
	// Words as they read: each once, in time order, none running on over a pause.
	const { normalizeTranscriptWords } = await import("@/lib/transcript/words");
	const words = normalizeTranscriptWords(localTranscriptWords(row));
	if (!words.length) return null;
	const placed = wordsAsPlayed(clip, words);
	if (!placed.length) return null;
	report({ phase: "stt", message: "Local Browser · Using the transcript from Sources", progress: 60 });
	const { width, height } = store.getState().project.settings;
	const built = buildSubtitlesFromWords(placed, {
		wordsPerChunk: 8,
		maxChunkDuration: 5,
		trackId: "",
		fontFamily: "Arial",
		fontSize: fontSize ?? defaultCaptionFontSize(width, height),
		color: "#ffffff",
		backgroundColor: "rgba(0, 0, 0, 0.7)",
		position: "bottom" as const,
		wordsPerLine: 4,
		lines: 2,
		animationStyle: "word-highlight" as const,
	});
	const { translateSubtitles } = await import("../caption-translate");
	const subs = await translateSubtitles(built, language, {
		onStatus: (message) => report({ phase: "translating", message, progress: 80 }),
	});
	const { trackId } = await addOnRow(store, subs, async () => ({ trackId: await addTrackAndGet(store, "captions") }));
	report({ phase: "done", message: "Local Browser · Captions added from the transcript", progress: 100 });
	return { ok: true, trackId, count: subs.length, wordCount: placed.length, reusedTranscript: true };
}

export async function editorCaptionsFromAudio(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const clipId = str(args.clipId);
	if (!clipId) return captionsOfTheVideo(args, report);
	const made = await captionsOfAClip(clipId, args, report);
	// All that is said in the file can be in what was cut off.
	if (!made.count) throw new Error("No speech was found in this part of the file, so there is nothing to caption.");
	return made;
}

/** Every clip that is heard, as the captions panel does it: one row, in place of the captions that were there. */
async function captionsOfTheVideo(args: Record<string, unknown>, report: Report) {
	const { defaultCaptionStyle, generateCaptions } = await import("../caption-generation");
	const { project } = (await getStore()).getState();
	const { fontSize, corrected } = resolveCaptionFontSize(args.fontSize, project.settings);
	const style = defaultCaptionStyle(project, "word-highlight");
	const [start, end] = [args.start, args.end].map((time) => (typeof time === "number" ? time : null));
	if (start !== null && end !== null && end <= start) throw new Error("`end` has to be after `start`, in seconds of the video.");
	const { subtitleIds: _, skipped, ...made } = await generateCaptions({
		source: { kind: "timeline" },
		replace: true,
		...(start !== null || end !== null ? { range: { start: start ?? 0, end: end ?? Number.MAX_SAFE_INTEGER } } : {}),
		language: str(args.language),
		captionStyle: { ...style, font: { ...style.font, size: fontSize } },
		onProgress: ({ message, progress }) => report({ phase: "transcribing", message, progress }),
	});
	return { ok: true, ...made, ...(skipped.length ? { skipped } : {}), ...(corrected ? { fontSizeCorrected: corrected } : {}) };
}

async function captionsOfAClip(clipId: string, args: Record<string, unknown>, report: Report) {
	const store = await getStore();
	const s = store.getState();
	const clip = s.project.timeline.tracks
		.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) throw new Error("clip not found");
	const media = s.project.mediaLibrary.items.find(
		(m) => m.id === (clip as { mediaId?: string }).mediaId,
	);
	let blob: Blob | null = (media as { blob?: Blob } | undefined)?.blob ?? null;
	if (!blob && (media as { originalUrl?: string } | undefined)?.originalUrl) {
		const res = await fetch((media as { originalUrl: string }).originalUrl, {
			credentials: "omit",
		});
		if (res.ok) blob = await res.blob();
	}
	if (!blob) throw new Error("Could not obtain audio for the clip");

	// A size under the floor is swapped for the canvas default and reported;
	// omitted keeps the default. Re-resolved per batch below, against the canvas
	// at that moment, the way the default always was.
	const sized = resolveCaptionFontSize(args.fontSize, s.project.settings);
	const corrected = sized.corrected
		? { fontSizeCorrected: sized.corrected }
		: {};

	// A file from This computer that was transcribed in Sources: its words are
	// placed straight onto the clip, in timeline time, without hearing it again.
	const language = str(args.language);
	const reused = await captionsFromLocalTranscript(
		store,
		clip as Clip,
		media ? { id: media.id, name: media.name, size: media.blob?.size ?? null } : null,
		report,
		language,
		sized.fontSize,
	);
	if (reused) return { ...reused, ...corrected };

	report({
		phase: "stt",
		message: "Local Browser · Loading speech-to-text…",
		progress: 8,
	});
	const { transcribeMediaUrl } = await import("@/lib/transcript/browser");
	const { transcribeStatusMessage } = await import("@/lib/transcript/status");
	const mediaUrl = URL.createObjectURL(blob);
	const mediaType = blob.type.startsWith("audio/") ? "audio" : "video";
	let cueCount = 0;
	let trackId = "";
	const captionStyle = () => {
		const { width, height } = store.getState().project.settings;
		return {
			wordsPerChunk: 8,
			maxChunkDuration: 5,
			trackId,
			fontFamily: "Arial",
			fontSize: resolveCaptionFontSize(args.fontSize, { width, height })
				.fontSize,
			color: "#ffffff",
			backgroundColor: "rgba(0, 0, 0, 0.7)",
			position: "bottom" as const,
			wordsPerLine: 4,
			lines: 2,
			animationStyle: "word-highlight" as const,
		};
	};
	const placeWords = async (list: WordTiming[]) => {
		if (list.length === 0) return;
		const built = buildSubtitlesFromWords(list, captionStyle());
		const { translateSubtitles } = await import("../caption-translate");
		const subs = await translateSubtitles(built, language);
		cueCount += subs.length;
		({ trackId } = await addOnRow(store, subs, async () => ({ trackId: trackId || (await addTrackAndGet(store, "captions")) })));
	};
	// Words placed so far, by text and start. A chunk's words up to its
	// `settledUntil` stay as they are; later ones may still be replaced by the
	// next chunk's copies, so they wait (counting them by position put the
	// seam's words on twice).
	const placedWords = new Set<string>();
	// The end of the last word placed here, in file seconds: the cloud's words take over after it.
	let placedThrough = Number.NEGATIVE_INFINITY;
	const placeNew = async (list: ReadonlyArray<{ text: string; start: number; end: number }>, until: number) => {
		const fresh = list.filter((w) => w.start < until && !placedWords.has(`${w.text}|${w.start}`));
		for (const w of fresh) {
			placedWords.add(`${w.text}|${w.start}`);
			placedThrough = Math.max(placedThrough, w.end);
		}
		await placeWords(wordsAsPlayed(clip, fresh));
	};
	type CaptionsAnswer = { ok: true; trackId: string; count: number; wordCount: number; ranOn?: string } & typeof corrected;
	// This device: Whisper in this tab, words placed as each chunk settles.
	const viaDevice = async (): Promise<CaptionsAnswer> => {
		const result = await transcribeMediaUrl({
			url: mediaUrl,
			mediaType,
			onProgress: (p) => {
				if (p.phase !== "transcribing" || !p.chunksTotal) return;
				const done = p.chunksDone ?? 0;
				report({
					phase: "transcribing",
					message: transcribeStatusMessage(
						"Local Browser",
						done,
						p.chunksTotal,
					),
					progress: Math.min(95, Math.round((done / p.chunksTotal) * 80) + 10),
					chunksDone: done,
					chunksTotal: p.chunksTotal,
				});
			},
			onChunkComplete: async (cp) => {
				await placeNew(cp.partialWords, cp.settledUntil ?? Number.NEGATIVE_INFINITY);
			},
		});
		// The rest, and any word the gap fill heard in a pause.
		await placeNew(result.words, Number.POSITIVE_INFINITY);
		if (result.words.length === 0) throw new Error("No words transcribed");
		report({
			phase: "done",
			message: "Local Browser · Captions added",
			progress: 100,
		});
		return {
			ok: true,
			trackId,
			count: cueCount,
			wordCount: result.words.length,
			...corrected,
		};
	};
	// Our cloud, for a signed-in page: the clip uploaded, heard there, its words placed after this tab's.
	const viaCloud = async (err: unknown, msg: string): Promise<CaptionsAnswer> => {
		let remote = (media as { originalUrl?: string }).originalUrl ?? "";
		if (!/^https?:/i.test(remote)) {
			if (!blob) throw err;
			report({
				phase: "uploading",
				message: "Uploading the clip so the cloud can transcribe it…",
				progress: 8,
			});
			const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
			const uploaded = await uploadToAppStorage({
				blob,
				filename: `${String((media as { id?: string }).id ?? clipId)}.media`,
				contentType: blob.type || "application/octet-stream",
			});
			if (!uploaded.url) throw err;
			remote = uploaded.url;
			const mediaIdForUrl = String((media as { id?: string }).id ?? "");
			if (mediaIdForUrl) setMediaOriginalUrl(store, mediaIdForUrl, remote);
		}
		const why = msg.replace(/\s+/g, " ").trim().slice(0, 160);
		report({
			phase: "transcribing",
			message: why ? `Local transcription failed (${why}) — continuing in the cloud…` : "Transcribing in the cloud…",
			progress: 10,
		});
		const { continueTranscribeOnCloud } = await import(
			"@/lib/transcript/handoff-client"
		);
		const mediaId = String((media as { id?: string }).id ?? clipId);
		await continueTranscribeOnCloud({
			tool: "source_transcribe",
			args: {
				provider: "Editor",
				fileId: mediaId,
				url: remote,
				mediaType,
				name: "clip",
			},
		});
		const qs = new URLSearchParams({ provider: "Editor", fileIds: mediaId });
		const saved = await fetch(`/api/external-transcripts?${qs}`, {
			credentials: "include",
		});
		const body = (await saved.json()) as {
			items?: Record<
				string,
				{
					transcript_json?: {
						words?: Array<{ text?: string; start?: number; end?: number }>;
					};
				}
			>;
		};
		// Words as they read: each once, in time order, none running on over a pause.
		const { normalizeTranscriptWords } = await import("@/lib/transcript/words");
		const words = normalizeTranscriptWords(
			(body.items?.[mediaId]?.transcript_json?.words ?? []).map((w) => ({
				text: String(w.text ?? ""),
				start: Number(w.start) || 0,
				end: Number(w.end) || 0,
			})),
		);
		// Chunks this tab finished before it failed are on the track already.
		await placeNew(words.filter((w) => w.start >= placedThrough), Number.POSITIVE_INFINITY);
		if (words.length === 0) throw err;
		report({ phase: "done", message: "Cloud · Captions added", progress: 100 });
		return {
			ok: true,
			trackId,
			count: cueCount,
			wordCount: words.length,
			...corrected,
		};
	};
	// One of the person's own Spaces, straight from this browser (services/peer-captions.ts).
	const { captionsPlan, captionWordsOnSpace } = await import("../peer-captions");
	const viaSpace = async (space: LinkedSpace): Promise<CaptionsAnswer> => {
		const words = await captionWordsOnSpace({
			space,
			blob,
			name: String((media as { name?: string } | undefined)?.name ?? "Captions"),
			onProgress: (p) => report({ phase: p.phase === "transcribing" ? "transcribing" : "stt", message: p.message, progress: p.progress }),
		});
		if (words.length === 0) throw new Error(`No words were heard on ${space.name || "your Space"}.`);
		// Chunks this tab finished before it failed are on the track already.
		await placeNew(words.filter((w) => w.start >= placedThrough), Number.POSITIVE_INFINITY);
		report({ phase: "done", message: `${space.name || "Your Space"} · Captions added`, progress: 100 });
		return { ok: true, trackId, count: cueCount, wordCount: words.length, ranOn: "your-space", ...corrected };
	};

	// The person's order for captions (AI Models → Where work runs → Captions,
	// lib/node-link/router.ts), tried just in time: the first place hears it;
	// when that fails, the next one does.
	const { localFailureGoesToCloud } = await import("@/lib/transcript/stt-model");
	const { speechModelFailure } = await import("@/lib/speech/model-errors");
	// The site's cloud is a place only where it has one open to this account.
	const { siteCloudForMe } = await import("../site-gpu-offer");
	const plan = captionsPlan(getEditorHost().compute.cloud && (await siteCloudForMe("transcribe")));
	let lastErr: unknown = null;
	let deviceErr: unknown = null;
	try {
		for (const [i, step] of plan.entries()) {
			const more = i < plan.length - 1;
			if (step.place === "device") {
				try {
					return await viaDevice();
				} catch (err) {
					// Whisper not loading (a no to its download, no connection, no room) is
					// said as that, with what to do next (lib/speech/model-errors.ts).
					const failure = speechModelFailure(err);
					const worded = failure ? new Error(failure.message) : err;
					// "Not now" to the download is the person's answer: nowhere else, no sign-up offer.
					if (failure?.reason === "declined") throw worded;
					// Why this machine could not, in the job's progress and the page log
					// (a box logs page errors), so a failure on a box is not a guess.
					console.error("[captions] local transcription failed:", err);
					lastErr = worded;
					deviceErr = err;
					continue;
				}
			}
			if (step.place === "space" && step.space) {
				try {
					return await viaSpace(step.space);
				} catch (err) {
					console.error(`[captions] ${step.space.name || step.space.url} failed:`, err);
					lastErr = err;
					if (more) {
						const why = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 160);
						report({ phase: "stt", message: `${step.space.name || "Your Space"} could not (${why}) — trying the next place…`, progress: 10 });
					}
					continue;
				}
			}
			if (step.place === "cloud") {
				const why = lastErr === null ? "" : lastErr instanceof Error ? lastErr.message : String(lastErr);
				// A failure on this device that the cloud would meet too is said as it is.
				if (deviceErr !== null && lastErr === deviceErr && !localFailureGoesToCloud(why)) throw lastErr;
				const failure = deviceErr === null ? null : speechModelFailure(deviceErr);
				return await viaCloud(deviceErr ?? lastErr ?? new Error("Sent to the cloud first."), failure?.message ?? why);
			}
		}
		// Nowhere in the order could: a guest is offered the free account's cloud.
		if (!getEditorHost().compute.cloud) {
			const { offerCloudToGuest } = await import("@/lib/browser-ai/device-refused");
			const { deviceFitText } = await import("@/lib/i18n/page-text");
			offerCloudToGuest(deviceFitText("captionsNotOnDevice"));
		}
		throw lastErr ?? new Error("Captions are turned off in every place in your order (Settings → AI Models → Where work runs).");
	} finally {
		URL.revokeObjectURL(mediaUrl);
	}
}
