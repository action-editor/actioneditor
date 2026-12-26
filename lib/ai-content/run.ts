import {
	assembleBlockedReason,
	assembleTimelineClips,
	assertHopMotion,
	END_ONLY_STILL_MESSAGE,
	expandHopSource,
	expandSegmentSortOrder,
	hopMotionKind,
	hopNeighbors,
	isHttpStillUrl,
	latestDoneClip,
	requestedHopStill,
	resolveFirstHopStill,
	clampMotionPrompt,
	isFinalQuality,
	plainNarration,
	resolveHopFrames,
	resolveRegenEndFrame,
	resolveQueuedHopScene,
	sceneNeedsStill,
	type SceneQuality,
	sceneSeed,
} from "@/lib/ai-content/chain";
import {
	createGeneration,
	currentSegments,
	findReusableTake,
	insertSegment,
	listGenerationWithSegments,
	updateSegment,
} from "@/lib/ai-content/generations";
import { ensureAvatarAppearance } from "@/lib/avatar/appearance";
import {
	type AiContentAvatarInput,
	type AiContentLayout,
	type AiContentObjectInput,
	assertChosenStills,
	selectedStillMap,
} from "@/lib/ai-content/stills";
import {
	type SceneLine,
	buildSceneCast,
	capLineToScene,
	parseSceneLines,
	persistedSceneOrder,
	planSceneStills,
	primaryScript,
	sceneFit,
	speakerAvatarIds,
	spokenLines,
	takeScriptForRegen,
} from "@/lib/ai-content/storyboard";
import {
	assertScriptFitsPlacement,
	clipDurationForLine,
} from "@/lib/speech/placement";
import { aiContentAvatarIds, assertAiContentInputsAccess } from "@/lib/ai-content/access";
import { idempotencyArg } from "@/lib/mcp/idempotency";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { LANDS_ON_CLIP_ARG } from "@/lib/mcp/workflow";
import { getServiceSupabase } from "@/lib/supabase/service";
import { assertStorylineAccess } from "@/lib/storyline/access";
import {
	attachTakeToScene,
	createStoryline,
	ensureEditableStoryline,
	ensureSceneAtSort,
	recordStorylineOutput,
	sceneDraftFromGenerate,
	updateStorylineMeta,
	writeSceneFrameSlots,
	writeSceneSpeechAndOverflow,
} from "@/lib/storyline";
import { storylineNameFromPrompt } from "@/lib/storyline/draft";
import { applyBrandGuideToPrompt } from "@/lib/pipeline/brand-guide";
import { loadEffectiveBrandGuide } from "@/lib/source/project-kit-db";
import { resolveTalkingVoice } from "@/lib/avatar/voice";
import {
	parseTalkingStyle,
	resolveTalkingStyle,
	reuseMotionVideoUrl,
	type TalkingStyle,
} from "@/lib/avatar/talking-style";

async function assertPackAccess(
	supabase: ReturnType<typeof getServiceSupabase>,
	pack: { generation: { user_id?: string; storyline_id?: string | null } },
	userId: string,
	required: "user" | "editor" = "editor",
) {
	if (pack.generation.user_id === userId) return;
	const storylineId = pack.generation.storyline_id;
	if (typeof storylineId === "string" && storylineId) {
		await assertStorylineAccess(supabase, storylineId, userId, required);
		return;
	}
	throw new Error("Generation not found");
}

export type AiContentCastMember = {
	name: string;
	voiceId?: string;
	lines?: string[];
	hint?: string | { x: number; y: number; w: number; h: number } | null;
	referenceImage?: string;
	startSec?: number;
};

function resolveSceneSpeech(opts: {
	lines?: unknown;
	script?: string;
	voiceId?: string;
	durationSec?: number;
	speechStartSec?: number;
	speakerAvatarId?: string;
	avatars?: AiContentAvatarInput[];
}) {
	const avatars = opts.avatars ?? [];
	let lines = parseSceneLines(opts.lines, opts.script);
	const speaker = opts.speakerAvatarId?.trim();
	if (speaker) {
		if (lines.length === 0 && opts.script?.trim()) {
			lines = [{ script: opts.script.trim(), startSec: 0, avatarId: speaker }];
		} else if (lines.length > 0) {
			lines = [{ ...lines[0], avatarId: speaker, startSec: 0 }];
		}
	} else if (lines.length === 1 && !lines[0].avatarId?.trim() && avatars.length === 1) {
		lines = [{ ...lines[0], avatarId: avatars[0].avatarId, startSec: 0 }];
	}
	const capped = capLineToScene(spokenLines(lines).map((l) => ({ ...l, startSec: 0 })));
	const spoken = capped.lines;
	const script = primaryScript(spoken);
	const durationSec = clipDurationForLine(script, opts.durationSec);
	if (spoken.length > 0) {
		const fit = sceneFit(
			{ motionPrompt: "ok", durationSec, lines: spoken },
			{ avatarCount: avatars.length },
		);
		if (fit.blockers.length) throw new Error(fit.blockers[0]);
	}
	if (script?.trim()) {
		assertScriptFitsPlacement({
			script,
			clipSec: durationSec,
			speechStartSec: 0,
		});
	}
	const stillsByAvatar = Object.fromEntries(
		avatars
			.filter((a): a is AiContentAvatarInput & { imageUrl: string } =>
				typeof a.imageUrl === "string" && a.imageUrl.trim().length > 0,
			)
			.map((a) => [a.avatarId, a.imageUrl.trim()]),
	);
	const cast = buildSceneCast(spoken, {
		fallbackVoice: opts.voiceId,
		avatarOrder: avatars.map((a) => a.avatarId),
		stillsByAvatar,
	});
	return {
		durationSec,
		speechStartSec: 0,
		script,
		lines: spoken,
		overflow: capped.overflow,
		cast: cast.length ? cast : undefined,
		voiceId: cast[0]?.voiceId ?? opts.voiceId,
	};
}

function applyResolvedVoice(
	speech: ReturnType<typeof resolveSceneSpeech>,
	voiceId: string,
): ReturnType<typeof resolveSceneSpeech> {
	const cast = speech.cast?.map((c) => ({
		...c,
		voiceId: c.voiceId?.trim() || voiceId,
	}));
	return {
		...speech,
		voiceId: speech.voiceId?.trim() || voiceId,
		cast,
	};
}

async function speakerAvatarVoiceId(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: {
		speakerAvatarId?: string;
		avatars?: AiContentAvatarInput[];
	},
): Promise<string | undefined> {
	const speaker =
		opts.speakerAvatarId?.trim() ||
		opts.avatars?.find((a) => a.voiceId?.trim())?.avatarId ||
		opts.avatars?.[0]?.avatarId;
	const fromInput =
		opts.avatars?.find((a) => a.avatarId === speaker)?.voiceId ??
		opts.avatars?.find((a) => a.voiceId?.trim())?.voiceId;
	if (fromInput?.trim()) return fromInput.trim();
	if (!speaker) return undefined;
	const { data } = await supabase
		.from("user_avatars")
		.select("voice_id")
		.eq("id", speaker)
		.maybeSingle();
	return typeof data?.voice_id === "string" && data.voice_id.trim()
		? data.voice_id.trim()
		: undefined;
}

