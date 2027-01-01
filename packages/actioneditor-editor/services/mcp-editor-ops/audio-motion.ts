/**
 * Audio, sounds, speed, motion tracking and auto edit.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type {
	Effect,
	MoodTag,
	SoundItem,
	SoundLibraryFilter,
} from "@actioneditor/core";
import {
	CHAINED_AUDIO_EFFECT_TYPES,
	getBeatSyncEngine,
	getSpeedEngine,
	MOOD_TAGS,
	MUSIC_GENRES,
	readClipPan,
	readClipSpeed,
	SFX_CATEGORIES,
	SPEED_MAX,
	SPEED_MIN,
} from "@actioneditor/core";
import { tileMusicBed } from "../../editor/generate/music-bed";
import { commitPendingClipHistory } from "../../stores/project-store";
import {
	num,
	requireNum,
	requireOneOf,
	requireStr,
	str,
} from "../mcp-arg-coercion";
import {
	type MediaEditorContext,
	type NewClipRow,
	type Report,
	addClipAndGet,
	addTrackAndGet,
	bumpTimelineDuration,
	extFromMime,
	getStoreForMutation,
	importAndGetMediaId,
	markMcpOwnsStore,
	noop,
	rowForNewClip,
	setClipTiming,
	setMediaOriginalUrl,
	withSynthHeartbeat,
} from "./shared";
import { soundAsSaid } from "./sound-choice";
import { unwrap } from "./timeline";
import {
	prepareDuckingArg,
	findClipOrThrow,
	normalizeAudioEffectParams,
	parseAutomationPoints,
	parseFreezeFrames,
	parseSpeedKeyframes,
} from "./content";

/**
 * Everything about how a clip SOUNDS: level, pan, fades, a volume envelope, the
 * DSP chain, and ducking against a trigger track.
 *
 * One tool rather than six because these are one concern from the caller's side,
 * and because several of them interact — ducking writes the volume envelope, so a
 * caller who sets both in one call needs a defined order rather than whichever
 * request landed second.
 */
