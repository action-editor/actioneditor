/**
 * AI presenters (avatar and talking object), voiceovers, voice previews and cloned voices.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import {
	type FontSizeCorrection,
	resolveCaptionFontSize,
} from "@/lib/mcp/quality-defaults";
import { waitForEditorReady } from "@/lib/editor/automation";
import { namesWorkflowSpace, WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import type { VideoTemplateSettings } from "@/lib/video-template/types";
import { KOKORO_VOICES } from "@/packages/actioneditor-editor/editor/inspector/tts-constants";
import { presenterModeFor } from "../presenter-mode";
import { clamp01, num, str } from "../mcp-arg-coercion";
import { requireCaptionAnimation } from "../mcp-registered-ids";
import {
	type MediaEditorContext,
	type NewClipRow,
	type ProjectStore,
	type Report,
	addClipAndGet,
	addTrackAndGet,
	bumpTimelineDuration,
	extFromMime,
	getStore,
	getStoreForMutation,
	importAndGetMediaId,
	markMcpOwnsStore,
	noop,
	rowForNewClip,
	setClipTiming,
	setMediaOriginalUrl,
	withSynthHeartbeat,
} from "./shared";
import {
	type WordTiming,
	buildSubtitlesFromWords,
	evenlyDistribute,
} from "./captions";

// ── AI presenter (avatar / talking-object) ────────────────────────────────────

/**
 * Add an AI presenter that narrates a script: synthesize speech (Kokoro TTS),
 * bake a transparent talking avatar/object video in the browser, and insert the
 * presenter video + narration audio + karaoke captions, persisting the
 * avatar/talkingObject config into the `__OPENREEL_EXT__` merge block so it
 * round-trips and can be regenerated from the Inspector.
 *
 * This is the ONE editor op that reuses build-slides-into-editor's
 * `addPresenterOverlay` (the canonical path the editor UI's "Add presenter" and
 * "Re-generate presenter" both call) — reimplementing the TTS + WebGL bake +
 * viseme + upload pipeline here would drift from the UI. Heavy + slow (model
 * load, MediaRecorder bake, uploads); progress is reported so the relay's
 * heartbeat keeps the job alive.
 */