async function speakerAvatarTalkingStyle(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: {
		speakerAvatarId?: string;
		avatars?: AiContentAvatarInput[];
		talkingStyle?: string;
	},
): Promise<TalkingStyle> {
	const hop = parseTalkingStyle(opts.talkingStyle);
	if (hop !== "auto") return hop;
	const speaker =
		opts.speakerAvatarId?.trim() ||
		opts.avatars?.find((a) => a.avatarId)?.avatarId ||
		opts.avatars?.[0]?.avatarId;
	if (!speaker) return "auto";
	const { data } = await supabase
		.from("user_avatars")
		.select("talking_style")
		.eq("id", speaker)
		.maybeSingle();
	return resolveTalkingStyle(undefined, data?.talking_style);
}

/**
 * Cached physique prose for the speaking avatar, for the generated end anchor.
 *
 * Only ever read here — deriving it needs the vision model, and the box runs
 * Chrome XOR Comfy XOR the LLM, so a miss must not block the render. A scene
 * with no description behaves exactly as before.
 */
async function speakerAvatarAppearance(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	opts: {
		speakerAvatarId?: string;
		avatars?: AiContentAvatarInput[];
	},
): Promise<string> {
	const speaker =
		opts.speakerAvatarId?.trim() ||
		opts.avatars?.find((a) => a.avatarId)?.avatarId ||
		opts.avatars?.[0]?.avatarId;
	if (!speaker) return "";
	return await ensureAvatarAppearance({
		supabase: supabase as never,
		userId,
		avatarId: speaker,
		// Fire-and-forget derivation on a miss. Handoff so we return as soon as
		// the job is claimed instead of holding the render behind a vision pass.
		enqueue: async (job) => {
			await dispatchBrowserJob({ ...job, handoff: true });
		},
	});
}

async function withTalkingVoice(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	opts: {
		voiceId?: string;
		speakerAvatarId?: string;
		avatars?: AiContentAvatarInput[];
	},
	speech: ReturnType<typeof resolveSceneSpeech>,
): Promise<ReturnType<typeof resolveSceneSpeech>> {
	const avatarVoiceId = await speakerAvatarVoiceId(supabase, opts);
	const voiceId = await resolveTalkingVoice(supabase, userId, {
		voiceId: opts.voiceId,
		avatarVoiceId,
	});
	return applyResolvedVoice(speech, voiceId);
}

async function persistChosenStills(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: {
		userId: string;
		storylineId: string | null;
		avatars?: AiContentAvatarInput[];
		objects?: AiContentObjectInput[];
		layout?: AiContentLayout;
	},
) {
	if (!opts.storylineId || !opts.avatars?.length) return;
	const selectedAvatars = selectedStillMap(
		opts.avatars.map((a) => ({ id: a.avatarId, imageUrl: a.imageUrl })),
	);
	if (!Object.keys(selectedAvatars).length) return;
	const selectedObjects = selectedStillMap(
		(opts.objects ?? []).map((o) => ({ id: o.objectId, imageUrl: o.imageUrl })),
	);
	await updateStorylineMeta(supabase, {
		userId: opts.userId,
		storylineId: opts.storylineId,
		layout: opts.layout,
		selectedAvatars,
		...(Object.keys(selectedObjects).length ? { selectedObjects } : {}),
	});
}

async function persistCappedSpeech(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: {
		storylineId: string | null;
		storylineSceneId: string | null;
		motionPrompt: string;
		speech: ReturnType<typeof resolveSceneSpeech>;
	},
) {
	if (!opts.storylineId || !opts.storylineSceneId) return;
	await writeSceneSpeechAndOverflow(supabase, {
		storylineId: opts.storylineId,
		sceneId: opts.storylineSceneId,
		motionPrompt: opts.motionPrompt,
		firstLines: opts.speech.lines,
		firstDurationSec: opts.speech.durationSec,
		overflow: opts.speech.overflow,
	});
}

type HopRow = {
	id: string;
	sort_order: number;
	version: number;
	output_url?: string | null;
	last_frame_url?: string | null;
	start_frame_url?: string | null;
	end_frame_url?: string | null;
	storyline_scene_id?: string | null;
	job_id?: string | null;
	status?: string | null;
	script?: string | null;
	motion_prompt?: string | null;
	wan_plate_url?: string | null;
	talking_style?: string | null;
	lines?: unknown;
	duration_sec?: number | null;
};

/**
 * The scene as it stands right now, not as it looked when the chain was queued.
 *
 * A queued hop's `avatar_generation_segments` row is a snapshot taken at expand
 * time. If the user edits scene 3 while scene 2 is still rendering — which is
 * the normal way to work — that snapshot is stale by the time scene 3
 * dispatches, and the old text is what reaches ComfyUI.
 */
async function liveSceneForHop(
	supabase: ReturnType<typeof getServiceSupabase>,
	storylineSceneId: string | null | undefined,
): Promise<Record<string, unknown> | null> {
	const id = typeof storylineSceneId === "string" ? storylineSceneId.trim() : "";
	if (!id) return null;
	const { data, error } = await supabase
		.from("storyline_scenes")
		.select("id, lines, motion_prompt, duration_sec, start_frame_url, end_frame_url")
		.eq("id", id)
		.maybeSingle();
	if (error) {
		// Fall back to the snapshot rather than stalling the chain.
		console.warn("[ai-content] live scene read failed", id, error.message);
		return null;
	}
	return (data as Record<string, unknown>) ?? null;
}

function hopJobId(row: HopRow | null | undefined): string | null {
	return typeof row?.job_id === "string" && row.job_id ? row.job_id : null;
}

function prevJobId(current: HopRow[], occupant: HopRow): string | null {
	const prev = [...current]
		.filter((s) => s.sort_order < occupant.sort_order)
		.sort((a, b) => a.sort_order - b.sort_order)
		.pop();
	return hopJobId(prev);
}

/** Make room for a hop inserted between two existing takes. */
async function shiftSegmentsFrom(
	supabase: ReturnType<typeof getServiceSupabase>,
	generationId: string,
	fromSort: number,
) {
	const { data, error } = await supabase
		.from("avatar_generation_segments")
		.select("id, sort_order")
		.eq("generation_id", generationId)
		.gte("sort_order", fromSort);
	if (error) throw new Error(error.message);
	const rows = (data ?? [])
		.map((r) => ({
			id: r.id as string,
			sort_order: r.sort_order as number,
		}))
		.sort((a, b) => b.sort_order - a.sort_order);
	if (rows.length === 0) return;
	const park = Math.max(0, ...rows.map((r) => r.sort_order)) + 10_000;
	for (const row of rows) {
		const { error: parkErr } = await supabase
			.from("avatar_generation_segments")
			.update({ sort_order: row.sort_order + park })
			.eq("id", row.id);
		if (parkErr) throw new Error(parkErr.message);
	}
	for (const row of rows) {
		const { error: restoreErr } = await supabase
			.from("avatar_generation_segments")
			.update({ sort_order: row.sort_order + 1 })
			.eq("id", row.id);
		if (restoreErr) throw new Error(restoreErr.message);
	}
}