export async function editorSetAudio(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const clipId = requireStr(args.clipId, "clipId", "editor_set_audio");
	const clip = findClipOrThrow(store, clipId);

	const s = () => store.getState();
	const applied: string[] = [];

	// Read before anything is changed: what cannot be done is refused as a whole.
	// "Too loud" came with a volume and a ducking that found no voice, was told as
	// failed, and had changed the volume. An unknown effect had emptied the chain.
	// 0..4 rather than 0..1: the fader allows up to about +12dB, matching the
	// mixer's range, and clamping to 1 would silently cap a deliberate boost.
	const volume =
		args.volume === undefined
			? null
			: Math.max(0, Math.min(4, requireNum(args.volume, "volume", "editor_set_audio")));
	const pan =
		args.pan === undefined
			? null
			: Math.max(-1, Math.min(1, requireNum(args.pan, "pan", "editor_set_audio")));
	if (args.effects !== undefined && !Array.isArray(args.effects)) {
		throw new Error("effects must be an array of { type, params?, enabled? }");
	}
	const effects = (args.effects as Array<Record<string, unknown>> | undefined)?.map((entry, index) => {
		const type = requireOneOf(
			entry?.type,
			CHAINED_AUDIO_EFFECT_TYPES,
			"effects[].type",
			"editor_set_audio",
		);
		return {
			id: `${type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
			type,
			params: normalizeAudioEffectParams(type, entry.params),
			enabled: entry.enabled !== false,
		} as unknown as Effect;
	});
	const points =
		args.volumeAutomation === undefined || args.volumeAutomation === null
			? null
			: parseAutomationPoints(args.volumeAutomation, clip.duration);
	const duck =
		args.ducking === undefined
			? null
			: await prepareDuckingArg(store, clipId, args.ducking, report);

	// ── level and pan ─────────────────────────────────────────────────────────
	if (volume !== null) {
		if (!s().setClipVolume(clipId, volume)) {
			throw new Error(
				`Could not set the volume on ${clipId} — its track may be locked.`,
			);
		}
		applied.push("volume");
	}

	if (pan !== null) {
		if (!s().setClipPan(clipId, pan)) {
			throw new Error(
				`Could not set the pan on ${clipId} — its track may be locked.`,
			);
		}
		applied.push("pan");
	}

	// ── fades ─────────────────────────────────────────────────────────────────
	if (args.fadeIn !== undefined || args.fadeOut !== undefined) {
		const fadeIn =
			args.fadeIn === undefined ? clip.fade?.fadeIn : num(args.fadeIn, 0);
		const fadeOut =
			args.fadeOut === undefined ? clip.fade?.fadeOut : num(args.fadeOut, 0);
		// The store holds each fade to the clip's length (a longer one would ramp
		// past the clip's end and never reach full level) and runs it through the
		// action executor, so it has a real inverse in the undo history. The
		// Inspector's Fade in / Fade out inputs call the same action.
		const result = await s().setClipAudioFade(clipId, {
			fadeIn: fadeIn ?? 0,
			fadeOut: fadeOut ?? 0,
		});
		unwrap(result, `Could not set the fades on ${clipId}`);
		applied.push("fade");
	}

	// ── the DSP chain ─────────────────────────────────────────────────────────
	if (effects) {
		// Replacing by default keeps a retry idempotent; appending would stack a
		// second compressor on every attempt.
		const replace = args.replaceEffects !== false;
		if (replace) {
			for (const existing of s().getAudioEffects(clipId)) {
				// Ducking lives in this list as persistence for its settings, and its
				// audio is the volume envelope. Dropping it here would leave the
				// envelope in place with nothing recording why.
				if (existing.type === "ducking") continue;
				s().removeAudioEffect(clipId, existing.id);
			}
		}

		for (const effect of effects) {
			if (!s().addAudioEffect(clipId, effect)) {
				throw new Error(`Could not add the "${effect.type}" effect to ${clipId}.`);
			}
		}
		applied.push(replace ? "effects (replaced)" : "effects (appended)");
	}

	// ── volume envelope ───────────────────────────────────────────────────────
	if (args.volumeAutomation === null) {
		s().setClipVolumeAutomation(clipId, null);
		applied.push("volumeAutomation (cleared)");
	} else if (points) {
		if (!s().setClipVolumeAutomation(clipId, points)) {
			throw new Error(`Could not set the volume envelope on ${clipId}.`);
		}
		applied.push("volumeAutomation");
	}

	// ── ducking ───────────────────────────────────────────────────────────────
	// Last, deliberately: ducking WRITES the volume envelope, so running it after
	// an explicit `volumeAutomation` in the same call means the more specific
	// request wins rather than the ordering being accidental.
	let ducking: unknown = null;
	if (duck) {
		ducking = duck();
		applied.push(
			args.ducking === null || args.ducking === false
				? "ducking (removed)"
				: "ducking",
		);
	}

	if (applied.length === 0) {
		throw new Error(
			"editor_set_audio needs at least one of: volume, pan, fadeIn, fadeOut, effects, volumeAutomation, ducking. For track-level volume/pan/mute/solo use editor_edit_track.",
		);
	}

	commitPendingClipHistory();

	const updated = findClipOrThrow(store, clipId);
	return {
		ok: true,
		clipId,
		applied,
		volume: updated.volume,
		pan: readClipPan(updated),
		fade: updated.fade ?? null,
		effects: s()
			.getAudioEffects(clipId)
			.map((e) => ({
				id: e.id,
				type: e.type,
				enabled: e.enabled,
				params: e.params,
			})),
		automationPointCount: updated.automation?.volume?.length ?? 0,
		ducking,
	};
}

/** The operations {@link editorAddSound} understands. */
const SOUND_OPS = ["list", "add"] as const;

const SOUND_CATEGORIES = [
	"music",
	"sfx",
	"ambient",
	"vocals",
	"foley",
] as const;

/** How many catalog entries one `list` returns before it needs narrowing. */
const SOUND_LIST_LIMIT = 40;

/** Over two hours of music, 16 s at a time: more is a length in milliseconds. */
const MOST_PIECES = 500;

/**
 * editor_add_sound — the built-in music and SFX catalog.
 *
 * Two ops rather than one: the catalog is generated in the browser at runtime, so
 * an agent has no way to know an id exists. Without `list` the only usable call
 * would be a guess, which is why this is a discovery tool that also inserts.
 * An `add` that names no id takes the sound that fits what it says of it
 * (sound-choice.ts), and music asked for longer than it lasts is repeated.
 *
 * `add` uploads the generated WAV like any other produced media. The blobs live
 * in this tab's engine only, so a template saved with a catalog sound and opened
 * anywhere else would have a clip pointing at nothing.
 */
export async function editorAddSound(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = requireOneOf(args.op, SOUND_OPS, "op", "editor_add_sound");

	const { useEngineStore } = await import("../../stores/engine-store");
	const engine = await useEngineStore.getState().getSoundLibraryEngine();

	const describeSound = (sound: SoundItem) => ({
		soundId: sound.id,
		name: sound.name,
		category: sound.category,
		subcategory: sound.subcategory,
		durationSec: Math.round(sound.duration * 100) / 100,
		...(sound.bpm ? { bpm: sound.bpm } : {}),
		...(sound.mood?.length ? { mood: sound.mood } : {}),
		tags: sound.tags,
	});

	const category =
		args.category === undefined
			? undefined
			: requireOneOf(args.category, SOUND_CATEGORIES, "category", "editor_add_sound");

	if (op === "list") {
		const moodArg = Array.isArray(args.mood)
			? args.mood
			: args.mood === undefined
				? []
				: [args.mood];
		const moods = moodArg.map((m) =>
			requireOneOf(
				m,
				MOOD_TAGS.map((t) => t.id),
				"mood",
				"list",
			),
		) as MoodTag[];

		const filter: SoundLibraryFilter = {
			category,
			subcategory: (str(args.subcategory) ||
				undefined) as SoundLibraryFilter["subcategory"],
			mood: moods.length > 0 ? moods : undefined,
			searchQuery: str(args.search) || undefined,
			minDuration:
				args.minDuration === undefined ? undefined : num(args.minDuration, 0),
			maxDuration:
				args.maxDuration === undefined ? undefined : num(args.maxDuration, 0),
			minBpm: args.minBpm === undefined ? undefined : num(args.minBpm, 0),
			maxBpm: args.maxBpm === undefined ? undefined : num(args.maxBpm, 0),
		};
		const matches = engine.search(filter);

		const limit = Math.max(
			1,
			Math.min(200, Math.round(num(args.limit, SOUND_LIST_LIMIT))),
		);
		return {
			ok: true,
			op,
			count: matches.length,
			sounds: matches.slice(0, limit).map(describeSound),
			truncated: matches.length > limit,
			// The facets are what make a second, narrower call possible without
			// listing the whole catalog again.
			facets: {
				categories: [...SOUND_CATEGORIES],
				musicGenres: MUSIC_GENRES.map((g) => g.id),
				sfxCategories: SFX_CATEGORIES.map((c) => c.id),
				moods: MOOD_TAGS.map((m) => m.id),
			},
			nextStep:
				matches.length === 0
					? "Nothing matched — widen the filter, or call with no filter to see the whole catalog."
					: "Insert one with op:'add' and its soundId.",
		};
	}

	const named = str(args.soundId);
	const said = [args.subcategory, args.mood, args.search].flat().map((one) => str(one)).filter(Boolean);
	if (!named && !category && !said.length) {
		throw new Error("editor_add_sound add requires soundId, or what kind of sound it is: category, subcategory, mood, search.");
	}
	const sound = named ? engine.getSound(named) : soundAsSaid(engine.search({ category }), said);
	if (!sound && !named) {
		const kinds = category === "music" ? MUSIC_GENRES : SFX_CATEGORIES;
		throw new Error(`Nothing in the catalog fits "${said.join(", ") || category}". There is: ${kinds.filter(({ id }) => engine.search({ category, subcategory: id }).length > 0).map(({ id }) => id).join(", ")}. op:'list' shows every sound.`);
	}
	const soundId = sound?.id ?? named;
	if (!sound) {
		const near = engine
			.search({ searchQuery: soundId })
			.slice(0, 5)
			.map((m) => m.id);
		throw new Error(
			`No sound "${soundId}" in the catalog.${
				near.length > 0
					? ` Close matches: ${near.join(", ")}.`
					: " op:'list' shows what is available."
			}`,
		);
	}
	const starts = (Array.isArray(args.start) && args.start.length ? args.start : [args.start]).map((one) => Math.max(0, num(one, 0)));
	const [start] = starts;
	// The catalog's own duration, so a 0.5s whoosh does not become a 5s clip of
	// mostly silence.
	const duration = Math.max(0.1, num(args.duration, sound.duration));
	// Music of 16 s under a minute of video fell silent after 16 s.
	const goesOn = (sound.category === "music" || sound.category === "ambient") && duration > sound.duration + 0.05;
	const pieces = goesOn ? tileMusicBed(duration, sound.duration) : [{ start: 0, duration }];
	if (pieces.length > MOST_PIECES) throw new Error(`duration is in seconds: ${duration} would repeat "${sound.name}" ${pieces.length} times.`);
	// A built-in sound is synthesized the first time it is used.
	report({ phase: "prepare", message: `Making ${sound.name}…`, progress: 10 });
	const blob = await engine.getSoundBlob(soundId);
	if (!blob) {
		throw new Error(
			`"${soundId}" is in the catalog but its audio did not synthesize in this tab. Retry, or pick another sound with op:'list'.`,
		);
	}

	report({
		phase: "upload",
		message: `Uploading ${sound.name}…`,
		progress: 45,
	});
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const contentType = blob.type || "audio/wav";
	const url = await uploadMediaBlob({
		blob,
		filename: `${soundId}.${extFromMime(contentType)}`,
		contentType,
		templateId: "editor-sound",
		context,
	});

	const file = new File([blob], `${sound.name}.${extFromMime(contentType)}`, {
		type: contentType,
	});
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, url);

	const volume =
		args.volume === undefined
			? undefined
			: Math.max(0, Math.min(4, num(args.volume, 1)));
	const [fadeIn, fadeOut] = [args.fadeIn, args.fadeOut].map((seconds) => Math.max(0, num(seconds, 0)));

	// A track, a clip, its timing and its level are one edit, so one undo step.
	const history = s().actionHistory;
	history.beginGroup(`Add ${sound.name}`);
	let row: NewClipRow;
	const clipIds: string[] = [];
	try {
		row = await rowForNewClip(store, args.trackId, "audio", () => addTrackAndGet(store, "audio", 0));
		for (const [i, piece] of starts.flatMap((from) => pieces.map((one) => ({ ...one, start: from + one.start }))).entries()) {
			const clipId = await addClipAndGet(store, row.trackId, mediaId, piece.start);
			setClipTiming(store, clipId, piece.start, piece.duration, 0);
			if (volume !== undefined) s().setClipVolume(clipId, volume);
			// Repeated music comes in with its first piece and goes away with its last.
			const fades = { fadeIn: i % pieces.length === 0 ? fadeIn : 0, fadeOut: (i + 1) % pieces.length === 0 ? fadeOut : 0 };
			if (fades.fadeIn || fades.fadeOut) unwrap(await s().setClipAudioFade(clipId, fades), `Could not set the fades on ${clipId}`);
			clipIds.push(clipId);
		}
	} finally {
		history.endGroup();
	}

	markMcpOwnsStore();
	bumpTimelineDuration(store, Math.max(...starts) + duration);
	report({ phase: "done", message: `${sound.name} added`, progress: 100 });
	return {
		ok: true,
		op,
		...describeSound(sound),
		mediaId,
		url,
		clipId: clipIds[0],
		// One after the other, or one at each start.
		...(clipIds.length > 1 ? { clipIds } : {}),
		...row,
		start,
		duration,
		...(volume === undefined ? {} : { volume }),
		...(fadeIn ? { fadeIn } : {}),
		...(fadeOut ? { fadeOut } : {}),
		nextStep:
			"Shape it with editor_set_audio (fades, ducking under narration, EQ) or editor_edit_clip trim.",
	};
}

/**
 * editor_set_speed — retime a clip: constant rate, reverse, ramp, freezes, pitch.
 *
 * Speed is written through the store action rather than the engine directly, so the
 * clip's own `speed`/`reversed`/`duration` and the engine's ramp state stay in
 * agreement; the two used to disagree, and a clip retimed one way played its
 * picture at the new rate and its sound at the old one.
 *
 * Ramps and freezes are replaced wholesale rather than merged. An agent retrying a
 * call after a timeout would otherwise end up with the ramp applied twice, and
 * there is no stable id an agent could use to address an individual keyframe.
 */
export async function editorSetSpeed(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const clipId = requireStr(args.clipId, "clipId", "editor_set_speed");
	const clip = findClipOrThrow(store, clipId);

	const s = () => store.getState();
	const engine = getSpeedEngine();
	const applied: string[] = [];
	const span = Math.max(0, clip.outPoint - clip.inPoint) || clip.duration;

	// Asked for before anything is changed. "Freeze the last frame" came as speed 0 with a freeze where the clip had
	// ended: it was made ten times as long, no frame was held, and the answer was "ok" (Qwen 3.5 4B, 2026-12-31).
	if (typeof args.speed === "number" && args.speed <= 0) {
		throw new Error(`speed ${args.speed} is none: 1 is as it was recorded and ${SPEED_MIN} the slowest. To hold one frame leave speed out and send freezeFrames.`);
	}
	if (args.freezeFrames !== undefined) {
		const plays = typeof args.speed === "number" ? span / Math.min(SPEED_MAX, Math.max(SPEED_MIN, args.speed)) : clip.duration;
		const held = Array.isArray(args.freezeFrames) ? args.freezeFrames.map((one) => Number((one as { time?: unknown } | null)?.time)) : [];
		const late = held.find((time) => time >= plays - 0.001);
		if (late !== undefined) {
			throw new Error(`No frame of ${clipId} plays at ${late} s: \`time\` counts from the start of the clip, which is ${Number(plays.toFixed(2))} s long. To hold its last frame, first make it longer (editor_edit_clip trim, a later outPoint), then freeze just before the end it had.`);
		}
	}

	// The engine needs an entry before keyframes or freezes can be added to it, and
	// its `originalDuration` is the clip's source span — what a ramp is measured
	// against, and what the effective duration is integrated over.
	engine.initializeClip(clipId, span);

	if (args.speed !== undefined || args.reversed !== undefined) {
		const speed =
			args.speed === undefined
				? undefined
				: Math.max(
						SPEED_MIN,
						Math.min(
							SPEED_MAX,
							requireNum(args.speed, "speed", "editor_set_speed"),
						),
					);
		const reversed =
			args.reversed === undefined ? undefined : args.reversed === true;

		if (
			!s().setClipSpeed(clipId, {
				speed,
				reversed,
				affectLinkedAudio: args.affectLinkedAudio !== false,
			})
		) {
			throw new Error(`Could not retime ${clipId} — its track may be locked.`);
		}
		if (speed !== undefined) applied.push("speed");
		if (reversed !== undefined) applied.push("reversed");
	}

	if (args.keyframes !== undefined) {
		for (const existing of engine.getSpeedKeyframes(clipId)) {
			engine.removeSpeedKeyframe(clipId, existing.id);
		}
		const points = parseSpeedKeyframes(args.keyframes, clip);
		for (const point of points) {
			engine.addSpeedKeyframe(clipId, point.time, point.speed, point.easing);
		}
		applied.push(points.length === 0 ? "keyframes (cleared)" : "keyframes");
	}

	if (args.freezeFrames !== undefined) {
		for (const existing of engine.getFreezeFrames(clipId)) {
			engine.removeFreezeFrame(clipId, existing.id);
		}
		const freezes = parseFreezeFrames(args.freezeFrames, clip);
		for (const freeze of freezes) {
			// The frame held is the one that would have played at that point, which is
			// what an agent asking to "freeze at 2s" means. In a clip that plays at
			// twice its speed that is the one of second 4.
			engine.createFreezeFrame(
				clipId,
				engine.getSourceTimeAtPlaybackTime(clipId, freeze.time),
				freeze.time,
				freeze.duration,
			);
		}
		applied.push(
			freezes.length === 0 ? "freezeFrames (cleared)" : "freezeFrames",
		);
	}

	if (args.pitchCorrection !== undefined) {
		engine.setPitchCorrection(clipId, args.pitchCorrection === true);
		applied.push("pitchCorrection");
	}

	if (applied.length === 0) {
		throw new Error(
			"editor_set_speed needs at least one of: speed, reversed, keyframes, freezeFrames, pitchCorrection.",
		);
	}

	// Ramps and freezes live only in the engine, so there is no project field to
	// change — nudge `modifiedAt` so the preview re-renders and autosave picks it up.
	const { project } = s();
	store.setState({ project: { ...project, modifiedAt: Date.now() } });

	commitPendingClipHistory();

	const updated = findClipOrThrow(store, clipId);
	const { speed, reversed } = readClipSpeed(updated);
	return {
		ok: true,
		clipId,
		applied,
		speed,
		reversed,
		duration: updated.duration,
		keyframes: engine.getSpeedKeyframes(clipId).map((kf) => ({
			id: kf.id,
			time: kf.time,
			speed: kf.speed,
			easing: kf.easing,
		})),
		freezeFrames: engine.getFreezeFrames(clipId).map((ff) => ({
			id: ff.id,
			time: ff.startTime,
			duration: ff.duration,
		})),
		pitchCorrection: engine.isPitchCorrectionEnabled(clipId),
		effectiveDuration: engine.getEffectiveDuration(clipId),
	};
}