export async function editorAddPresenter(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<{
	ok: true;
	clipId: string;
	mode: string;
	voiceId: string;
	words: number;
	/** Set for an in-scene presenter, whose clip is a 3D object, not a video. */
	sceneId?: string;
	placement?: "in-scene";
	/** Lines this character has spoken so far, including the one just added. */
	turns?: number;
	/** Seconds at which their last line ends — where the reply should start. */
	speechEnd?: number;
	nextStep?: string;
}> {
	const store = await getStore();
	const script = str(args.script).trim();
	if (!script) {
		throw new Error("script is required — the text the presenter should say.");
	}
	const mode = presenterModeFor(args);
	const isAvatar = mode === "avatar";
	const voiceId = str(args.voiceId, "af_heart") || "af_heart";
	const position = str(args.position, "corner") as
		| "corner"
		| "side"
		| "center"
		| "full";
	const size = clamp01(args.size, 0.3);
	// Only reached if the bake cannot pack its alpha into the frames; a packed
	// presenter is genuinely transparent and ignores this.
	const background = str(args.background) || "#0b0b12";

	report({ phase: "prepare", message: "Preparing presenter…", progress: 6 });
	await waitForEditorReady();
	try {
		const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
		if (!isClonedVoiceId(voiceId)) {
			const { ensureTTSLoaded } = await import("@/lib/editor/service-bridge");
			await ensureTTSLoaded();
		}
	} catch {
		// HeadTTS/Kokoro may still load lazily inside the pipeline; non-fatal.
	}

	const { DEFAULT_VIDEO_TEMPLATE_SETTINGS } = await import(
		"@/lib/video-template/types"
	);
	const settings: VideoTemplateSettings = {
		...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
		presenterMode: mode,
		avatarEnabled: isAvatar,
		talkingObjectEnabled: !isAvatar,
		avatarVoiceId: voiceId,
		avatarPosition: position,
		avatarSize: size,
	};
	if (isAvatar) {
		let customGlb = str(args.avatarCustomGlbUrl);
		if (!customGlb && str(args.avatarId)) {
			try {
				const res = await fetch("/api/avatars", { credentials: "include" });
				const json = (await res.json()) as {
					avatars?: Array<{ id: string; modelUrl?: string | null }>;
				};
				const row = (json.avatars ?? []).find(
					(a) => a.id === str(args.avatarId),
				);
				if (row?.modelUrl) customGlb = row.modelUrl;
			} catch {
				/* library lookup is best-effort */
			}
		}
		settings.avatarSource = customGlb ? "custom" : "preset";
		settings.avatarPresetId = str(args.avatarPresetId) || undefined;
		settings.avatarCustomGlbUrl = customGlb || undefined;
		// In-scene skips the bake and puts the avatar in a 3D world instead of a
		// flat rectangle over the frame, so `position`/`size` no longer apply —
		// the character is placed in metres and framed by the scene's camera.
		if (str(args.placement) === "in-scene" || str(args.objectClipId)) {
			settings.presenterPlacement = "in-scene";
			settings.presenterSceneId = str(args.sceneId) || undefined;
			settings.presenterObjectClipId = str(args.objectClipId) || undefined;
			settings.presenterStart = num(args.start, 0);
		}
	} else {
		settings.talkingObjectSource =
			str(args.talkingObjectSource, "ai") === "upload" ? "upload" : "ai";
		settings.talkingObjectMode =
			str(args.talkingObjectMode, "2d") === "3d" ? "3d" : "2d";
		settings.talkingObjectSubject = str(args.talkingObjectSubject) || undefined;
		settings.uploadedCharacterUrl = str(args.uploadedCharacterUrl) || undefined;
		settings.talkingObjectMouthSet = str(args.talkingObjectMouthSet, "default");
	}
	settings.voiceExaggeration = Math.max(
		0,
		Math.min(1.5, num(args.exaggeration, 0.5)),
	);

	const project = store.getState().project;
	const width = project.settings.width;
	const height = project.settings.height;
	const deckDuration = project.timeline.duration || 10;
	const { resolveSpoken } = await import("@/lib/speech/spoken-script");
	const spoken = await resolveSpoken(script, voiceId, str(args.translation));

	// Remember existing presenter clips so we can identify the new one.
	const beforeIds = new Set(
		project.timeline.tracks
			.filter((t) => t.type === "presenter")
			.flatMap((t) => t.clips.map((c) => c.id)),
	);

	const { addPresenterOverlay } = await import(
		"@/lib/video-template/build-slides-into-editor"
	);
	const { DEFAULT_THEME } = await import("@/lib/video-template/themes");
	// Adding a presenter creates a track, a video clip and an audio clip; grouped
	// so removing it again is one Ctrl+Z rather than three, none of which leave a
	// sensible intermediate state.
	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${mode} presenter`);
	try {
		// The bake runs at the length of the narration, so a 30s script takes 30s of
		// wall clock with nothing else to say. Reporting its stages is what tells a
		// caller the difference between that and the hang this used to be.
		const stageProgress: Record<string, [number, number]> = {
			character: [25, 40],
			voice: [40, 50],
			bake: [50, 85],
			upload: [85, 92],
		};
		const stageMessage: Record<string, string> = {
			character: "Drawing the character…",
			voice: "Synthesizing the voice…",
			bake: `Baking the ${mode}…`,
			upload: "Uploading the presenter…",
		};
		await withSynthHeartbeat(
			report,
			{
				phase: "generating",
				message: `Synthesizing voice + baking ${mode}…`,
				progress: 35,
			},
			(reportStage) =>
				addPresenterOverlay(store, {
					slides: [
						{ kind: "content", heading: "", body: "", narration: script },
					],
					translation: spoken === script ? undefined : spoken,
					theme: DEFAULT_THEME,
					settings,
					width,
					height,
					deckDuration,
					background,
					context,
					onProgress: (stage, frac) => {
						const [from, to] = stageProgress[stage] ?? [35, 90];
						reportStage({
							phase: "generating",
							message: stageMessage[stage] ?? `Baking the ${mode}…`,
							progress: Math.round(
								from + (to - from) * Math.min(1, Math.max(0, frac)),
							),
						});
					},
				}),
		);
	} finally {
		history.endGroup();
	}

	// Sync the session metadata store so the Inspector + live presenter layer
	// pick up the newly-written ext block (addPresenterOverlay only writes
	// project._shotstack.merge directly).
	try {
		const { readExtensionsFromProject } = await import(
			"@/lib/editor/ext-sync"
		);
		const { OPENREEL_EXT_MERGE_KEY, serializeExtensions } = await import(
			"@/lib/editor/extensions"
		);
		const { useShotstackMetadataStore } = await import(
			"../../stores/shotstack-metadata-store"
		);
		const ext = readExtensionsFromProject(
			store.getState().project as unknown as Parameters<
				typeof readExtensionsFromProject
			>[0],
		);
		if (ext) {
			useShotstackMetadataStore
				.getState()
				.updateMergeValue(OPENREEL_EXT_MERGE_KEY, serializeExtensions(ext));
		}
	} catch {
		// Non-fatal: the render/export path reads project._shotstack directly.
	}

	// An in-scene presenter has no presenter-track clip to find: it is an object
	// inside a 3D scene, and that clip id is the one an agent goes on to move.
	if (settings.presenterPlacement === "in-scene") {
		const { sceneEngine } = await import("@actioneditor/core");
		const presenter = settings.presenterObjectClipId
			? sceneEngine.getObjectClip(settings.presenterObjectClipId)
			: sceneEngine
					.getAllObjectClips()
					.filter((clip) => clip.source.kind === "avatar")
					.pop();
		const turns =
			presenter?.source.kind === "avatar"
				? (presenter.source.speech?.length ?? 0)
				: 0;
		const speechEnd =
			presenter?.source.kind === "avatar"
				? Math.max(
						0,
						...(presenter.source.speech ?? []).map((t) => t.start + t.duration),
					)
				: 0;
		report({ phase: "done", message: "Presenter added", progress: 100 });
		return {
			ok: true,
			clipId: presenter?.id ?? "",
			sceneId: presenter?.sceneId,
			placement: "in-scene" as const,
			mode,
			voiceId,
			turns,
			speechEnd,
			words: script.split(/\s+/).filter(Boolean).length,
			nextStep: settings.presenterObjectClipId
				? `Line ${turns} ends at ${speechEnd.toFixed(2)}s. Call editor_add_presenter again with the other speaker's objectClipId and start:${speechEnd.toFixed(2)} for the reply, then editor_render_preview.`
				: `Place them with editor_add_object3d op:update (metres, ground at y = 0). For a dialogue, add the second speaker with another editor_add_presenter, then keep calling editor_add_presenter with objectClipId + start to alternate lines — the silent character stays on screen listening.`,
		};
	}

	const after = store
		.getState()
		.project.timeline.tracks.filter((t) => t.type === "presenter")
		.flatMap((t) => t.clips);
	const newClip =
		after.find((c) => !beforeIds.has(c.id)) ?? after[after.length - 1];

	report({ phase: "done", message: "Presenter added", progress: 100 });
	return {
		ok: true,
		clipId: newClip?.id ?? "",
		mode,
		voiceId,
		words: script.split(/\s+/).filter(Boolean).length,
	};
}