function runningHandle(
	result: unknown,
): { status: "running"; jobId: string } | null {
	if (!result || typeof result !== "object") return null;
	const o = result as Record<string, unknown>;
	if (o.status === "running" && typeof o.jobId === "string") {
		return { status: "running", jobId: o.jobId };
	}
	return null;
}

export type SceneRatio = "16:9" | "9:16" | "1:1";

async function dispatchScene(opts: {
	userId: string;
	image?: string | null;
	backend: "t2v" | "auto";
	motionPrompt: string;
	script?: string;
	voiceId?: string;
	cast?: AiContentCastMember[];
	durationSec: number;
	speechStartSec?: number;
	continueFrom?: string;
	endImage?: string;
	segmentId?: string;
	videoUrl?: string;
	wanPlateUrl?: string;
	talkingStyle?: TalkingStyle;
	quality?: SceneQuality;
	version?: number;
	seed?: number;
	appearance?: string;
	/** Frame shape; the worker follows the still when omitted. */
	ratio?: SceneRatio;
	/** Carried on the job so a repeat with the same key finds it (lib/mcp/idempotency.ts). */
	idempotencyKey?: string | null;
	/**
	 * "Run on" the person's own compute (their Hugging Face, GPU machine or this computer): the job is
	 * not queued; its arguments go back to their page, which runs it and reports with finishTabScene.
	 */
	inTab?: boolean;
	/** The clip in the open edit gets the video by itself (lib/mcp/workflow.ts LANDS_ON_CLIP_ARG). */
	landsOnClip?: boolean;
}) {
	const args: Record<string, unknown> = {
		...idempotencyArg(opts.idempotencyKey),
		...(opts.landsOnClip ? { [LANDS_ON_CLIP_ARG]: true } : {}),
		preferContainer: true,
		motionPrompt: clampMotionPrompt(opts.motionPrompt),
		durationSec: opts.durationSec,
		backend: opts.backend,
		fps: 16,
		framing: "auto",
	};
	if (opts.ratio) args.ratio = opts.ratio;
	const seed = opts.seed ?? sceneSeed(opts.segmentId, opts.version);
	if (seed) args.seed = seed;
	if (opts.speechStartSec && opts.speechStartSec > 0) {
		args.speechStartSec = opts.speechStartSec;
	}
	if (opts.image) args.image = opts.image;
	if (opts.script) args.script = plainNarration(opts.script);
	if (opts.voiceId) args.voiceId = opts.voiceId;
	if (opts.cast?.length) {
		args.cast = opts.cast.map((c) => ({
			...c,
			voiceId: c.voiceId?.trim() || opts.voiceId,
			...(Array.isArray(c.lines)
				? { lines: c.lines.map((line) => plainNarration(line)) }
				: {}),
		}));
	}
	if (opts.continueFrom) args.continueFrom = opts.continueFrom;
	if (opts.endImage) args.endImage = opts.endImage;
	if (opts.segmentId) args.__aiContentSegmentId = opts.segmentId;
	if (opts.videoUrl && /^https?:\/\//i.test(opts.videoUrl.trim())) {
		args.videoUrl = opts.videoUrl.trim();
	}
	if (opts.wanPlateUrl && /^https?:\/\//i.test(opts.wanPlateUrl.trim())) {
		args.wanPlateUrl = opts.wanPlateUrl.trim();
	}
	// Conditions the generated end anchor. Absent is fine — the anchor simply
	// falls back to the pose-only prompt it used before.
	if (opts.appearance) args.appearance = opts.appearance;
	if (opts.talkingStyle && opts.talkingStyle !== "auto") {
		args.talkingStyle = opts.talkingStyle;
	}
	if (opts.quality) args.quality = opts.quality;
	if (
		sceneNeedsStill({
			image: typeof args.image === "string" ? args.image : null,
			backend: opts.backend,
			continueFrom: opts.continueFrom,
		})
	) {
		throw new Error("A starting still is required for I2V");
	}
	if (opts.inTab) {
		// Kept off the page's timeline: the scene's take is the result, as a cloud scene's is.
		return { status: "tab" as const, tool: "editor_animate_scene", args: { ...args, add: false } };
	}

	return dispatchBrowserJob({
		userId: opts.userId,
		tool: "editor_animate_scene",
		args,
		handoff: true,
	});
}