/** The operations {@link editorTrackMotion} understands. */
const TRACK_MOTION_OPS = ["track", "attach", "detach", "list"] as const;

/** Tool-facing algorithm names, mapped to the engine's. */
const TRACK_ALGORITHMS = ["opticalFlow", "face"] as const;

/**
 * editor_track_motion — track an object and pin clips to it.
 *
 * Tracking is the one editor feature an agent cannot approximate by hand: it
 * needs a decode pass over the clip and a real optical-flow solve. The result is
 * saved with the project, so a track is analysed once and reused.
 *
 * Regions arrive in source pixels rather than canvas fractions. That is the odd
 * one out among these tools, and it is deliberate: a track is computed against
 * decoded video frames, so anything else would need a conversion that silently
 * goes wrong when the clip is scaled or cropped on the canvas.
 */
export async function editorTrackMotion(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const op =
		args.op === undefined
			? "track"
			: requireOneOf(args.op, TRACK_MOTION_OPS, "op", "editor_track_motion");

	const { getMotionTrackingBridge } = await import(
		"../../bridges/motion-tracking-bridge"
	);
	const bridge = getMotionTrackingBridge();

	const summarize = (data: {
		trackId: string;
		clipId: string;
		frameRate: number;
		algorithm?: string;
		keyframes: { frame: number }[];
		confidence: number[];
		lostFrames: number[];
		reseeds?: number;
	}) => ({
		trackId: data.trackId,
		clipId: data.clipId,
		algorithm: data.algorithm,
		frameRate: data.frameRate,
		keyframeCount: data.keyframes.length,
		startFrame: data.keyframes[0]?.frame ?? 0,
		endFrame: data.keyframes[data.keyframes.length - 1]?.frame ?? 0,
		averageConfidence:
			data.confidence.length > 0
				? Math.round(
						(data.confidence.reduce((sum, c) => sum + c, 0) /
							data.confidence.length) *
							100,
					) / 100
				: 0,
		lostFrames: data.lostFrames,
		reseeds: data.reseeds ?? 0,
	});

	if (op === "list") {
		const clipId = requireStr(
			args.clipId,
			"clipId",
			"editor_track_motion list",
		);
		findClipOrThrow(store, clipId);
		return {
			ok: true,
			op,
			clipId,
			tracks: bridge.getTrackingDataForClip(clipId).map(summarize),
		};
	}

	if (op === "detach") {
		const elementId = requireStr(
			args.elementId,
			"elementId",
			"editor_track_motion detach",
		);
		const { releaseClip } = await import("../../editor/motion/apply-motion");
		await releaseClip(elementId);
		return { ok: true, op, elementId };
	}

	if (op === "attach") {
		const elementId = requireStr(
			args.elementId,
			"elementId",
			"editor_track_motion attach",
		);

		let trackId =
			args.trackId === undefined
				? null
				: requireStr(args.trackId, "trackId", "editor_track_motion attach");
		if (!trackId) {
			const clipId = requireStr(
				args.clipId,
				"clipId (or trackId)",
				"editor_track_motion attach",
			);
			const tracks = bridge.getTrackingDataForClip(clipId);
			if (tracks.length === 0) {
				throw new Error(
					`No motion track on ${clipId} yet. Run editor_track_motion with op "track" first.`,
				);
			}
			trackId = tracks[tracks.length - 1].trackId;
		}

		if (!bridge.getTrack(trackId)) {
			throw new Error(`No motion track "${trackId}". editor_track_motion with op "list" and the footage's clipId has them.`);
		}
		const { pinClip } = await import("../../editor/motion/apply-motion");
		const side = (value: unknown) => (value === undefined ? undefined : num(value, 0));
		const asked = { x: side(args.offsetX), y: side(args.offsetY) };
		const follows = await pinClip(elementId, trackId, {
			// Neither side named puts the clip on the object, one alone moves it along that side.
			offset: asked.x === undefined && asked.y === undefined ? undefined : asked,
			applyScale: args.applyScale !== false,
			applyRotation: args.applyRotation !== false,
		});
		const offset = bridge.getAttachment(elementId)?.offset ?? { x: 0, y: 0 };
		return { ok: true, op, trackId, elementId, offsetX: offset.x, offsetY: offset.y, follows };
	}

	// ── track ─────────────────────────────────────────────────────────────────
	const clipId = requireStr(args.clipId, "clipId", "editor_track_motion");
	const clip = findClipOrThrow(store, clipId);
	const media = store.getState().getMediaItem(clip.mediaId);
	if (media && media.type !== "video") {
		throw new Error(
			`${clipId} is ${media.type}, which has no motion to track. Pass a video clip.`,
		);
	}

	// Source pixels, so the region is bounded by the media rather than the canvas.
	const sourceWidth = media?.metadata.width || 1920;
	const sourceHeight = media?.metadata.height || 1080;
	const width = Math.max(
		8,
		Math.min(sourceWidth, num(args.width, Math.round(sourceWidth * 0.2))),
	);
	const height = Math.max(
		8,
		Math.min(sourceHeight, num(args.height, Math.round(sourceHeight * 0.2))),
	);
	const region = {
		x: Math.max(
			0,
			Math.min(sourceWidth - width, num(args.x, (sourceWidth - width) / 2)),
		),
		y: Math.max(
			0,
			Math.min(sourceHeight - height, num(args.y, (sourceHeight - height) / 2)),
		),
		width,
		height,
	};

	const algorithm = requireOneOf(
		args.algorithm ?? "opticalFlow",
		TRACK_ALGORITHMS,
		"algorithm",
		"editor_track_motion",
	);

	const unsubscribe = bridge.subscribe((state) => {
		if (!state.isTracking) return;
		report({
			phase: "track",
			message: `Tracking ${clipId}`,
			progress: Math.max(0, Math.min(1, state.progress / 100)),
		});
	});

	try {
		const data = await withSynthHeartbeat(
			report,
			{
				phase: "track",
				message: `Decoding ${clipId} to track motion`,
				progress: 0.05,
			},
			() =>
				bridge.trackClip(clipId, region, {
					algorithm: algorithm === "face" ? "face" : "optical-flow",
					startFrame: Math.max(0, Math.round(num(args.startFrame, 0))),
					maxSeconds: Math.max(0.5, Math.min(120, num(args.maxSeconds, 10))),
					smoothing: Math.max(
						0,
						Math.min(30, Math.round(num(args.smoothing, 0))),
					),
					confidenceThreshold: Math.max(
						0,
						Math.min(1, num(args.confidenceThreshold, 0.7)),
					),
				}),
		);

		const { project } = store.getState();
		store.setState({ project: { ...project, modifiedAt: Date.now() } });

		return { ok: true, op, region, ...summarize(data) };
	} finally {
		unsubscribe();
	}
}