/**
 * Clear existing karaoke/caption subtitles + captions tracks so a new voiceover
 * does not leave stale source-transcript timings stacked under Adam/Kokoro audio.
 */
export async function clearExistingCaptions(store: ProjectStore): Promise<number> {
	const before = store.getState().project.timeline.subtitles?.length ?? 0;
	const captionTracks = store
		.getState()
		.project.timeline.tracks.filter((t) => t.type === "captions");
	// Clearing captions is one edit, so undoing a voiceover brings back the whole
	// previous caption set rather than one lane or one cue per Ctrl+Z.
	const history = store.getState().actionHistory;
	history.beginGroup("Clear captions");
	try {
		// removeTrack on a captions lane also clears timeline.subtitles.
		for (const t of captionTracks) {
			await store.getState().removeTrack(t.id);
		}
	} finally {
		history.endGroup();
	}
	// Orphan subtitles (no captions track) — drop so they cannot desync karaoke.
	store
		.getState()
		.removeSubtitles(
			(store.getState().project.timeline.subtitles ?? []).map((s) => s.id),
		);
	return before;
}

/**
 * Align karaoke word times to the synthesized TTS blob via Whisper.
 *
 * Whisper supplies the clock, never the words: it captioned a narration saying
 * "Kokoro Adam" as "Cocurro Adam", and we are the ones who wrote the script.
 * Falls back to even distribution when STT is unavailable or returns nothing.
 */