export async function startAiContentGeneration(opts: {
	/** Run in the person's page on their own compute (dispatchScene inTab). */
	inTab?: boolean;
	/** Made for a clip of the open edit (dispatchScene landsOnClip). */
	landsOnClip?: boolean;
	userId: string;
	pipelineId?: string | null;
	avatars: AiContentAvatarInput[];
	objects: AiContentObjectInput[];
	layout?: AiContentLayout;
	motionPrompt: string;
	script?: string;
	voiceId?: string;
	startImageUrl?: string | null;
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
	durationSec?: number;
	speechStartSec?: number;
	lines?: SceneLine[];
	speakerAvatarId?: string;
	storylineId?: string | null;
	storylineSceneId?: string | null;
	videoUrl?: string;
	talkingStyle?: TalkingStyle;
	quality?: SceneQuality;
	/** Frame shape of the clip; omitted follows the still (16:9 for prompt-only). */
	ratio?: SceneRatio;
	/** The seed the person typed; omitted, the take draws its own (sceneSeed). */
	seed?: number;
	idempotencyKey?: string | null;
}) {
	const supabase = getServiceSupabase();
	// The pipeline gets this storyline pinned and its settings written, and the
	// avatars' voice, style and stills are read: none of them may be another user's.
	await assertAiContentInputsAccess(supabase, {
		userId: opts.userId,
		pipelineId: opts.pipelineId ?? null,
		avatarIds: aiContentAvatarIds(opts),
	});
	if (opts.pipelineId) {
		const guide = await loadEffectiveBrandGuide(supabase, opts.pipelineId);
		opts = {
			...opts,
			motionPrompt: applyBrandGuideToPrompt(opts.motionPrompt, guide),
		};
	}
	const speech = await withTalkingVoice(
		supabase,
		opts.userId,
		opts,
		resolveSceneSpeech(opts),
	);
	const talkingStyle = await speakerAvatarTalkingStyle(supabase, opts);
	const appearance = await speakerAvatarAppearance(supabase, opts.userId, opts);
	if (!(opts.motionPrompt ?? "").trim() && !speech.script?.trim()) {
		throw new Error("Add a motion prompt for this scene.");
	}
	const speakers = speakerAvatarIds(speech.lines);
	if (opts.avatars.length >= 2 && !opts.layout && speakers.length !== 1) {
		throw new Error("layout is required when two or more avatars are selected");
	}

	const plan = planSceneStills({
		avatars: opts.avatars,
		objects: opts.objects,
		layout: opts.layout,
		lines: speech.lines,
	});
	let startImageUrl = opts.startImageUrl;
	if (
		plan.mode === "collage" &&
		plan.stills.length >= 2 &&
		!isHttpStillUrl(opts.startFrameUrl) &&
		!isHttpStillUrl(opts.startImageUrl)
	) {
		assertChosenStills(plan);
		const { collageStillsForUser } = await import(
			"@/lib/ai-content/collage-server"
		);
		startImageUrl = await collageStillsForUser(
			opts.userId,
			plan.stills,
			plan.tileLayout,
		);
	}
	const requestedStart = requestedHopStill(
		opts.startFrameUrl,
		startImageUrl,
	);
	const requestedEndRaw = requestedHopStill(opts.endFrameUrl);
	if (requestedStart === "") {
		assertHopMotion(
			hopMotionKind({
				startUrl: null,
				endUrl: requestedEndRaw === "" ? null : requestedEndRaw,
			}),
		);
	}
	const hop0 = resolveFirstHopStill({
		startFrameUrl: opts.startFrameUrl,
		startImageUrl,
		planStill: plan.stills[0],
		planMode: plan.mode,
	});
	// Avatar/object stills are required only when they are what we will send.
	if (hop0.backend === "i2v" && !isHttpStillUrl(requestedStart)) {
		assertChosenStills(plan);
	}

	const firstImage = hop0.image;
	if (!firstImage && isHttpStillUrl(requestedEndRaw)) {
		throw new Error(END_ONLY_STILL_MESSAGE);
	}
	const requestedEnd = isHttpStillUrl(requestedEndRaw)
		? requestedEndRaw.trim()
		: null;
	const backend = hop0.backend;
	const avatarId = speakers[0] ?? opts.avatars[0]?.avatarId ?? null;

	let storylineId = opts.storylineId?.trim() || null;
	let storylineSceneId = opts.storylineSceneId?.trim() || null;
	let nextSceneStart: string | null = requestedEnd;
	if (storylineId) {
		const editable = await ensureEditableStoryline(supabase, {
			userId: opts.userId,
			storylineId,
			pipelineId: opts.pipelineId,
		});
		storylineId = editable.storyline.id;
		const selectedAvatars = selectedStillMap(
			opts.avatars.map((a) => ({ id: a.avatarId, imageUrl: a.imageUrl })),
		);
		const selectedObjects = selectedStillMap(
			opts.objects.map((o) => ({ id: o.objectId, imageUrl: o.imageUrl })),
		);
		await updateStorylineMeta(supabase, {
			userId: opts.userId,
			storylineId,
			layout: opts.layout,
			...(Object.keys(selectedAvatars).length ? { selectedAvatars } : {}),
			...(Object.keys(selectedObjects).length ? { selectedObjects } : {}),
		});
		if (!storylineSceneId) {
			storylineSceneId =
				editable.scenes.find((s) => s.sortOrder === 0)?.id ??
				(await ensureSceneAtSort(supabase, {
					storylineId,
					sortOrder: 0,
					draft: sceneDraftFromGenerate({
						motionPrompt: opts.motionPrompt,
						lines: speech.lines,
						script: speech.script,
						durationSec: speech.durationSec,
						startFrameUrl: firstImage,
						endFrameUrl: requestedEnd,
					}),
				}));
		}
		if (!nextSceneStart && firstImage && requestedEndRaw !== "") {
			const next = editable.scenes.find((s) => s.sortOrder > 0);
			if (isHttpStillUrl(next?.startFrameUrl)) {
				nextSceneStart = next.startFrameUrl.trim();
			}
		}
		await persistCappedSpeech(supabase, {
			storylineId,
			storylineSceneId,
			motionPrompt: opts.motionPrompt,
			speech,
		});
	} else {
		const created = await createStoryline(supabase, {
			userId: opts.userId,
			name: storylineNameFromPrompt(opts.motionPrompt),
			layout: opts.layout,
			selectedAvatars: Object.fromEntries(
				opts.avatars
					.filter((a): a is { avatarId: string; imageUrl: string } =>
						typeof a.imageUrl === "string" && a.imageUrl.length > 0,
					)
					.map((a) => [a.avatarId, a.imageUrl]),
			),
			selectedObjects: Object.fromEntries(
				opts.objects
					.filter((o): o is { objectId: string; imageUrl: string } =>
						typeof o.imageUrl === "string" && o.imageUrl.length > 0,
					)
					.map((o) => [o.objectId, o.imageUrl]),
			),
			scenes: [
				sceneDraftFromGenerate({
					motionPrompt: opts.motionPrompt,
					lines: speech.lines,
					script: speech.script,
					durationSec: speech.durationSec,
					startFrameUrl: firstImage,
				}),
				...speech.overflow.map((line) =>
					sceneDraftFromGenerate({
						motionPrompt: opts.motionPrompt,
						lines: [line],
						script: line.script,
						durationSec: clipDurationForLine(line.script),
					}),
				),
			],
			pipelineId: opts.pipelineId,
		});
		storylineId = created.storyline.id;
		storylineSceneId = created.scenes[0]?.id ?? null;
	}

	const generation = await createGeneration(supabase, {
		userId: opts.userId,
		pipelineId: opts.pipelineId,
		avatarId,
		backend,
		sourceImageUrl: firstImage,
		storylineId,
	});

	const segment = await insertSegment(supabase, {
		generationId: generation.id,
		sortOrder: 0,
		motionPrompt: opts.motionPrompt,
		script: speech.script,
		durationSec: speech.durationSec,
		startFrameUrl: firstImage,
		endFrameUrl: nextSceneStart,
		status: "running",
		lines: speech.lines.length ? speech.lines : undefined,
		storylineSceneId,
		talkingStyle,
	});
	if (storylineSceneId) {
		await attachTakeToScene(supabase, {
			sceneId: storylineSceneId,
			segmentId: segment.id as string,
		});
	}

	const scene = await dispatchScene({
		userId: opts.userId,
		image: firstImage,
		backend: backend === "t2v" ? "t2v" : "auto",
		ratio: opts.ratio,
		motionPrompt: opts.motionPrompt,
		script: speech.script,
		voiceId: speech.voiceId,
		cast: speech.cast,
		durationSec: speech.durationSec,
		speechStartSec: speech.speechStartSec,
		endImage: nextSceneStart ?? undefined,
		segmentId: segment.id as string,
		videoUrl: opts.videoUrl,
		talkingStyle,
		appearance,
		quality: opts.quality,
		...(opts.seed ? { seed: opts.seed } : {}),
		idempotencyKey: opts.idempotencyKey,
		landsOnClip: opts.landsOnClip,
		inTab: opts.inTab,
	});

	const handle = runningHandle(scene);
	const jobId =
		handle?.jobId ??
		(typeof (scene as { jobId?: string })?.jobId === "string"
			? (scene as { jobId: string }).jobId
			: null);
	if (jobId)
		await updateSegment(supabase, segment.id as string, { job_id: jobId });

	return {
		ok: true,
		status: "running" as const,
		generationId: generation.id as string,
		segmentId: segment.id as string,
		storylineId,
		storylineSceneId,
		sortOrder: 0,
		jobId,
		overflowSceneCount: speech.overflow.length,
		result: scene,
	};
}