/** The operations {@link editorAutoEdit} understands. */
const AUTO_EDIT_OPS = [
	"analyzeSilence",
	"cutSilence",
	"analyzeBeats",
	"splitOnBeats",
	"syncToBeats",
] as const;

/**
 * editor_auto_edit — the automatic editing passes: silence cutting and beat sync.
 *
 * These are the two features an agent is most likely to want and least able to do
 * by hand: finding silence means decoding the audio, and cutting it means a
 * split/split/ripple-delete dance per gap in reverse time order. Both were
 * previously reachable only from the Inspector.
 *
 * Everything here goes through the same bridges the panels use rather than
 * reimplementing the passes, so an agent's cut and a user's cut are the same edit.
 * Each op is wrapped in one undo group: a silence pass over a three-minute take can
 * make forty edits, and undoing that one split at a time is not an undo.
 */
export async function editorAutoEdit(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const op = requireOneOf(args.op, AUTO_EDIT_OPS, "op", "editor_auto_edit");
	const s = () => store.getState();

	const { getSilenceCutBridge, DEFAULT_SILENCE_SETTINGS } = await import(
		"../../bridges/silence-cut-bridge"
	);
	const { getBeatSyncBridge } = await import("../../bridges/beat-sync-bridge");

	// ── silence ───────────────────────────────────────────────────────────────
	if (op === "analyzeSilence" || op === "cutSilence") {
		const clipId = requireStr(args.clipId, "clipId", `editor_auto_edit ${op}`);
		findClipOrThrow(store, clipId);

		const settings = {
			// dBFS, so more negative is quieter. Clamped to 0 because a positive
			// threshold would mark the entire clip silent and delete it.
			threshold: Math.max(
				-80,
				Math.min(0, num(args.threshold, DEFAULT_SILENCE_SETTINGS.threshold)),
			),
			minSilenceDuration: Math.max(
				0.05,
				num(
					args.minSilenceDuration,
					DEFAULT_SILENCE_SETTINGS.minSilenceDuration,
				),
			),
			paddingBefore: Math.max(
				0,
				num(args.paddingBefore, DEFAULT_SILENCE_SETTINGS.paddingBefore),
			),
			paddingAfter: Math.max(
				0,
				num(args.paddingAfter, DEFAULT_SILENCE_SETTINGS.paddingAfter),
			),
		};

		const bridge = getSilenceCutBridge();
		const analysis = await withSynthHeartbeat(
			report,
			{
				phase: "analyze",
				message: "Analysing audio for silence",
				progress: 0.1,
			},
			() =>
				bridge.analyzeClip(clipId, settings, (progress, message) =>
					report({ phase: "analyze", message, progress: progress / 100 }),
				),
		);

		if (op === "analyzeSilence") {
			return {
				ok: true,
				op,
				clipId,
				silentRegions: analysis.silentRegions,
				totalSilenceDuration: analysis.totalSilenceDuration,
				clipDuration: analysis.clipDuration,
				settings,
			};
		}

		if (analysis.silentRegions.length === 0) {
			return {
				ok: true,
				op,
				clipId,
				cutCount: 0,
				removedDuration: 0,
				silentRegions: [],
				// Said plainly, because "cut 0 regions" reads as a failure otherwise and
				// an agent will retry with a harsher threshold when it needn't.
				note: "No silence met the threshold, so nothing was cut. Raise `threshold` toward 0 or lower `minSilenceDuration` to cut more.",
			};
		}

		const result = await withSynthHeartbeat(
			report,
			{ phase: "cut", message: "Cutting silence", progress: 0.2 },
			() =>
				bridge.cutSilence(clipId, analysis.silentRegions, (progress, message) =>
					report({ phase: "cut", message, progress: progress / 100 }),
				),
		);
		if (!result.success) {
			throw new Error(
				`Could not cut silence from ${clipId}: ${result.error ?? "unknown error"}`,
			);
		}

		commitPendingClipHistory();
		return {
			ok: true,
			op,
			clipId,
			cutCount: analysis.silentRegions.length,
			removedDuration: analysis.totalSilenceDuration,
			silentRegions: analysis.silentRegions,
		};
	}

	// ── beats ─────────────────────────────────────────────────────────────────
	const beats = getBeatSyncBridge();

	if (op === "analyzeBeats") {
		const clipId = requireStr(
			args.clipId,
			"clipId",
			"editor_auto_edit analyzeBeats",
		);
		const clip = findClipOrThrow(store, clipId);

		if (args.bpm !== undefined) {
			// A stated tempo skips detection entirely. Worth having: detection returns
			// 120bpm at zero confidence when it can't find a pulse, and a user who
			// knows the track's tempo shouldn't be stuck with that.
			const bpm = Math.max(
				20,
				Math.min(300, requireNum(args.bpm, "bpm", "editor_auto_edit")),
			);
			const markers = beats.generateManualBeatMarkers(
				bpm,
				clip.duration,
				clip.startTime,
			);
			return {
				ok: true,
				op,
				clipId,
				bpm,
				confidence: 1,
				beatCount: markers.length,
				downbeatCount: markers.filter((m) => m.isDownbeat).length,
				source: "stated",
			};
		}

		const media = s().getMediaItem(clip.mediaId);
		if (!media?.blob) {
			throw new Error(
				`No audio available for ${clipId}. Its media has no local blob — call editor_begin so the media is hydrated, or pass an explicit bpm.`,
			);
		}

		const analysis = await withSynthHeartbeat(
			report,
			{ phase: "analyze", message: "Detecting tempo and beats", progress: 0.1 },
			() => beats.analyzeAudioFromBlob(media.blob as Blob, clipId),
		);

		return {
			ok: true,
			op,
			clipId,
			bpm: analysis.bpm,
			confidence: analysis.confidence,
			beatCount: analysis.beats.length,
			downbeatCount: analysis.downbeats.length,
			source: "detected",
			...(analysis.confidence < 0.5
				? {
						note: "Low confidence — the tempo is a guess. Pass an explicit bpm if you know the track's tempo.",
					}
				: {}),
		};
	}

	const markers = beats.getState().beatMarkers;
	if (markers.length === 0) {
		throw new Error(
			`editor_auto_edit ${op} needs beat markers. Run op: "analyzeBeats" on the music clip first (its markers are saved with the project, so this is a one-off).`,
		);
	}

	if (op === "splitOnBeats") {
		const trackId = requireStr(
			args.trackId,
			"trackId",
			"editor_auto_edit splitOnBeats",
		);
		const track = s().project.timeline.tracks.find((t) => t.id === trackId);
		if (!track) {
			throw new Error(`No track "${trackId}". Call editor_state to list them.`);
		}

		const beatsPerCut = Math.max(
			1,
			Math.min(64, Math.round(num(args.beatsPerCut, 4))),
		);
		// Through the bridge, so this is the same cut the Inspector's button makes.
		const { splitCount, cutPoints } = await beats.splitTrackOnBeats(
			trackId,
			beatsPerCut,
			(done, total) =>
				report({
					phase: "split",
					message: `Split ${done} of up to ${total}`,
					progress: total > 0 ? done / total : 0,
				}),
		);

		if (cutPoints === 0) {
			throw new Error(
				`No cut points at every ${beatsPerCut} downbeats — the analysis found ${markers.filter((m) => m.isDownbeat).length} downbeats. Lower beatsPerCut.`,
			);
		}

		commitPendingClipHistory();
		return { ok: true, op, trackId, beatsPerCut, splitCount, cutPoints };
	}

	// op === "syncToBeats"
	if (!Array.isArray(args.clipIds) || args.clipIds.length === 0) {
		throw new Error(
			"editor_auto_edit syncToBeats needs clipIds: the clips to lay onto beats.",
		);
	}

	const clips = (args.clipIds as unknown[]).map((raw, i) => {
		const id = requireStr(raw, `clipIds[${i}]`, "editor_auto_edit syncToBeats");
		const clip = findClipOrThrow(store, id);
		const trackId =
			s().project.timeline.tracks.find((t) => t.clips.some((c) => c.id === id))
				?.id ?? "";
		return { id, startTime: clip.startTime, duration: clip.duration, trackId };
	});

	const analysis = beats.getState().beatAnalysis;
	const timings = getBeatSyncEngine().calculateSyncedTimings(
		clips,
		{
			bpm: analysis?.bpm ?? 120,
			confidence: analysis?.confidence ?? 0,
			// Rebuilt from the saved markers rather than re-analysed: the audio may not
			// even be loaded, and the markers are the same beats the ruler is showing.
			beats: markers.map((m) => ({
				time: m.time,
				strength: m.strength,
				index: m.index,
			})),
			downbeats: markers.filter((m) => m.isDownbeat).map((m) => m.time),
			duration: s().project.timeline.duration,
		},
		// The markers already carry absolute timeline times, so there is no further
		// offset to apply here.
		0,
		{
			syncMode: requireOneOf(
				args.syncMode ?? "smart",
				["smart", "one-per-beat", "preserve-duration"] as const,
				"syncMode",
				"editor_auto_edit",
			),
			beatSubdivision: (([1, 2, 4] as const).includes(
				num(args.beatSubdivision, 1) as 1 | 2 | 4,
			)
				? num(args.beatSubdivision, 1)
				: 1) as 1 | 2 | 4,
			offsetMs: num(args.offsetMs, 0),
			snapToDownbeats: false,
		},
	);

	if (timings.length === 0) {
		throw new Error(
			"Could not lay those clips onto beats — the analysis has fewer than two usable beats at this subdivision.",
		);
	}

	const history = s().actionHistory;
	history.beginGroup("Sync clips to beats");
	try {
		for (const [i, timing] of timings.entries()) {
			await s().moveClip(timing.clipId, timing.newStartTime);
			const clip = s().getClip(timing.clipId);
			// 'preserve-duration' means only the start moves, which is the whole point
			// of that mode; the other modes restretch the clip to fill its beat.
			if (clip && args.syncMode !== "preserve-duration") {
				await s().trimClip(
					timing.clipId,
					clip.inPoint,
					(clip.inPoint ?? 0) + timing.newDuration,
				);
			}
			report({
				phase: "sync",
				message: `Synced ${i + 1} of ${timings.length}`,
				progress: (i + 1) / timings.length,
			});
		}
	} finally {
		history.endGroup();
	}

	commitPendingClipHistory();
	return {
		ok: true,
		op,
		syncedClips: timings.map((t) => ({
			clipId: t.clipId,
			startTime: t.newStartTime,
			duration: t.newDuration,
		})),
	};
}