async function wordTimingsForVoiceover(
	blob: Blob,
	script: string,
	start: number,
	duration: number,
	preferWhisper: boolean,
	report: Report,
): Promise<{ words: WordTiming[]; timingSource: "whisper" | "even" }> {
	if (!preferWhisper) {
		return {
			words: evenlyDistribute(script, start, duration),
			timingSource: "even",
		};
	}
	try {
		report({
			phase: "captions",
			message: "Whisper-aligning karaoke to narration…",
			progress: 78,
		});
		const { ensureSTTLoaded, generateSTT } = await import(
			"@/lib/editor/service-bridge"
		);
		await ensureSTTLoaded();
		// Best effort with an even fallback: Whisper only when it is here
		// already, never a download question in the middle of a voiceover.
		const stt = await generateSTT(blob, { download: "never" });
		const { alignScriptToTranscript } = await import(
			"@/lib/caption/script-align"
		);
		const words = alignScriptToTranscript(script, stt.words ?? []).map((w) => ({
			text: w.text,
			start: start + w.start,
			end: start + w.end,
		}));
		if (words.length > 0) return { words, timingSource: "whisper" };
	} catch (err) {
		console.warn(
			"[editor_add_voiceover] Whisper sync failed; falling back to even distribution:",
			err,
		);
	}
	return {
		words: evenlyDistribute(script, start, duration),
		timingSource: "even",
	};
}

/**
 * editor_add_voiceover — Synthesize a narration VOICEOVER (Kokoro TTS) from a
 * script and insert it as an audio clip, with auto karaoke captions by default.
 *
 * Unlike editor_add_presenter, this adds NO visible presenter — just the voice
 * track (+ captions) — so it layers narration onto any slideshow/deck without a
 * talking avatar. Caption word-timing is Whisper-aligned to the TTS audio by
 * default (matches Adam/Kokoro pacing); set transcribeForSync:false for the
 * faster even-split approximation.
 */