export async function expandAiContent(opts: {
	/** Run in the person's page on their own compute (dispatchScene inTab). */
	inTab?: boolean;
	/** Made for a clip of the open edit (dispatchScene landsOnClip). */
	landsOnClip?: boolean;
	userId: string;
	generationId: string;
	motionPrompt: string;
	script?: string;
	durationSec?: number;
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
	speechStartSec?: number;
	lines?: SceneLine[];
	voiceId?: string;
	speakerAvatarId?: string;
	avatars?: AiContentAvatarInput[];
	sortOrder?: number;
	storylineSceneId?: string | null;
	videoUrl?: string;
	reuseMotion?: boolean;
	talkingStyle?: TalkingStyle;
	quality?: SceneQuality;
	/** Reproduce a prior take byte-for-byte instead of drawing a fresh seed. */
	seed?: number;
	idempotencyKey?: string | null;
}) {
	const supabase = getServiceSupabase();
	await assertAiContentInputsAccess(supabase, {
		userId: opts.userId,
		pipelineId: null,
		avatarIds: aiContentAvatarIds(opts),
	});
	const speech = await withTalkingVoice(
		supabase,
		opts.userId,
		opts,
		resolveSceneSpeech(opts),
	);
	const talkingStyle = await speakerAvatarTalkingStyle(supabase, opts);
	const appearance = await speakerAvatarAppearance(supabase, opts.userId, opts);
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	let current = currentSegments(pack.segments) as HopRow[];
	// Every hop of this generation can be deleted; the storyline keeps the
	// generation, so expanding an empty one starts the chain over at hop 0.
	const last = latestDoneClip(current) ?? current[current.length - 1] ?? null;
	const doneSorts = current
		.filter((s) => typeof s.output_url === "string" && s.output_url)
		.map((s) => s.sort_order);
	const sortOrder = last
		? expandSegmentSortOrder(last.sort_order, opts.sortOrder, doneSorts)
		: Math.max(0, opts.sortOrder ?? 0);
	const occupant = current.find((s) => s.sort_order === sortOrder);
	if (occupant && !occupant.output_url) {
		if (occupant.status === "pending") {
			return {
				ok: true,
				status: "queued" as const,
				generationId: opts.generationId,
				segmentId: occupant.id,
				sortOrder,
				dependsOnJobId: prevJobId(current, occupant),
				jobId: null,
			};
		}
		return regenerateAiContentSegment({
			...opts,
			sortOrder,
		});
	}
	const occupantScene =
		typeof occupant?.storyline_scene_id === "string"
			? occupant.storyline_scene_id
			: "";
	const incomingScene = opts.storylineSceneId?.trim() || "";
	if (
		occupant &&
		typeof occupant.output_url === "string" &&
		occupant.output_url &&
		incomingScene &&
		occupantScene &&
		occupantScene !== incomingScene
	) {
		await shiftSegmentsFrom(supabase, opts.generationId, sortOrder);
		const refreshed = await listGenerationWithSegments(
			supabase,
			opts.generationId,
		);
		current = currentSegments(refreshed?.segments ?? []) as HopRow[];
	}
	const reused = findReusableTake(pack.segments as HopRow[], {
		script: speech.script,
		startFrameUrl: opts.startFrameUrl ?? undefined,
		motionPrompt: opts.motionPrompt,
		reseed: Boolean(opts.seed),
	});
	if (reused && typeof reused.output_url === "string" && reused.output_url) {
		return {
			ok: true,
			status: "done" as const,
			generationId: opts.generationId,
			segmentId: reused.id,
			sortOrder: reused.sort_order,
			jobId: null,
			reused: true,
			result: { ok: true, url: reused.output_url, lastFrameUrl: reused.last_frame_url },
		};
	}

	const { previous, next } = hopNeighbors(current, sortOrder);
	const prev = previous ?? last;
	const prevReady =
		typeof prev?.output_url === "string" &&
		/^https?:\/\//i.test(prev.output_url.trim());
	const hop: { continueFrom?: string; image?: string } = prevReady && prev
		? expandHopSource(prev)
		: {};
	const frames = resolveHopFrames({
		customStart:
			opts.startFrameUrl === "" ? "" : (opts.startFrameUrl ?? hop.image),
		customEnd: opts.endFrameUrl === "" ? "" : opts.endFrameUrl,
		previousOutputUrl: hop.continueFrom,
		previousLastFrame: hop.image ?? prev?.last_frame_url,
		nextStartFrame: next?.start_frame_url ?? next?.last_frame_url,
	});
	const waitingOnPrev = Boolean(prev) && !prevReady;
	const expandKind = hopMotionKind({
		startUrl: frames.image,
		endUrl: frames.endImage,
	});
	if (!waitingOnPrev) assertHopMotion(expandKind);
	const expandT2v = expandKind === "t2v";
	await persistChosenStills(supabase, {
		userId: opts.userId,
		storylineId:
			typeof pack.generation.storyline_id === "string"
				? pack.generation.storyline_id
				: null,
		avatars: opts.avatars,
	});
	const storylineId =
		typeof pack.generation.storyline_id === "string"
			? pack.generation.storyline_id
			: null;
	const storylineSceneId =
		opts.storylineSceneId?.trim() ||
		(storylineId
			? await ensureSceneAtSort(supabase, {
					storylineId,
					sortOrder,
					draft: sceneDraftFromGenerate({
						motionPrompt: opts.motionPrompt,
						lines: speech.lines,
						script: speech.script,
						durationSec: speech.durationSec,
						startFrameUrl: frames.startFrameUrl,
						endFrameUrl: frames.endFrameUrl,
					}),
				})
			: null);
	await persistCappedSpeech(supabase, {
		storylineId,
		storylineSceneId,
		motionPrompt: opts.motionPrompt,
		speech,
	});

	const segment = await insertSegment(supabase, {
		generationId: opts.generationId,
		sortOrder,
		motionPrompt: opts.motionPrompt,
		script: speech.script,
		durationSec: speech.durationSec,
		continueFromSegmentId: prev?.id ?? null,
		startFrameUrl: frames.startFrameUrl,
		endFrameUrl: frames.endFrameUrl,
		status: waitingOnPrev ? "pending" : "running",
		lines: speech.lines.length ? speech.lines : undefined,
		storylineSceneId,
		talkingStyle,
	});
	if (storylineSceneId) {
		await attachTakeToScene(supabase, {
			sceneId: storylineSceneId,
			segmentId: segment.id as string,
		});
	}
	if (waitingOnPrev) {
		return {
			ok: true,
			status: "queued" as const,
			generationId: opts.generationId,
			segmentId: segment.id as string,
			sortOrder,
			storylineId,
			storylineSceneId,
			dependsOnJobId: hopJobId(prev),
			jobId: null,
			overflowSceneCount: speech.overflow.length,
		};
	}
	const reuseVideo = reuseMotionVideoUrl(prev ?? {}, {
		videoUrl: opts.videoUrl,
		reuseMotion: opts.reuseMotion === true && prevReady,
	});
	const scene = await dispatchScene({
		userId: opts.userId,
		image: expandT2v ? null : frames.image,
		backend: expandT2v ? "t2v" : "auto",
		motionPrompt: opts.motionPrompt,
		script: speech.script,
		voiceId: speech.voiceId,
		cast: speech.cast,
		durationSec: speech.durationSec,
		speechStartSec: speech.speechStartSec,
		continueFrom: expandT2v ? undefined : frames.continueFrom,
		endImage: expandT2v ? undefined : frames.endImage,
		segmentId: segment.id as string,
		...(reuseVideo ? { videoUrl: reuseVideo } : {}),
		...(opts.reuseMotion === true && prev?.wan_plate_url
			? { wanPlateUrl: prev.wan_plate_url }
			: {}),
		talkingStyle,
		appearance,
		quality: opts.quality,
		idempotencyKey: opts.idempotencyKey,
		landsOnClip: opts.landsOnClip,
		inTab: opts.inTab,
	});
	const handle = runningHandle(scene);
	const jobId = handle?.jobId ?? null;
	if (jobId)
		await updateSegment(supabase, segment.id as string, { job_id: jobId });
	return {
		ok: true,
		status: "running" as const,
		generationId: opts.generationId,
		segmentId: segment.id as string,
		sortOrder,
		storylineId,
		storylineSceneId,
		jobId,
		overflowSceneCount: speech.overflow.length,
		result: scene,
	};
}