export async function editorAddVoiceover(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<{
	ok: true;
	clipId: string;
	trackId: string;
	trackNote?: string;
	voiceId: string;
	durationSec: number;
	words: number;
	captionsAdded: boolean;
	translation?: string;
	captionsTrackId?: string;
	captionTimingSource?: "whisper" | "even";
	clearedCaptionCount?: number;
	fontSizeCorrected?: FontSizeCorrection;
}> {
	const store = await getStoreForMutation();
	const script = str(args.script).trim();
	if (!script)
		throw new Error("script is required — the narration text to speak.");
	const voiceId = str(args.voiceId, "af_heart") || "af_heart";
	const start = Math.max(0, num(args.start, 0));
	const speed = Math.max(0.5, Math.min(2, num(args.speed, 1)));
	const exaggeration = Math.max(0, Math.min(1.5, num(args.exaggeration, 0.5)));
	const { resolveSpoken } = await import("@/lib/speech/spoken-script");
	const spoken = await resolveSpoken(script, voiceId, str(args.translation));
	const addCaptions = args.captions !== false;
	// Checked before the narration is made, so a wrong name costs nothing.
	const animationStyle = requireCaptionAnimation(
		str(args.animationStyle) || "word-highlight",
		"animationStyle",
		"editor_add_voiceover",
	);
	// Default ON — even split drifts karaoke vs natural Kokoro/Adam pacing.
	const preferWhisper = args.transcribeForSync !== false;

	report({ phase: "prepare", message: "Loading voice…", progress: 8 });
	await waitForEditorReady();
	const { ensureTTSLoaded, generateTTS } = await import(
		"@/lib/editor/service-bridge"
	);
	const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
	if (!isClonedVoiceId(voiceId)) {
		await ensureTTSLoaded();
	}

	const { blob, duration } = await withSynthHeartbeat(
		report,
		{ phase: "synth", message: "Synthesizing narration…", progress: 35 },
		() => generateTTS(spoken, { voiceId, speed, exaggeration }),
	);

	report({
		phase: "upload",
		message: "Uploading narration audio…",
		progress: 60,
	});
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const contentType = blob.type || "audio/wav";
	const audioUrl = await uploadMediaBlob({
		blob,
		filename: `voiceover-${Date.now()}.${extFromMime(contentType)}`,
		contentType,
		templateId: "editor-voiceover",
		context,
	});

	// Import into the editor media library so it plays live and renders.
	const file = new File([blob], `voiceover.${extFromMime(contentType)}`, {
		type: contentType,
	});
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, audioUrl);

	// A voiceover is one edit made of many: an audio track, a clip, its timing, a
	// caption lane and its cues. Ungrouped, undoing it walked back through the
	// pieces one at a time, each intermediate state worse than either end.
	const history = store.getState().actionHistory;
	history.beginGroup("Add voiceover");
	let row: NewClipRow;
	let clipId: string;
	let captionsAdded = false;
	let captionsTrackId: string | undefined;
	let captionTimingSource: "whisper" | "even" | undefined;
	let clearedCaptionCount = 0;
	let fontSizeCorrected: FontSizeCorrection | undefined;
	try {
		row = await rowForNewClip(store, args.trackId, "audio", () => addTrackAndGet(store, "audio", 0));
		clipId = await addClipAndGet(store, row.trackId, mediaId, start);
		setClipTiming(store, clipId, start, duration, 0);

		// Record what said it, so the human who opens the project after the agent
		// can fix a typo in the Inspector instead of asking for the whole
		// narration again — the same reason the UI path keeps a recipe.
		const { writeVoiceover } = await import("../../editor/ai-scene-ext");
		writeVoiceover(clipId, {
			script,
			...(spoken === script ? {} : { translation: spoken }),
			voiceId,
			speed,
			exaggeration,
			captions: addCaptions,
			status: "done",
		});

		if (addCaptions) {
			report({
				phase: "captions",
				message: "Adding karaoke captions…",
				progress: 75,
			});
			// Drop stale source-transcript / prior karaoke so highlights match this VO.
			clearedCaptionCount = await clearExistingCaptions(store);

			const timed = await wordTimingsForVoiceover(
				blob,
				spoken,
				start,
				duration,
				preferWhisper,
				report,
			);
			const words = timed.words;
			captionTimingSource = timed.timingSource;

			captionsTrackId = await addTrackAndGet(store, "captions");
			const { width, height } = store.getState().project.settings;
			const sized = resolveCaptionFontSize(args.fontSize, { width, height });
			fontSizeCorrected = sized.corrected;
			const subs = buildSubtitlesFromWords(words, {
				wordsPerChunk: Math.round(num(args.wordsPerChunk, 8)),
				maxChunkDuration: num(args.maxChunkDuration, 5),
				trackId: captionsTrackId,
				fontFamily: str(args.fontFamily, "Arial"),
				fontSize: sized.fontSize,
				color: str(args.color, "#ffffff"),
				backgroundColor: str(args.backgroundColor, "rgba(0, 0, 0, 0.7)"),
				position: str(args.position, "bottom") as "top" | "center" | "bottom",
				wordsPerLine: Math.round(num(args.wordsPerLine, 4)),
				lines: Math.round(num(args.lines, 2)),
				animationStyle,
			});
			// One undo step for the whole caption pass, not one per cue.
			await store.getState().addSubtitles(subs as never);
			captionsAdded = true;
		}
	} finally {
		history.endGroup();
	}

	markMcpOwnsStore();
	bumpTimelineDuration(store, start + duration);
	report({ phase: "done", message: "Voiceover added", progress: 100 });
	return {
		ok: true,
		clipId,
		...row,
		voiceId,
		durationSec: duration,
		words: spoken.split(/\s+/).filter(Boolean).length,
		...(spoken === script ? {} : { translation: spoken }),
		captionsAdded,
		...(captionsTrackId ? { captionsTrackId } : {}),
		...(captionTimingSource ? { captionTimingSource } : {}),
		...(clearedCaptionCount > 0 ? { clearedCaptionCount } : {}),
		...(fontSizeCorrected ? { fontSizeCorrected } : {}),
	};
}

const VOICE_NAME_BY_ID = new Map(KOKORO_VOICES.map((v) => [v.id, v.name]));