export async function regenerateAiContentSegment(opts: {
	/** Run in the person's page on their own compute (dispatchScene inTab). */
	inTab?: boolean;
	/** Made for a clip of the open edit (dispatchScene landsOnClip). */
	landsOnClip?: boolean;
	userId: string;
	generationId: string;
	sortOrder: number;
	motionPrompt?: string;
	script?: string;
	durationSec?: number;
	startFrameUrl?: string | null;
	startImageUrl?: string | null;
	endFrameUrl?: string | null;
	speechStartSec?: number;
	lines?: SceneLine[];
	voiceId?: string;
	speakerAvatarId?: string;
	avatars?: AiContentAvatarInput[];
	storylineSceneId?: string | null;
	videoUrl?: string;
	reuseMotion?: boolean;
	talkingStyle?: TalkingStyle;
	quality?: SceneQuality;
	/** Reproduce a prior take byte-for-byte instead of drawing a fresh seed. */
	seed?: number;
	idempotencyKey?: string | null;
}) {
	const supabase = getServiceSupabase();
	await assertAiContentInputsAccess(supabase, {
		userId: opts.userId,
		pipelineId: null,
		avatarIds: aiContentAvatarIds(opts),
	});
	const speech = await withTalkingVoice(
		supabase,
		opts.userId,
		opts,
		resolveSceneSpeech(opts),
	);
	const talkingStyle = await speakerAvatarTalkingStyle(supabase, opts);
	const appearance = await speakerAvatarAppearance(supabase, opts.userId, opts);
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	const current = currentSegments(pack.segments) as Array<{
		id: string;
		sort_order: number;
		version: number;
		start_frame_url?: string | null;
		end_frame_url?: string | null;
		last_frame_url?: string | null;
		output_url?: string | null;
		motion_prompt?: string | null;
		script?: string | null;
		wan_plate_url?: string | null;
		talking_style?: string | null;
		storyline_scene_id?: string | null;
	}>;
	const hop = current.find((s) => s.sort_order === opts.sortOrder);
	if (!hop) throw new Error("Segment not found");
	const live = await liveSceneForHop(
		supabase,
		opts.storylineSceneId ?? hop.storyline_scene_id,
	);
	const script = takeScriptForRegen({
		resolved: speech.script,
		previous: hop.script,
		script: opts.script,
		lines: opts.lines,
		liveLines: live?.lines,
	});
	const motionPrompt = (opts.motionPrompt ?? hop.motion_prompt ?? "").trim();
	if (!motionPrompt && !script) {
		throw new Error("Add a motion prompt for this scene.");
	}
	const prevHop = current.find((s) => s.sort_order === opts.sortOrder - 1);
	const nextHop = current.find((s) => s.sort_order === opts.sortOrder + 1);
	const plan = planSceneStills({
		avatars: opts.avatars ?? [],
		objects: [],
		lines: speech.lines,
	});
	const hop0Still =
		opts.sortOrder === 0
			? resolveFirstHopStill({
					startFrameUrl: opts.startFrameUrl,
					startImageUrl: opts.startImageUrl,
					planStill: plan.mode === "collage" ? null : plan.stills[0],
					planMode: plan.mode,
				}).image
			: null;
	const frames = resolveHopFrames({
		customStart:
			opts.startFrameUrl === ""
				? ""
				: hop0Still || opts.startFrameUrl || hop.start_frame_url,
		customEnd: resolveRegenEndFrame({
			requested: opts.endFrameUrl,
			live:
				typeof live?.end_frame_url === "string" ? live.end_frame_url : null,
			stored: hop.end_frame_url,
		}),
		previousOutputUrl: opts.sortOrder > 0 ? prevHop?.output_url : null,
		previousLastFrame: prevHop?.last_frame_url ?? hop.start_frame_url,
		nextStartFrame: nextHop?.start_frame_url ?? nextHop?.last_frame_url,
	});
	const regenKind = hopMotionKind({
		startUrl: frames.image,
		endUrl: frames.endImage,
	});
	assertHopMotion(regenKind);
	const regenT2v = regenKind === "t2v";
	const image = regenT2v ? undefined : frames.image;
	const backend =
		regenT2v ||
		(pack.generation.backend === "t2v" && opts.sortOrder === 0 && !image)
			? "t2v"
			: "auto";

	const storylineId =
		typeof pack.generation.storyline_id === "string"
			? pack.generation.storyline_id
			: null;
	await persistChosenStills(supabase, {
		userId: opts.userId,
		storylineId,
		avatars: opts.avatars,
	});
	const storylineSceneId =
		opts.storylineSceneId?.trim() ||
		(storylineId
			? await ensureSceneAtSort(supabase, {
					storylineId,
					sortOrder: opts.sortOrder,
					draft: sceneDraftFromGenerate({
						motionPrompt,
						lines: speech.lines.length ? speech.lines : undefined,
						script,
						durationSec: speech.durationSec,
						startFrameUrl: frames.startFrameUrl,
						endFrameUrl: frames.endFrameUrl,
					}),
				})
			: null);
	if (typeof opts.script === "string" || Array.isArray(opts.lines)) {
		await persistCappedSpeech(supabase, {
			storylineId,
			storylineSceneId,
			motionPrompt,
			speech: script
				? { ...speech, script, lines: speech.lines }
				: { ...speech, script: undefined, lines: [] },
		});
	}
	if (storylineSceneId) {
		await writeSceneFrameSlots(supabase, {
			sceneId: storylineSceneId,
			startFrameUrl:
				typeof opts.startFrameUrl === "string"
					? frames.startFrameUrl
					: undefined,
			endFrameUrl:
				typeof opts.endFrameUrl === "string" ? frames.endFrameUrl : undefined,
		});
	}

	const segment = await insertSegment(supabase, {
		generationId: opts.generationId,
		sortOrder: opts.sortOrder,
		version: hop.version + 1,
		motionPrompt,
		script,
		durationSec: speech.durationSec,
		startFrameUrl: frames.startFrameUrl,
		endFrameUrl: frames.endFrameUrl,
		status: "running",
		lines: speech.lines.length ? speech.lines : undefined,
		storylineSceneId,
		talkingStyle,
	});
	if (storylineSceneId) {
		await attachTakeToScene(supabase, {
			sceneId: storylineSceneId,
			segmentId: segment.id as string,
		});
	}
	const reuseVideo = reuseMotionVideoUrl(hop, {
		videoUrl: opts.videoUrl,
		reuseMotion: opts.reuseMotion === true,
	});
	const scene = await dispatchScene({
		userId: opts.userId,
		image,
		backend,
		motionPrompt,
		script,
		voiceId: speech.voiceId,
		cast: speech.cast,
		durationSec: speech.durationSec,
		speechStartSec: speech.speechStartSec,
		continueFrom: regenT2v ? undefined : frames.continueFrom,
		endImage: regenT2v ? undefined : frames.endImage,
		segmentId: segment.id as string,
		...(reuseVideo ? { videoUrl: reuseVideo } : {}),
		...(opts.reuseMotion === true && hop.wan_plate_url
			? { wanPlateUrl: hop.wan_plate_url }
			: {}),
		talkingStyle,
		appearance,
		quality: opts.quality,
		version: hop.version + 1,
		// An explicit seed means "reproduce that take", so it wins over the
		// segment-derived one.
		...(opts.seed ? { seed: opts.seed } : {}),
		idempotencyKey: opts.idempotencyKey,
		landsOnClip: opts.landsOnClip,
		inTab: opts.inTab,
	});
	const handle = runningHandle(scene);
	const jobId = handle?.jobId ?? null;
	if (jobId)
		await updateSegment(supabase, segment.id as string, { job_id: jobId });
	return {
		ok: true,
		status: "running" as const,
		generationId: opts.generationId,
		segmentId: segment.id as string,
		sortOrder: opts.sortOrder,
		storylineId,
		storylineSceneId,
		jobId,
		overflowSceneCount: speech.overflow.length,
		result: scene,
	};
}

/** After a hop lands, start the next pending take that was waiting on it. */
/**
 * Real-ESRGAN the finished clip on the final tier.
 *
 * Wan stays capped at 832x480 — raising the generate size is what produces
 * duplicated limbs, and the upscale is the sanctioned route to a bigger frame.
 * It runs as a separate job because it needs Wan off the card first, so it
 * cannot be folded into the scene graph.
 *
 * Best-effort: a scene that upscales is not more finished than one that does
 * not, so a failure here must not mark the hop failed or stall the chain.
 */
async function chainFinalUpscale(opts: {
	userId: string;
	quality?: string | null;
	videoUrl?: string | null;
}): Promise<void> {
	if (!isFinalQuality(opts.quality)) return;
	const video = typeof opts.videoUrl === "string" ? opts.videoUrl.trim() : "";
	if (!/^https?:\/\//i.test(video)) return;
	try {
		await dispatchBrowserJob({
			userId: opts.userId,
			tool: "editor_upscale_video",
			// Part of the scene the user already spent a free credit on, never a second one.
			args: { preferContainer: true, video, scale: 2, __noTrial: true },
			handoff: true,
		});
	} catch (e) {
		console.warn(
			"[ai-content] final-tier upscale not queued",
			e instanceof Error ? e.message : e,
		);
	}
}

export async function dispatchPendingAiContentAfterHop(opts: {
	userId: string;
	completedSegmentId: string;
	/** The scene is on the timeline of an open edit (dispatchScene landsOnClip). */
	landsOnClip?: boolean;
}): Promise<void> {
	const supabase = getServiceSupabase();
	const { data: done, error } = await supabase
		.from("avatar_generation_segments")
		.select(
			"id, generation_id, sort_order, version, output_url, last_frame_url, status, quality",
		)
		.eq("id", opts.completedSegmentId)
		.maybeSingle();
	if (error || !done || done.status !== "done" || !done.output_url) return;
	await chainFinalUpscale({
		userId: opts.userId,
		quality: done.quality as string | null,
		videoUrl: done.output_url as string,
	});
	const pack = await listGenerationWithSegments(
		supabase,
		done.generation_id as string,
	);
	if (!pack) return;
	const current = currentSegments(pack.segments as HopRow[]);
	const next = current.find(
		(s) => s.status === "pending" && s.sort_order > (done.sort_order as number),
	);
	if (!next) return;
	const { previous, next: after } = hopNeighbors(current, next.sort_order);
	const prevFrame = previous?.last_frame_url ?? (done.last_frame_url as string);
	const hop = expandHopSource({
		output_url: (previous?.output_url ?? done.output_url) as string,
		last_frame_url: prevFrame,
	});
	const live = await liveSceneForHop(supabase, next.storyline_scene_id);
	const merged = resolveQueuedHopScene(next, live);
	const frames = resolveHopFrames({
		customStart: merged.startFrameUrl,
		customEnd: resolveRegenEndFrame({
			live:
				typeof live?.end_frame_url === "string" ? live.end_frame_url : null,
			stored: next.end_frame_url,
		}),
		previousOutputUrl: hop.continueFrom,
		previousLastFrame: hop.image ?? prevFrame,
		nextStartFrame: after?.start_frame_url ?? after?.last_frame_url,
	});
	const expandKind = hopMotionKind({
		startUrl: frames.image,
		endUrl: frames.endImage,
	});
	if (expandKind === "end-only") return;
	const expandT2v = expandKind === "t2v";
	const lines = parseSceneLines(merged.lines, next.script ?? undefined);
	// The scene's own cast is what carries the user's voice choice. Passing an
	// empty options object here let resolveTalkingVoice fall all the way through
	// to newestOwnedCloneVoiceId, so a queued scene set to a stock Kokoro voice
	// came back in whatever clone the user had most recently created.
	const speakerAvatarId = speakerAvatarIds(lines)[0];
	const speech = await withTalkingVoice(
		supabase,
		opts.userId,
		{ voiceId: lines[0]?.voiceId?.trim() || undefined, speakerAvatarId },
		resolveSceneSpeech({
			lines,
			script: next.script ?? undefined,
			durationSec: merged.durationSec,
			speakerAvatarId,
		}),
	);
	const talkingStyle = await speakerAvatarTalkingStyle(supabase, {
		talkingStyle: next.talking_style ?? undefined,
		speakerAvatarId,
	});
	const appearance = await speakerAvatarAppearance(supabase, opts.userId, {
		speakerAvatarId,
	});
	// Re-stamp the snapshot so the card shows what actually rendered.
	await updateSegment(supabase, next.id, {
		status: "running",
		motion_prompt: merged.motionPrompt || null,
		script: speech.script ?? null,
		duration_sec: speech.durationSec,
		...(speech.lines.length ? { lines: speech.lines } : {}),
		...(merged.startFrameUrl !== undefined
			? { start_frame_url: merged.startFrameUrl }
			: {}),
	});
	const scene = await dispatchScene({
		userId: opts.userId,
		image: expandT2v ? null : frames.image,
		backend: expandT2v ? "t2v" : "auto",
		motionPrompt: merged.motionPrompt,
		script: speech.script,
		voiceId: speech.voiceId,
		cast: speech.cast,
		durationSec: speech.durationSec,
		speechStartSec: speech.speechStartSec,
		continueFrom: expandT2v ? undefined : frames.continueFrom,
		endImage: expandT2v ? undefined : frames.endImage,
		segmentId: next.id,
		talkingStyle,
		appearance,
		landsOnClip: opts.landsOnClip,
	});
	const handle = runningHandle(scene);
	if (handle?.jobId) {
		await updateSegment(supabase, next.id, { job_id: handle.jobId });
	}
}

export async function deleteAiContentScene(opts: {
	userId: string;
	generationId: string;
	sortOrder: number;
}) {
	const supabase = getServiceSupabase();
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	const rows = (pack.segments ?? []) as Array<{
		id: string;
		sort_order: number;
		status?: string | null;
	}>;
	const doomed = rows.filter((s) => s.sort_order === opts.sortOrder);
	if (doomed.some((s) => s.status === "running")) {
		throw new Error("Wait for the running scene to finish before deleting it");
	}
	// A scene card with no take of its own still has to close the gap, or the
	// later hops keep sort orders the cards no longer have.
	if (doomed.length) {
		const { error } = await supabase
			.from("avatar_generation_segments")
			.delete()
			.eq("generation_id", opts.generationId)
			.eq("sort_order", opts.sortOrder);
		if (error) throw new Error(error.message);
	}
	const later = rows
		.filter((s) => s.sort_order > opts.sortOrder)
		.sort((a, b) => a.sort_order - b.sort_order);
	for (const row of later) {
		const { error: shiftErr } = await supabase
			.from("avatar_generation_segments")
			.update({ sort_order: row.sort_order - 1 })
			.eq("id", row.id);
		if (shiftErr) throw new Error(shiftErr.message);
	}
	return {
		ok: true,
		generationId: opts.generationId,
		sortOrder: opts.sortOrder,
		deleted: doomed.length,
	};
}

export async function reorderAiContentScenes(opts: {
	userId: string;
	generationId: string;
	order: number[];
}) {
	const supabase = getServiceSupabase();
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	const rows = (pack.segments ?? []) as Array<{
		id: string;
		sort_order: number;
		status?: string | null;
	}>;
	if (rows.some((s) => s.status === "running")) {
		throw new Error("Wait for the running scene to finish before reordering");
	}
	const persisted = [...new Set(rows.map((r) => r.sort_order))].sort(
		(a, b) => a - b,
	);
	const unique = persistedSceneOrder(
		opts.order.filter((n) => Number.isInteger(n)),
		persisted,
	);
	if (unique.length === 0) {
		return { ok: true, generationId: opts.generationId, order: [] };
	}
	const map = new Map(unique.map((old, i) => [old, i]));
	const park = Math.max(0, ...rows.map((r) => r.sort_order)) + 1_000;
	for (const row of rows) {
		if (!map.has(row.sort_order)) continue;
		const { error } = await supabase
			.from("avatar_generation_segments")
			.update({ sort_order: row.sort_order + park })
			.eq("id", row.id);
		if (error) throw new Error(error.message);
	}
	for (const row of rows) {
		const next = map.get(row.sort_order);
		if (next === undefined) continue;
		const { error } = await supabase
			.from("avatar_generation_segments")
			.update({ sort_order: next })
			.eq("id", row.id);
		if (error) throw new Error(error.message);
	}
	return { ok: true, generationId: opts.generationId, order: unique };
}

export async function setGenerationMode(opts: {
	userId: string;
	generationId: string;
	treatAs: "joined" | "individual";
}) {
	const supabase = getServiceSupabase();
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	const current = currentSegments(pack.segments) as Array<{
		output_url?: string | null;
	}>;
	const clips = assembleTimelineClips(current);
	const { data, error } = await supabase
		.from("avatar_generations")
		.update({
			treat_as: opts.treatAs,
			joined_clip_id: null,
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.generationId)
		.select("*")
		.single();
	if (error) throw new Error(error.message);
	return {
		ok: true,
		generation: data,
		merge: "editor" as const,
		clips,
		urls: clips.map((c) => c.url),
	};
}

export async function assembleAiContent(opts: {
	userId: string;
	generationId: string;
}) {
	const supabase = getServiceSupabase();
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	const current = currentSegments(pack.segments) as Array<{
		sort_order: number;
		output_url?: string | null;
		duration_sec?: number | null;
		start_frame_url?: string | null;
		end_frame_url?: string | null;
		status?: string | null;
	}>;
	const blocked = assembleBlockedReason(current);
	if (blocked) throw new Error(blocked);
	const clips = assembleTimelineClips(current);
	const storylineId =
		typeof pack.generation.storyline_id === "string"
			? pack.generation.storyline_id
			: null;
	let output = null;
	if (storylineId && clips.length) {
		output = await recordStorylineOutput(supabase, {
			userId: opts.userId,
			storylineId,
			kind: "joined",
			clipUrls: clips.map((c) => c.url),
			generationId: opts.generationId,
		});
	}
	const first = clips[0];
	return {
		ok: true,
		merge: "editor" as const,
		generationId: opts.generationId,
		storylineId,
		output,
		clips,
		nextStep: first
			? {
					workflow: "editor-authoring",
					step: 1,
					label:
						"Place the hops as one AI Scene in Chrome (inspector can regenerate or insert hops). Do not concat in Comfy.",
					tool: "avatar_assemble_in_editor",
					args: { generationId: opts.generationId },
					remaining:
						"avatar_assemble_in_editor → editor_state → editor_render_preview",
				}
			: undefined,
	};
}

/**
 * A scene the person's page ran on their own compute (dispatchScene inTab): its take is stamped
 * done with the clip it uploaded, or failed. Only the take's own editors, and only a running take
 * that no queued job owns.
 */
export async function finishTabScene(opts: {
	userId: string;
	generationId: string;
	segmentId: string;
	outputUrl?: string | null;
	lastFrameUrl?: string | null;
	failed?: boolean;
}) {
	const supabase = getServiceSupabase();
	const pack = await listGenerationWithSegments(supabase, opts.generationId);
	if (!pack) throw new Error("Generation not found");
	await assertPackAccess(supabase, pack, opts.userId, "editor");
	const segment = (pack.segments as Array<{ id: string; status?: string | null; job_id?: string | null }>).find(
		(s) => s.id === opts.segmentId,
	);
	if (!segment) throw new Error("Segment not found");
	if (segment.status !== "running" || segment.job_id) throw new Error("This take is not waiting on your page.");
	const http = (v: string | null | undefined) => (typeof v === "string" && /^https:\/\//i.test(v.trim()) ? v.trim() : null);
	const outputUrl = http(opts.outputUrl);
	if (!opts.failed && !outputUrl) throw new Error("The clip needs an https address.");
	await updateSegment(supabase, opts.segmentId, {
		status: opts.failed ? "failed" : "done",
		...(opts.failed ? {} : { output_url: outputUrl, last_frame_url: http(opts.lastFrameUrl) }),
	});
	return { ok: true, status: opts.failed ? ("failed" as const) : ("done" as const), segmentId: opts.segmentId };
}

export async function markSegmentFromJob(opts: {
	segmentId: string;
	status: "done" | "failed";
	outputUrl?: string | null;
	lastFrameUrl?: string | null;
	clipId?: string | null;
}) {
	const supabase = getServiceSupabase();
	return updateSegment(supabase, opts.segmentId, {
		status: opts.status,
		output_url: opts.outputUrl ?? null,
		last_frame_url: opts.lastFrameUrl ?? null,
		clip_id: opts.clipId ?? null,
	});
}