/**
 * ai_preview_voice — synthesize a short spoken SAMPLE for Kokoro or Chatterbox
 * clone voices and upload each, returning public preview URLs.
 */
export async function aiPreviewVoice(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<{
	ok: true;
	text: string | null;
	samples: Array<{
		voiceId: string;
		name: string;
		text: string;
		previewUrl: string;
		durationSec: number;
	}>;
	errors: string[];
}> {
	const rawIds: unknown = Array.isArray(args.voiceIds)
		? args.voiceIds
		: args.voiceId
			? [args.voiceId]
			: [];
	const voiceIds = (rawIds as unknown[])
		.map((v) => str(v).trim())
		.filter(Boolean);
	if (voiceIds.length === 0) {
		throw new Error(
			"Pass voiceIds (array) or voiceId — Kokoro or clone:{uuid} ids from ai_list_voices.",
		);
	}
	const explicitText = str(args.text).trim().slice(0, 400);
	const speed = Math.max(0.5, Math.min(2, num(args.speed, 1)));

	report({ phase: "prepare", message: "Loading voice engine…", progress: 6 });
	await waitForEditorReady();
	const { ensureTTSLoaded, generateTTS } = await import(
		"@/lib/editor/service-bridge"
	);
	const { clonedVoiceIntroText, voicePreviewText } = await import(
		"@/lib/tts/voice-preview-text"
	);
	const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
	const needsKokoro = voiceIds.some((id) => !isClonedVoiceId(id));
	if (needsKokoro) await ensureTTSLoaded();
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	// A HighLevel workflow's Space has no graphics card: a cloned voice is said on Hugging Face's.
	const speakClone = namesWorkflowSpace(args) ? (await import("../studio-voice")).studioCloneSpeaker(args[WORKFLOW_MACHINE_ARG]) : undefined;

	const samples: Array<{
		voiceId: string;
		name: string;
		text: string;
		previewUrl: string;
		durationSec: number;
	}> = [];
	const errors: string[] = [];

	for (let i = 0; i < voiceIds.length; i++) {
		const voiceId = voiceIds[i];
		const name = VOICE_NAME_BY_ID.get(voiceId) ?? voiceId;
		const sampleText =
			explicitText ||
			(isClonedVoiceId(voiceId)
				? clonedVoiceIntroText(name)
				: voicePreviewText(voiceId));
		const pct = 10 + Math.round((i / voiceIds.length) * 80);
		try {
			const { blob, duration } = await withSynthHeartbeat(
				report,
				{
					phase: "synth",
					message: `Synthesizing preview: ${name} (${i + 1}/${voiceIds.length})…`,
					progress: pct,
				},
				() => generateTTS(sampleText, { voiceId, speed, speakClone }),
			);
			const contentType = blob.type || "audio/wav";
			const previewUrl = await uploadMediaBlob({
				blob,
				filename: `voice-preview-${voiceId}-${Date.now()}.${extFromMime(contentType)}`,
				contentType,
				templateId: "voice-preview",
				context,
			});
			samples.push({
				voiceId,
				name,
				text: sampleText,
				previewUrl,
				durationSec: duration,
			});
		} catch (e) {
			const why = e instanceof Error ? e.message : String(e);
			// One voice is the narration of a workflow's step or an agent's: a person reads this, and an id only tells several apart.
			errors.push(voiceIds.length === 1 ? why : `${voiceId}: ${why}`);
		}
	}

	report({
		phase: "done",
		message: `Generated ${samples.length} preview${samples.length === 1 ? "" : "s"}`,
		progress: 100,
	});
	if (samples.length === 0) {
		throw new Error(
			`${voiceIds.length === 1 ? "The voice could not be made." : "Could not generate any voice previews."} ${errors.join("; ")}`,
		);
	}
	return { ok: true, text: explicitText || null, samples, errors };
}

/**
 * ai_create_cloned_voice — build an account-level Chatterbox clone from sample URLs.
 */
export async function aiCreateClonedVoice(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<{
	ok: true;
	voiceId: string;
	name: string;
	previewUrl: string | null;
}> {
	const name = str(args.name).trim();
	const sampleUrls = (Array.isArray(args.sampleUrls) ? args.sampleUrls : [])
		.map((u) => str(u).trim())
		.filter(Boolean);
	if (!name || sampleUrls.length === 0) {
		throw new Error("name and sampleUrls (non-empty array) are required");
	}
	const language = str(args.language).trim() || "en-US";
	const gender =
		args.gender === "male" || args.gender === "female" ? args.gender : null;
	const exaggeration = Math.max(0, Math.min(1.5, num(args.exaggeration, 0.5)));

	report({
		phase: "prepare",
		message: "Loading Chatterbox (~1.5 GB first time)…",
		progress: 5,
	});

	const {
		decodeAudioTo24kHz,
		MAX_CLONE_REFERENCE_SEC,
		concatFloat32,
		encodeWavMonoFromFloat32,
		generateChatterboxSpeech,
		ensureChatterboxLoaded,
	} = await import("@/lib/tts/chatterbox-client");
	const { uploadCloneSample } = await import("@/lib/tts/upload-clone-sample");

	await withSynthHeartbeat(
		report,
		{ phase: "load", message: "Downloading Chatterbox model…", progress: 15 },
		() => ensureChatterboxLoaded(),
	);

	report({ phase: "encode", message: "Processing samples…", progress: 40 });
	// A long recording's usable passage is rarely its opening seconds, so a caller
	// can point at one. Only that window is read: the decode is bounded by ffmpeg
	// before it starts, which is what makes a multi-hundred-megabyte sample workable
	// rather than an out-of-memory crash.
	const startSec = Math.max(0, num(args.startSec, 0));
	const windowSec = num(args.durationSec, 0);
	const { resolveSourceManifest } = await import("@/lib/source/manifest");
	const manifest = await resolveSourceManifest({
		provider: str(args.provider) || undefined,
		fileId: str(args.sourceFileId) || undefined,
		parts: args.parts,
		totalDurationSec: args.totalDurationSec,
	});

	const decoded: Float32Array[] = [];
	for (const url of sampleUrls) {
		let readUrl = url;
		let readStart = startSec;
		// A sample that was uploaded in parts has a URL addressing part 1 only, so a
		// passage past that part has to be read from the part that holds it.
		if (manifest && manifest.parts.length > 1) {
			const { resolveWindowToPart } = await import(
				"@/lib/bulk-generate/source-parts"
			);
			const resolved = resolveWindowToPart(
				manifest.parts,
				startSec,
				startSec + (windowSec > 0 ? windowSec : MAX_CLONE_REFERENCE_SEC),
			);
			if (resolved?.part.url) {
				readUrl = resolved.part.url;
				readStart = resolved.localStartSec;
			}
		}
		decoded.push(
			await decodeAudioTo24kHz(readUrl, {
				startSec: readStart,
				...(windowSec > 0 ? { maxSeconds: windowSec } : {}),
			}),
		);
	}
	const merged = concatFloat32(decoded, 0.15);
	const referenceAudioUrl = await uploadCloneSample(
		encodeWavMonoFromFloat32(merged),
		`clone-ref-${Date.now()}.wav`,
	);

	report({ phase: "preview", message: "Generating preview…", progress: 70 });
	const { clonedVoiceIntroText } = await import("@/lib/tts/voice-preview-text");
	const previewText = clonedVoiceIntroText(name);
	const { blob: previewBlob } = await withSynthHeartbeat(
		report,
		{ phase: "preview", message: "Synthesizing clone preview…", progress: 80 },
		() =>
			generateChatterboxSpeech(previewText, {
				speakerId: `temp-${Date.now()}`,
				referenceAudioUrl,
				exaggeration,
			}),
	);
	const previewUrl = await uploadCloneSample(
		previewBlob,
		`clone-preview-${Date.now()}.wav`,
	);

	report({ phase: "save", message: "Saving voice…", progress: 90 });
	const res = await fetch("/api/cloned-voices", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			name,
			language,
			gender,
			referenceAudioUrl,
			sampleUrls,
			previewUrl,
			exaggeration,
		}),
	});
	const json = await res.json();
	if (!res.ok) throw new Error(json.error || "Failed to save cloned voice");

	report({ phase: "done", message: "Cloned voice ready", progress: 100 });
	return {
		ok: true,
		voiceId: json.voice.id as string,
		name: json.voice.name as string,
		previewUrl: (json.voice.previewUrl as string) ?? previewUrl,
	};
}
