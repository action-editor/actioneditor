/**
 * mcp-editor-ops.ts — Stateful, one-op-at-a-time editor authoring for the MCP
 * relay.
 *
 * Each exported function performs a SINGLE mutation on the live editor
 * `useProjectStore` singleton (the same store the Inspector drives). Because the
 * store is a browser singleton, state persists across independent MCP relay
 * jobs while the tab stays open — so an MCP client can build a template edit by
 * edit (add track → add media → set transform → add captions → …), render a
 * preview image at any point to verify, then save it as a re-editable template.
 *
 * This intentionally does NOT use build-slides-into-editor.ts. It calls the same
 * low-level store methods the editor UI calls, so results render identically in
 * editor_render_preview, template_render_image, and the generate_* pipelines.
 *
 * Coordinate conventions (matching the render engine):
 *   - text and graphics (svg/shape/sticker) clips: position is NORMALIZED 0..1
 *     (0.5 = center); text scale multiplies its drawn size.
 *   - media clips: position is CANVAS PIXELS, center origin (0,0 = center);
 *     scale multiplies the size the source is first fitted to the canvas at
 *     (mediaCanvasBox gives the resulting box in pixels).
 *   Tools take x/y as 0..1 and convert; raw keyframes are stored as given
 *   unless the call names its `units` (toStoredPosition).
 */

import { WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import { studioClipSeconds } from "@/lib/compute/hf-studio";
import { seedFrom } from "@/lib/image/seed";
import { generationKindForTool, ownMachinesBeforeSite, runOrderFor, withRowModel, type WorkRoutePreference } from "@/lib/compute/work-routes";
import { runnerForRunOn, runOnValueForRunner, takeNextJobPick } from "@/lib/compute/next-job-pick";
import { RUN_ON_ARG } from "@/lib/mcp/scheduled-run-on";
import { type RunSpec, runsForText, runsFromSpecs } from "@actioneditor/core/text/styled-runs";
import type {
	Action,
	ActionResult,
	AdjustmentType,
	BlendMode,
	ChainedAudioEffectType,
	Clip,
	EasingType,
	Effect,
	EmphasisAnimation,
	LUTData,
	Mask,
	MaskEngine,
	MaterialOverride,
	MediaItem,
	MoodTag,
	Object3DClip,
	ObjectTexture,
	PhotoBlendMode,
	PrimitiveKind,
	SceneClip,
	ShapeClip,
	ShapeStyle,
	SoundItem,
	SoundLibraryFilter,
	StickerClip,
	SVGClip,
	TextClip,
	TextStyle,
	Transform,
} from "@actioneditor/core";
import { svgAnimationPresetRegistry } from "@actioneditor/core";
import {
	isEntryKeyframe,
	isExitKeyframe,
	MEDIA_TRANSITIONS,
	mediaTransitionKeyframes,
	readClipFades,
} from "../editor/clip-fades";
import { ADD_MEDIA_MAX_ITEMS, planAddMediaBatch } from "./add-media-batch";
import { mediaItemHasSound } from "../editor/library-file-kind";
import { planMediaDrop } from "@/lib/media/drop-plan";
import {
	ADJUSTMENT_TYPES,
	CHAINED_AUDIO_EFFECT_TYPES,
	DEFAULT_GRAPHIC_TRANSFORM,
	DEFAULT_OBJECT_TRANSFORM_3D,
	DEFAULT_SCENE_CAMERA,
	DEFAULT_SCENE_LIGHTS,
	DEFAULT_SCENE_VIEWPORT,
	getBeatSyncEngine,
	getSpeedEngine,
	initializeBackgroundRemovalEngine,
	keyframeEngine,
	mediaCanvasBox,
	MOOD_TAGS,
	MUSIC_GENRES,
	PHOTO_BLEND_MODES,
	parseLutText,
	RENDERED_EFFECT_TYPES,
	RETOUCH_TOOLS,
	readClipPan,
	readClipSpeed,
	resolvePipPreset,
	SFX_CATEGORIES,
	SPEED_MAX,
	SPEED_MIN,
	sampleAlongPath,
	takeToClipData,
	toMono,
	visemesFromAudio,
} from "@actioneditor/core";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { LocalMotionSettings } from "@/lib/ai-scene/local-motion";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import {
	type ClipTimingPolicy,
	isDefaultClipTiming,
	normalizeClipTiming,
} from "@/lib/clip/timing";
import {
	aiSceneQuality,
	canvasSummary,
	defaultCaptionFontSize,
	type FontSizeCorrection,
	portraitQuality,
	resolveCaptionFontSize,
} from "@/lib/mcp/quality-defaults";
import {
	dimensionsFor,
	RESOLUTION_SHORT_SIDE,
	resolveVideoFormat,
} from "@/lib/mcp/video-format";
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import {
	saveProjectAsTemplate,
	waitForEditorReady,
} from "@/lib/editor/automation";
import {
	type LiveShapeLike,
	syncShapeGeometry,
} from "@/lib/editor/sideband/shape-clip";
import { type LiveSvgLike, syncSvgGeometry } from "@/lib/editor/sideband/svg-clip";
import type { VideoTemplateSettings } from "@/lib/video-template/types";
import { getEditorHost } from "@/packages/editor-host";
import { KOKORO_VOICES } from "@/packages/actioneditor-editor/editor/inspector/tts-constants";
import type { VideoEffectType } from "../bridges/effects-bridge";
import { adoptClipEffectChain } from "./effect-chain-adopt";
import {
	isPluginTransitionId,
	isRegisteredTransition,
	listTransitions,
	type TransitionId,
} from "@actioneditor/core";
import { applyTransition } from "../bridges/transition-bridge";
import { commitPendingClipHistory } from "../stores/project-store";
import {
	activeJobSessionId,
	adoptEditorSession,
	assertActiveJobSession,
	heldTemplateVersion,
	noteHeldSessionTemplate,
	noteSessionMatchesTemplate,
	noteSessionProjectReady,
	sessionHasEdits,
} from "./editor-session-realm";
import { BACKGROUND_REQUEST_HEADER } from "@/lib/plan/upgrade-offers";
import { TemplateChangedError } from "@/lib/template/version";
import { planClipExtendTrim, runClipExtendTrim } from "./extend-trim";
import { presenterModeFor } from "./presenter-mode";
import { moveExitKeyframesWithEnd, TRIM_CLIP_LABEL } from "./trim-history";
import {
	clamp01,
	normalizeColorWheels,
	normalizeCurves,
	normalizeHsl,
	num,
	parseKeyColor,
	parseMaskPoints,
	POSITION_UNITS,
	type PositionUnits,
	requireNum,
	requireOneOf,
	requireStr,
	str,
	toStoredPosition,
} from "./mcp-arg-coercion";
import {
	clipLineageDetail,
	maybePrepare,
	resolveSizeArgs,
	resolveTimeArg,
} from "./mcp-export-ops";
import {
	crossClipTransitionParams,
	requireCaptionAnimation,
	requireParticlePreset,
	requirePipPreset,
	requireSvgAnimation,
	requireTextAnimation,
} from "./mcp-registered-ids";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import {
	MCP_ADDABLE_TRACK_TYPE_IDS,
	type TrackTypeId,
} from "@/packages/actioneditor-core/src/types/track-types";
import type { LinkedSpace } from "@/lib/node-link/browser-spaces";

type ProjectStore = typeof import("../stores/project-store")["useProjectStore"];
type TrackType = TrackTypeId;

export interface OpProgress {
	phase: string;
	message: string;
	progress: number;
	chunksDone?: number;
	chunksTotal?: number;
}
type Report = (p: OpProgress) => void;
const noop: Report = () => {};

/**
 * Run a long, progress-less async step (Kokoro model load + tts.generate can run
 * silently for minutes) while emitting a CHANGING heartbeat, so the MCP relay's
 * 120s idle watchdog (lib/mcp/relay.ts) doesn't mark the job stale and kill it.
 *
 * The relay only resets its stall timer when the progress JSON CHANGES, so the
 * heartbeat appends an elapsed-seconds counter to the message (a constant
 * payload would NOT reset it). Interval is well under the 120s window.
 *
 * `work` is handed a reporter of its own. Anything it reports through that
 * becomes what the heartbeat ticks, so a step that does have progress of its own
 * isn't dragged back to `base` every twelve seconds.
 */
async function withSynthHeartbeat<T>(
	report: Report,
	base: OpProgress,
	work: (report: Report) => Promise<T>,
	intervalMs = 12_000,
): Promise<T> {
	const startedAt = Date.now();
	let latest = base;
	// Only the work's own reports move `latest`; a heartbeat that fed itself would
	// append one elapsed suffix per tick.
	const inner: Report = (p) => {
		latest = p;
		report(p);
	};
	inner(base);
	const timer = setInterval(() => {
		const secs = Math.round((Date.now() - startedAt) / 1000);
		report({
			phase: latest.phase,
			message: `${latest.message} (${secs}s elapsed)`,
			progress: latest.progress,
		});
	}, intervalMs);
	try {
		return await work(inner);
	} finally {
		clearInterval(timer);
	}
}

/**
 * Reject `work` if it hasn't settled within `ms`.
 *
 * For waits on a browser event that may simply never fire — a `<video>` pointed at
 * an unreachable URL emits neither `loadeddata` nor `error`. An MCP caller polling
 * such a job can't tell a slow decode from a dead one, so the wait is bounded and
 * the message says what to check.
 */
async function withTimeout<T>(
	work: Promise<T>,
	ms: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * How long to wait for a `<video>` to report its first frame.
 *
 * Generous, because this covers a cold CDN fetch of a large source file on a slow
 * connection, not just the decode.
 */
const VIDEO_LOAD_TIMEOUT_MS = 60_000;

// ── store access + generic helpers ──────────────────────────────────────────

/** Mark that MCP editor tools own the shared project store so the editor host
 * does not clobber in-flight authoring with a late page-template loadProject. */
function markMcpOwnsStore(): void {
	if (typeof window === "undefined") return;
	(
		window as unknown as { __mcpEditorOwnsStore?: number }
	).__mcpEditorOwnsStore = Date.now();
}

/**
 * Hand the shared store back to the page.
 *
 * The claim otherwise only expires on a 30-minute timer, so a user who opens the
 * editor right after an agent finishes sees a blank canvas: the host skips its
 * `loadProject` because the stale claim still looks live. Releasing on a
 * successful `editor_save_template` is safe — the authoring is persisted, and
 * the next editor_* tool re-claims through `getStore()`.
 */
export function releaseMcpStore(): void {
	if (typeof window === "undefined") return;
	delete (window as unknown as { __mcpEditorOwnsStore?: number })
		.__mcpEditorOwnsStore;
}

/**
 * Crash recovery for agent-authored sessions. `initializeAutoSave` normally runs
 * on EditorInterface mount, which never happens in a tab that only hosts the MCP
 * relay — so an agent could author for an hour with nothing snapshotted. Safe to
 * call repeatedly; the store guards against duplicate subscribers.
 */
async function startSessionAutoSave(store: ProjectStore): Promise<void> {
	try {
		await store.getState().initializeAutoSave();
	} catch (error) {
		console.warn("[mcp-editor] auto-save unavailable:", error);
	}
}

async function getStore(): Promise<ProjectStore> {
	const mod = await import("../stores/project-store");
	return mod.useProjectStore;
}

/** Store access for mutations — waits for host init and refuses during generate. */
async function getStoreForMutation(): Promise<ProjectStore> {
	// Before anything else: is this call even about the project loaded here? One
	// realm holds one template, so a mismatch means the edit would land on another
	// agent's work. See editor-session-realm.ts.
	assertActiveJobSession();
	const store = await getStore();
	const started = Date.now();
	while (store.getState().editorInitializing && Date.now() - started < 15_000) {
		await new Promise((r) => setTimeout(r, 50));
	}
	if (store.getState().generationInProgress) {
		throw new Error(
			"A generate/reframe run currently owns the editor store. Wait for it to finish (or cancel it), then retry editor_* tools.",
		);
	}
	markMcpOwnsStore();
	return store;
}

function countClipsOnTracksOfType(
	store: ProjectStore,
	type: "video" | "image",
): number {
	let n = 0;
	for (const t of store.getState().project.timeline.tracks) {
		if (t.type !== type) continue;
		n += (t.clips ?? []).length;
	}
	return n;
}

/** Prefer an existing video track over stacking empty duplicates. */
async function resolveVideoTrackId(
	store: ProjectStore,
	explicitTrackId?: string,
): Promise<string> {
	if (explicitTrackId) return explicitTrackId;
	const tracks = store
		.getState()
		.project.timeline.tracks.filter((t) => t.type === "video");
	if (tracks.length === 0) return addTrackAndGet(store, "video", 0);
	const footageSec = (t: (typeof tracks)[number]) =>
		(t.clips ?? []).reduce((sum, c) => sum + (c.duration || 0), 0);
	// Prefer a track that already has footage (keeps clip on the main lane).
	const withFootage = [...tracks]
		.filter((t) => footageSec(t) > 0)
		.sort((a, b) => footageSec(b) - footageSec(a));
	if (withFootage[0]) return withFootage[0].id;
	const empty = tracks.find((t) => (t.clips ?? []).length === 0);
	if (empty) return empty.id;
	return tracks[0].id;
}

/**
 * The row editor_add_media uses for a `trackId` it was given. One that cannot
 * hold this kind (a title or graphics row, captions, audio for a picture) is
 * not used: the clip goes where a drop on that row puts it (the nearest row of
 * its kind that is free there, else a new one next to it), and `trackNote`
 * says so. It used to be added to the named row, and an image on a title row
 * was saved as a title reading "Text". A trackId that names no row is passed
 * on, so the add fails as before.
 */
async function rowForNamedTrack(
	store: ProjectStore,
	trackId: string,
	kind: "image" | "video" | "audio",
	start: number,
	duration: number,
): Promise<{ trackId: string; trackNote?: string }> {
	const tracks = store.getState().project.timeline.tracks;
	const named = tracks.find((t) => t.id === trackId);
	if (!named) return { trackId };
	const plan = planMediaDrop({
		tracks,
		laneTrackId: trackId,
		media: { kind, hasSound: kind === "audio" },
		start,
		duration,
		ownKindOnly: true,
	});
	if (plan.action === "here") return { trackId };
	const target =
		plan.action === "existing" ? plan.trackId : await addTrackAndGet(store, plan.trackType, plan.insertAt);
	const row = store.getState().project.timeline.tracks.find((t) => t.id === target);
	return {
		trackId: target,
		trackNote: `trackId ${trackId} was not used: ${plan.reason}. The ${kind} is on ${plan.action === "new" ? "a new" : "the"} ${kind} row "${row?.name ?? target}" (${target}).`,
	};
}

async function addTrackAndGet(
	store: ProjectStore,
	type: TrackType,
	position?: number,
): Promise<string> {
	const before = new Set(
		store.getState().project.timeline.tracks.map((t) => t.id),
	);
	const res = await store.getState().addTrack(type, position);
	if (!res.success) throw new Error(`Failed to add ${type} track`);
	const created = store
		.getState()
		.project.timeline.tracks.find((t) => !before.has(t.id));
	if (!created) throw new Error(`Could not locate new ${type} track`);
	return created.id;
}

async function importAndGetMediaId(
	store: ProjectStore,
	file: File,
): Promise<string> {
	const before = new Set(
		store.getState().project.mediaLibrary.items.map((m) => m.id),
	);
	const res = await store.getState().importMedia(file);
	if (!res.success)
		throw new Error(
			`Failed to import media: ${res.error?.message ?? "unknown"}`,
		);
	const items = store.getState().project.mediaLibrary.items;
	const created =
		items.find((m) => !before.has(m.id)) ?? items[items.length - 1];
	if (!created) throw new Error("Media item not found after import");
	return created.id;
}

async function addClipAndGet(
	store: ProjectStore,
	trackId: string,
	mediaId: string,
	startTime: number,
): Promise<string> {
	const t0 = store
		.getState()
		.project.timeline.tracks.find((t) => t.id === trackId);
	const before = new Set((t0?.clips ?? []).map((c) => c.id));
	const res = await store.getState().addClip(trackId, mediaId, startTime);
	if (!res.success)
		throw new Error(`Failed to add clip: ${res.error?.message ?? "unknown"}`);
	const t1 = store
		.getState()
		.project.timeline.tracks.find((t) => t.id === trackId);
	const created = (t1?.clips ?? []).find((c) => !before.has(c.id));
	if (!created) throw new Error("Clip not found after add");
	return created.id;
}

function setClipTiming(
	store: ProjectStore,
	clipId: string,
	startTime: number,
	duration: number,
	inPoint = 0,
): void {
	const project = store.getState().project;
	const tracks = project.timeline.tracks.map((t) => ({
		...t,
		clips: t.clips.map((c) =>
			c.id === clipId
				? { ...c, startTime, duration, inPoint, outPoint: inPoint + duration }
				: c,
		),
	}));
	store.setState({
		project: { ...project, timeline: { ...project.timeline, tracks } },
	});
	// Recorded, inside the caller's undo group: unrecorded, a redo of the add put
	// the clip back at the length the add gave it (5 s for a still) instead.
	store.getState().actionExecutor.recordApplied(
		{
			type: "clip/restoreGeometry",
			id: crypto.randomUUID(),
			timestamp: Date.now(),
			params: {
				clips: [
					{ id: clipId, startTime, duration, inPoint, outPoint: inPoint + duration },
				],
			},
		} as Action,
		project,
	);
	// Retiming a clip is the most common way an agent changes how long the video
	// runs, and the backdrop is defined relative to that.
	store.getState().syncBackgroundTrack();
}

function setMediaOriginalUrl(
	store: ProjectStore,
	mediaId: string,
	url: string,
): void {
	const project = store.getState().project;
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, originalUrl: url } : m,
	);
	store.setState({
		project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } },
	});
	// A redo of the import puts back the item its history entry holds, taken
	// before this URL was known. After an undo and a redo of an add, a save
	// wrote the clip with no src and the template reopened with a placeholder.
	const history = store.getState().actionHistory.getHistory();
	for (let i = history.length - 1; i >= 0; i--) {
		const action = history[i];
		const item = action.params.mediaItem as MediaItem | undefined;
		if (action.type === "media/import" && item?.id === mediaId) {
			action.params.mediaItem = { ...item, originalUrl: url };
			break;
		}
	}
}

/**
 * A picture for a media item in the library and on its clips, when the
 * generator has a better one than the first frame (a Street Interview's
 * plate for its video, whose first frame is the empty place).
 */
export async function editorSetMediaThumbnail(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const mediaId = requireStr(args.mediaId, "mediaId", "set");
	const url = requireStr(args.url, "url", "set");
	const project = store.getState().project;
	if (!project.mediaLibrary.items.some((m) => m.id === mediaId)) {
		throw new Error(`Media ${mediaId} is not in the library.`);
	}
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, thumbnailUrl: url } : m,
	);
	store.setState({
		project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } },
	});
	return { ok: true, mediaId, thumbnailUrl: url };
}

function bumpTimelineDuration(store: ProjectStore, end: number): void {
	const project = store.getState().project;
	const duration = Math.max(project.timeline.duration ?? 0, end);
	store.setState({
		project: { ...project, timeline: { ...project.timeline, duration } },
	});
	store.getState().syncBackgroundTrack();
}

function extFromMime(mime: string): string {
	if (mime.includes("png")) return "png";
	if (mime.includes("webp")) return "webp";
	if (mime.includes("gif")) return "gif";
	if (mime.includes("svg")) return "svg";
	if (mime.includes("mp4")) return "mp4";
	if (mime.includes("webm")) return "webm";
	if (mime.includes("quicktime") || mime.includes("mov")) return "mov";
	if (mime.includes("wav")) return "wav";
	if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
	if (mime.includes("aac") || mime.includes("m4a")) return "m4a";
	return "bin";
}

/** Classify a clip id so ops can dispatch to the right store method + units. */
type ClipKind = "text" | "svg" | "shape" | "sticker" | "media" | "unknown";

/**
 * Only MEDIA (regular timeline) clips store position in canvas PIXELS (center
 * origin). Text and svg/shape/sticker clips use NORMALIZED 0..1 (0.5 = center).
 * Getting this wrong sends a clip far off-canvas.
 */
function isPixelSpace(kind: ClipKind): boolean {
	return kind === "media";
}

function classifyClip(store: ProjectStore, clipId: string): ClipKind {
	const s = store.getState();
	if (s.getTextClip(clipId)) return "text";
	if (s.getSVGClip(clipId)) return "svg";
	if (s.getShapeClip(clipId)) return "shape";
	if (s.getStickerClip(clipId)) return "sticker";
	const regular = s.project.timeline.tracks
		.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (regular) return "media";
	return "unknown";
}

/** Resolve a dot/bracket path against an object → { found, value }. */
function getByPath(
	root: unknown,
	path: string,
): { found: boolean; value: unknown } {
	const segments = path
		.replace(/\[(\w+)\]/g, ".$1")
		.split(".")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	let cur: unknown = root;
	for (const seg of segments) {
		if (cur == null || typeof cur !== "object")
			return { found: false, value: undefined };
		const key = /^\d+$/.test(seg) ? Number(seg) : seg;
		cur = (cur as Record<string | number, unknown>)[key];
		if (cur === undefined) return { found: false, value: undefined };
	}
	return { found: true, value: cur };
}

function findClipTiming(
	store: ProjectStore,
	clipId: string,
): { startTime: number; duration: number } | null {
	const s = store.getState();
	// Every kind, in the order classifyClip resolves them. Shapes and stickers
	// were missing, which is why editor_set_motion_path answered "clip not found"
	// for a star it could animate perfectly well — the keyframe writer handles
	// graphics, only this lookup ahead of it did not.
	const engineClip = findEngineClip(store, clipId);
	if (engineClip)
		return { startTime: engineClip.startTime, duration: engineClip.duration };
	const regular = s.project.timeline.tracks
		.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (regular)
		return { startTime: regular.startTime, duration: regular.duration };
	return null;
}

/** A text/shape/svg/sticker clip by id, from whichever engine holds it. */
function findEngineClip(
	store: ProjectStore,
	clipId: string,
): TextClip | ShapeClip | SVGClip | StickerClip | undefined {
	const s = store.getState();
	return (
		s.getTextClip(clipId) ??
		s.getShapeClip(clipId) ??
		s.getSVGClip(clipId) ??
		s.getStickerClip(clipId)
	);
}

// ── lifecycle ────────────────────────────────────────────────────────────────

/**
 * Remember which pipeline this editor session should save onto. A headless
 * worker has no Generate tab, so Save only auto-attaches when this is set
 * (from editor_begin / editor_save_template pipelineId).
 */
async function rememberDestinationPipeline(
	args: Record<string, unknown>,
): Promise<string | null> {
	const { getMcpRelayPipelineId, setMcpRelayPipelineId } = await import(
		"./mcp-relay-client"
	);
	const fromArgs = str(args.pipelineId).trim();
	if (fromArgs) setMcpRelayPipelineId(fromArgs);
	return fromArgs || getMcpRelayPipelineId()?.trim() || null;
}

export async function editorBegin(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	report({ phase: "prepare", message: "Preparing editor…", progress: 10 });
	await waitForEditorReady();
	const store = await getStoreForMutation();

	// Throws on contradictory input rather than committing a canvas the user
	// didn't ask for — resizing later rescales every layer.
	const format = resolveVideoFormat(args);
	const { width, height } = format;
	const name = str(args.name, "Untitled Template");

	store.getState().createNewProject(name, {
		width,
		height,
		frameRate: 30,
		sampleRate: 48000,
		channels: 2,
	});
	markMcpOwnsStore();
	try {
		const { useEngineStore } = await import("../stores/engine-store");
		useEngineStore.getState().titleEngine?.clear();
		useEngineStore.getState().getGraphicsEngine?.()?.clearCache();
	} catch {
		/* non-fatal */
	}
	try {
		// Particle emitters live on a singleton engine that createNewProject
		// doesn't touch, so a prior session's particles leak into this fresh
		// project (they render as stray dots). reset() only empties existing
		// emitters — they stay registered and re-emit on the next tick — so the
		// effect and emitter maps have to be cleared outright.
		const { getParticleEngine } = await import("@actioneditor/core");
		getParticleEngine().loadEffects([]);
	} catch {
		/* non-fatal */
	}

	if (typeof args.background === "string" && args.background.trim()) {
		await insertBackground(args.background.trim());
	}

	// Snapshot from here on, not from whenever a human happens to mount the editor.
	await startSessionAutoSave(store);

	// The project exists now, so this realm is the one holding that session — and
	// every later edit for it routes back here. Adopting earlier would claim a
	// session for a project that failed to materialize.
	adoptEditorSession(activeJobSessionId());
	noteSessionProjectReady(name);

	const pipelineId = await rememberDestinationPipeline(args);
	report({ phase: "done", message: "New project ready", progress: 100 });
	return {
		ok: true,
		name,
		width,
		height,
		// The size in one block the model can read back to the user before it
		// draws: every later position is a fraction of it.
		canvas: canvasSummary(width, height, format),
		format: formatSummary(format),
		...(pipelineId ? { pipelineId } : {}),
		...sessionHandoff(activeJobSessionId()),
	};
}

/**
 * Load a saved template into the live store. Does not create a new project.
 * Session/autosave rules match editorBegin so later editor_* calls stay pinned.
 */
export async function editorOpen(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const templateId = str(args.templateId).trim();
	if (!templateId) throw new Error("templateId is required");
	report({ phase: "prepare", message: "Preparing editor…", progress: 8 });
	await waitForEditorReady();
	const store = await getStoreForMutation();
	report({ phase: "loading", message: "Loading template…", progress: 20 });
	const { loadTemplateIntoStore } = await import(
		"@/lib/ai-director/load-template-into-store"
	);
	await loadTemplateIntoStore({ templateId, context, hydrateMedia: true });
	// The undo steps saved with the template come back, so this session's save
	// keeps them instead of replacing them with only its own.
	await (await import("./editor-session-load")).restoreSavedEditHistory();
	markMcpOwnsStore();
	await startSessionAutoSave(store);
	adoptEditorSession(activeJobSessionId(), templateId);
	const pipelineId = await rememberDestinationPipeline(args);
	const project = store.getState().project;
	const name = project.name || "Untitled Template";
	noteSessionProjectReady(name);
	noteSessionMatchesTemplate();
	// Loaded as saved, so autosave counts it saved in the shape its check hashes
	// (the load marks the store's bare project, which never matches that), and a
	// render of this template can run in this tab next (lib/mcp/visible-editor.ts).
	// Not under the editor on screen, whose host keeps its own mark.
	if (!visibleEditorOpen() && !store.getState().generationInProgress) {
		const { autoSaveManager } = await import("./auto-save");
		autoSaveManager.markProjectSaved();
	}
	const width = project.settings.width;
	const height = project.settings.height;
	report({ phase: "done", message: "Template loaded", progress: 100 });
	return {
		ok: true,
		templateId,
		name,
		width,
		height,
		canvas: canvasSummary(width, height),
		...(pipelineId ? { pipelineId } : {}),
		...sessionHandoff(activeJobSessionId()),
	};
}

/**
 * What an agent needs to keep writing this template and not another one.
 * `sessionId` is optional on later calls — the connection auto-binds — and
 * required in practice once a second template is open.
 */
function sessionHandoff(sessionId: string | null): {
	sessionId?: string;
	nextStep?: {
		workflow: string;
		step: number;
		tool: string;
		args: { sessionId: string };
		label: string;
	};
} {
	if (!sessionId) return {};
	return {
		sessionId,
		nextStep: {
			workflow: "template-authoring",
			step: 2,
			tool: "editor_state",
			args: { sessionId },
			label:
				"This template is its own editor session (a tab). Pass sessionId on later editor_* calls when more than one template is open.",
		},
	};
}

/**
 * The size decision, echoed back so the caller can see what it actually got and
 * — when we had to fill something in — what to put to the user before the
 * layout work makes the canvas expensive to change.
 */
function formatSummary(format: ReturnType<typeof resolveVideoFormat>) {
	return {
		ratio: format.ratio,
		orientation: format.orientation,
		resolution: format.resolution,
		complete: format.complete,
		assumed: format.assumed,
		notes: format.notes,
		...(format.question ? { askUser: format.question.question } : {}),
	};
}

/** Name the tier a short side lands on, or undefined for an off-preset canvas. */
function resolutionIdFor(shortSide: number): string | undefined {
	return Object.keys(RESOLUTION_SHORT_SIDE).find(
		(id) => RESOLUTION_SHORT_SIDE[id] === shortSide,
	);
}

/**
 * Full-canvas solid background, on the same `background` track the Inspector
 * uses.
 *
 * This used to add a *graphics* track at index 0 holding a full-canvas SVG.
 * Tracks are drawn highest-index-first, so index 0 is the front: the backdrop
 * covered every layer added after it. Going through the normal background
 * track fixes the stacking and means the colour rasterises, uploads and
 * round-trips like any other backdrop rather than needing its own sideband.
 */
async function insertBackground(color: string): Promise<void> {
	const [{ applyBackgroundPreset }, { solidBackgroundPreset }] =
		await Promise.all([
			import("./background-track-ops"),
			import("./background-generator"),
		]);
	await applyBackgroundPreset(solidBackgroundPreset(color));
}

export async function editorAddTrack(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const type = str(args.type) as TrackType;
	// The types the tool's schema offers (lib/mcp/tools/editor.ts): all but 3D.
	const valid: readonly TrackType[] = MCP_ADDABLE_TRACK_TYPE_IDS;
	if (!valid.includes(type)) throw new Error(`Invalid track type: ${type}`);
	// A backdrop is only a backdrop if it is behind everything, and there is only
	// ever one, so its position is not the caller's to choose.
	if (type === "background") {
		const existing = store
			.getState()
			.project.timeline.tracks.find((t) => t.type === "background");
		if (existing) return { ok: true, trackId: existing.id, type };
		const trackId = await addTrackAndGet(
			store,
			type,
			store.getState().project.timeline.tracks.length,
		);
		return { ok: true, trackId, type };
	}
	// Index 0 is the front (the timeline's top row), and that is where every
	// add_* tool puts the track it makes for itself. This one appended instead,
	// at the back, so a photo added to a new track sat hidden behind the
	// slides. Audio and caption tracks do not stack, so their index is moot.
	const position =
		typeof args.position === "number" ? Math.round(args.position) : 0;
	const trackId = await addTrackAndGet(store, type, position);
	return { ok: true, trackId, type };
}

export async function editorState() {
	const store = await getStore();
	const p = store.getState().project;

	// Text lives in the TitleEngine and SVG/shape/sticker clips live in the
	// GraphicsEngine — NOT in track.clips (which only holds media). Gather them
	// and group every clip under its owning track so callers can discover
	// clipIds/trackIds for any kind, not just media.
	type StateClip = {
		id: string;
		kind: string;
		start: number;
		duration: number;
		text?: string;
		mergeKey?: string | null;
		timing?: ClipTimingPolicy | null;
	};
	const byTrack = new Map<string, StateClip[]>();
	const add = (trackId: string | undefined, entry: StateClip) => {
		if (!trackId) return;
		const arr = byTrack.get(trackId) ?? [];
		arr.push(entry);
		byTrack.set(trackId, arr);
	};

	for (const t of p.timeline.tracks) {
		for (const c of t.clips ?? []) {
			add(t.id, {
				id: c.id,
				kind: "media",
				start: c.startTime,
				duration: c.duration,
				...(c.mergeKey ? { mergeKey: c.mergeKey } : {}),
				...(c.timing ? { timing: c.timing } : {}),
			});
		}
	}

	const allText = store.getState().getAllTextClips();
	for (const c of allText) {
		add((c as { trackId?: string }).trackId, {
			id: c.id,
			kind: "text",
			start: c.startTime,
			duration: c.duration,
			text: c.text?.slice(0, 40),
			...(c.mergeKey ? { mergeKey: c.mergeKey } : {}),
			...(c.timing ? { timing: c.timing } : {}),
		});
	}

	let orphanGraphics = 0;
	try {
		const { useEngineStore } = await import("../stores/engine-store");
		const ge = useEngineStore.getState().getGraphicsEngine?.();
		const push = (
			list: Array<{
				id: string;
				trackId?: string;
				startTime: number;
				duration: number;
			}>,
			kind: string,
		) => {
			for (const c of list ?? []) {
				if (!c.trackId || !p.timeline.tracks.some((t) => t.id === c.trackId))
					orphanGraphics++;
				add(c.trackId, {
					id: c.id,
					kind,
					start: c.startTime,
					duration: c.duration,
				});
			}
		};
		push(ge?.getAllSVGClips?.() ?? [], "svg");
		push(ge?.getAllShapeClips?.() ?? [], "shape");
		push(ge?.getAllStickerClips?.() ?? [], "sticker");
		push(ge?.getAllLottieClips?.() ?? [], "lottie");
		// Clips drawn by a clip kind, named by kind.
		for (const c of ge?.getAllPluginClips?.() ?? []) {
			if (!c.trackId || !p.timeline.tracks.some((t) => t.id === c.trackId))
				orphanGraphics++;
			add(c.trackId, {
				id: c.id,
				kind: c.kind,
				start: c.startTime,
				duration: c.duration,
			});
		}
	} catch {
		/* graphics engine unavailable — media/text still reported */
	}

	// 3D scenes and the objects inside them live in the SceneEngine, so without
	// this a scene3d track reads as empty and an agent adds a second one.
	const { sceneEngine } = await import("@actioneditor/core");
	for (const scene of sceneEngine.getAllSceneClips()) {
		add(scene.trackId, {
			id: scene.id,
			kind: "scene3d",
			start: scene.startTime,
			duration: scene.duration,
			text: scene.name,
		});
	}
	for (const object of sceneEngine.getAllObjectClips()) {
		add(object.trackId, {
			id: object.id,
			kind: "object3d",
			start: object.startTime,
			duration: object.duration,
			text: object.name,
		});
	}

	// Captions/subtitles live in timeline.subtitles (their own model), NOT in
	// track.clips — attribute each block to its owning captions track so callers
	// can discover caption ids/trackIds instead of seeing an empty track.
	for (const s of p.timeline.subtitles ?? []) {
		const sub = s as {
			id?: string;
			trackId?: string;
			startTime?: number;
			endTime?: number;
			text?: string;
		};
		const start = sub.startTime ?? 0;
		add(sub.trackId, {
			id: sub.id ?? "",
			kind: "caption",
			start,
			duration: Math.max(0, (sub.endTime ?? start) - start),
			text: sub.text?.slice(0, 40),
		});
	}

	const tracks = p.timeline.tracks.map((t, index) => ({
		id: t.id,
		type: t.type,
		index,
		hidden: !!(t as { hidden?: boolean }).hidden,
		clips: (byTrack.get(t.id) ?? []).sort((a, b) => a.start - b.start),
	}));
	const textClips = allText.map((c) => ({
		id: c.id,
		start: c.startTime,
		duration: c.duration,
		text: c.text?.slice(0, 40),
		...(c.mergeKey ? { mergeKey: c.mergeKey } : {}),
		...(c.timing ? { timing: c.timing } : {}),
		// How many word styles it has; editor_get_clip lists them.
		...(c.styledRuns?.runs.length ? { styledWords: runsForText(c.styledRuns, c.text).length } : {}),
	}));
	const subtitleCount = (p.timeline.subtitles ?? []).length;

	// Content duration = furthest clip end across ALL kinds (media, text,
	// graphics, captions). p.timeline.duration only reflects media/subtitles and
	// undercounts text/graphics-engine clips (which live outside track.clips), so
	// take the max of both. Exclude the full-canvas background (an SVG inserted
	// spanning 3600s) so it doesn't inflate the reported length.
	const BACKGROUND_SENTINEL_SEC = 3600;
	// A `background` track is stretched to fit the content, so measuring it here
	// would pin the content to whatever length the backdrop already had.
	const backgroundTrackIds = new Set(
		p.timeline.tracks.filter((t) => t.type === "background").map((t) => t.id),
	);
	let contentEnd = 0;
	for (const [trackId, arr] of byTrack) {
		if (backgroundTrackIds.has(trackId)) continue;
		for (const c of arr) {
			if (c.duration >= BACKGROUND_SENTINEL_SEC) continue;
			contentEnd = Math.max(contentEnd, c.start + c.duration);
		}
	}
	const duration = Math.max(p.timeline.duration ?? 0, contentEnd);

	const videoTracks = tracks.filter((t) => t.type === "video");
	const videoClipCount = videoTracks.reduce((n, t) => n + t.clips.length, 0);
	// `kind: "image"` lands on an image track, so a slideshow, a whiteboard build
	// or an AI-image deck is a finished project with videoClipCount 0. Counted
	// separately, and folded into hasFootage, because telling an agent its images
	// are "footage missing — do not save" is how a good project gets rebuilt as a
	// video one that nobody asked for.
	const imageClipCount = tracks
		.filter((t) => t.type === "image")
		.reduce((n, t) => n + t.clips.filter((c) => c.kind === "media").length, 0);
	// A 3D scene draws real pixels, so a scene-only project is finished work and
	// must not be told its footage is missing.
	const scene3dClipCount = tracks
		.filter((t) => t.type === "scene3d")
		.reduce((n, t) => n + t.clips.length, 0);
	const visualClipCount = videoClipCount + imageClipCount + scene3dClipCount;
	const mediaItemCount = p.mediaLibrary?.items?.length ?? 0;
	const warnings: string[] = [];

	// An object bound to a missing scene renders nothing, and the timeline gives
	// no hint why, so say it here rather than at export time.
	const sceneIds = new Set(sceneEngine.getAllSceneClips().map((s) => s.id));
	const unboundObjects = sceneEngine
		.getAllObjectClips()
		.filter((o) => !sceneIds.has(o.sceneId));
	if (unboundObjects.length > 0) {
		warnings.push(
			`${unboundObjects.length} 3D object(s) are not bound to a scene and will not render: ${unboundObjects
				.map((o) => o.id)
				.join(", ")}. Set sceneId with editor_add_object3d op:update.`,
		);
	}

	if (visualClipCount === 0) {
		warnings.push(
			"No media clips on any video or image track. Footage is missing — call editor_add_media (kind:video or kind:image) and re-check editor_state before save/generate.",
		);
	}
	if (mediaItemCount > 0 && visualClipCount === 0) {
		warnings.push(
			`${mediaItemCount} media library item(s) exist but none are on a video or image track (import without timeline placement, or project was wiped after add).`,
		);
	}

	// AI Scenes look like ordinary video clips in `tracks`, so without this an
	// agent has no way to tell that three clips are one regenerable scene.
	const { readAiRecipes } = await import("../editor/ai-scene-ext");
	const recipes = readAiRecipes();
	const aiScenes = Object.values(recipes.aiScenes).map((scene) => ({
		sceneId: scene.id,
		mode: scene.mode,
		clipIds: scene.clipIds,
		segmentCount: scene.segments.length,
		...(scene.sourceGenerationId
			? { sourceGenerationId: scene.sourceGenerationId }
			: {}),
	}));
	const aiImageClipIds = Object.keys(recipes.aiImages);

	// Where this project is saved, and whether it has edits that are not. An
	// idle session is saved and reloaded, and a realm that dies takes its
	// unsaved edits with it, so an agent should be able to see which it holds.
	const { boundTemplateFor } = await import("./project-template-binding");
	const { autoSaveManager } = await import("./auto-save");
	const { savedStateFields, syncedTemplate } = await import("@/lib/template/sync");
	const savedTemplateId = boundTemplateFor(p.id);

	return {
		name: p.name,
		...savedStateFields({
			templateId: savedTemplateId,
			savedVersion: savedTemplateId
				? (heldTemplateVersion(savedTemplateId) ??
					syncedTemplate(savedTemplateId)?.updatedAt ??
					null)
				: null,
			unsavedEdits:
				sessionHasEdits() || autoSaveManager.hasUnsavedProjectChanges() === true,
		}),
		width: p.settings.width,
		height: p.settings.height,
		duration,
		trackCount: tracks.length,
		tracks,
		textClips,
		subtitleCount,
		videoClipCount,
		imageClipCount,
		...(scene3dClipCount > 0 ? { scene3dClipCount } : {}),
		mediaItemCount,
		hasFootage: visualClipCount > 0,
		...(aiScenes.length > 0 ? { aiScenes } : {}),
		...(aiImageClipIds.length > 0 ? { aiImageClipIds } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
		...(orphanGraphics > 0 ? { orphanGraphics } : {}),
	};
}

/** The AI Scene / AI Image recipe attached to a clip, or null. */
async function aiRecipesFor(
	clipId: string,
): Promise<Record<string, unknown> | null> {
	const { readAiRecipes } = await import("../editor/ai-scene-ext");
	const { findSceneForClip } = await import("@/lib/ai-scene/group");
	const recipes = readAiRecipes();
	const owner = findSceneForClip(recipes.aiScenes, clipId);
	const image = recipes.aiImages[clipId];
	if (!owner && !image) return null;
	return {
		...(owner
			? {
					aiScene: {
						sceneId: owner.sceneId,
						...owner.scene,
						hopIndex: owner.scene.clipIds.indexOf(clipId),
					},
				}
			: {}),
		...(image ? { aiImage: image } : {}),
	};
}

/**
 * Full, Inspector-level detail for one clip in the current project — transform
 * (both pixel + normalized), blending, 3D, emphasis, keyframes, and per-kind
 * fields (text style/animation, svg geometry, media source). Pass `field` to
 * return just one value via dot/bracket path (relative to the detail object).
 */
export async function editorGetClip(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const s = store.getState();
	const width = s.project.settings.width;
	const height = s.project.settings.height;
	const kind = classifyClip(store, clipId);
	// A clip drawn by a clip kind lives in the
	// graphics engine under its own list; the classifier stays as it is, since
	// other tools treat a kind they do not know as footage.
	const pluginClip =
		kind === "unknown" ? ((await graphicsEngine())?.getPluginClip?.(clipId) ?? null) : null;
	// Lottie lives there too, in its own list.
	const lottieClip =
		kind === "unknown" && !pluginClip ? ((await graphicsEngine())?.getLottieClip?.(clipId) ?? null) : null;
	if (kind === "unknown" && !pluginClip && !lottieClip) throw new Error("clip not found");

	const trackId =
		s.project.timeline.tracks.find((t) =>
			(t.clips ?? []).some((c) => c.id === clipId),
		)?.id ?? null;

	let detail: Record<string, unknown> = {
		clipId,
		kind: pluginClip ? "plugin" : lottieClip ? "lottie" : kind,
		trackId,
	};

	if (pluginClip) {
		const { getClipKind } = await import("@actioneditor/core");
		detail = {
			...detail,
			trackId: pluginClip.trackId,
			clipKind: pluginClip.kind,
			// Not installed: the clip can be moved, trimmed and deleted, not edited.
			installed: Boolean(getClipKind(pluginClip.kind)),
			version: pluginClip.v,
			data: pluginClip.data,
			startTime: pluginClip.startTime,
			duration: pluginClip.duration,
			transform: pluginClip.transform,
			blendMode: pluginClip.blendMode ?? null,
			blendOpacity: pluginClip.blendOpacity ?? null,
			keyframes: pluginClip.keyframes ?? [],
		};
	} else if (lottieClip) {
		detail = {
			...detail,
			trackId: lottieClip.trackId,
			startTime: lottieClip.startTime,
			duration: lottieClip.duration,
			loop: lottieClip.loop,
			playbackRate: lottieClip.playbackRate,
			source: lottieClip.url ?? lottieClip.mediaId ?? "inline JSON",
			transform: lottieClip.transform,
			blendMode: lottieClip.blendMode ?? null,
			blendOpacity: lottieClip.blendOpacity ?? null,
			keyframes: lottieClip.keyframes ?? [],
		};
	} else if (kind === "text") {
		const c = s.getTextClip(clipId);
		if (c) {
			detail = {
				...detail,
				trackId: (c as { trackId?: string }).trackId ?? trackId,
				startTime: c.startTime,
				duration: c.duration,
				text: c.text,
				mergeKey: c.mergeKey ?? null,
				timing: c.timing ?? { length: "fixed", anchor: "start" },
				style: c.style,
				// Words in a style of their own, as editor_set_text's runs take them back.
				runs: runsForText(c.styledRuns, c.text).map((r) => ({ words: c.text.slice(r.start, r.end), ...r })),
				transform: c.transform, // normalized 0..1
				animation: (c as { animation?: unknown }).animation ?? null,
				keyframes: c.keyframes ?? [],
			};
		}
	} else if (kind === "svg" || kind === "shape" || kind === "sticker") {
		const c =
			s.getSVGClip(clipId) ??
			s.getShapeClip(clipId) ??
			s.getStickerClip(clipId);
		const svgData = ((
			s.project as unknown as {
				_shotstack?: { svgClipData?: Record<string, unknown> };
			}
		)._shotstack?.svgClipData ?? {})[clipId];
		if (c) {
			detail = {
				...detail,
				trackId: (c as { trackId?: string }).trackId ?? trackId,
				startTime: c.startTime,
				duration: c.duration,
				transform: c.transform,
				entryAnimation:
					(c as { entryAnimation?: unknown }).entryAnimation ?? null,
				exitAnimation: (c as { exitAnimation?: unknown }).exitAnimation ?? null,
				keyframes: (c as { keyframes?: unknown }).keyframes ?? [],
				svgClipData: svgData ?? null,
			};
		}
	} else {
		const c = s.project.timeline.tracks
			.flatMap((t) => t.clips)
			.find((cl) => cl.id === clipId);
		if (c) {
			const t = c.transform;
			detail = {
				...detail,
				startTime: c.startTime,
				duration: c.duration,
				mergeKey: (c as { mergeKey?: string }).mergeKey ?? null,
				timing: (c as { timing?: ClipTimingPolicy }).timing ?? {
					length: "fixed",
					anchor: "start",
				},
				inPoint: (c as { inPoint?: number }).inPoint ?? 0,
				outPoint: (c as { outPoint?: number }).outPoint ?? c.duration,
				mediaId: (c as { mediaId?: string }).mediaId ?? null,
				sourceUrl:
					s.project.mediaLibrary.items.find(
						(m) => m.id === (c as { mediaId?: string }).mediaId,
					)?.originalUrl ?? null,
				// A prepared clip points at a short upscaled child. Transcripts,
				// clip ideas and search all live on the long parent, so an agent
				// that only sees the child URL would re-transcribe two minutes of
				// an hour it already has words for.
				...clipLineageDetail(
					s.project.mediaLibrary.items.find(
						(m) => m.id === (c as { mediaId?: string }).mediaId,
					),
				),
				transform: {
					// media position is canvas pixels (center origin) — expose both.
					positionPx: t?.position ?? { x: 0, y: 0 },
					positionNorm: {
						x: (t?.position?.x ?? 0) / width + 0.5,
						y: (t?.position?.y ?? 0) / height + 0.5,
					},
					scale: t?.scale ?? { x: 1, y: 1 },
					rotation: t?.rotation ?? 0,
					opacity: t?.opacity ?? 1,
					anchor: t?.anchor ?? { x: 0.5, y: 0.5 },
					fitMode: t?.fitMode ?? null,
					rotate3d: t?.rotate3d ?? null,
					perspective: t?.perspective ?? null,
					transformStyle: t?.transformStyle ?? null,
				},
				blendMode: (c as { blendMode?: unknown }).blendMode ?? null,
				blendOpacity: (c as { blendOpacity?: unknown }).blendOpacity ?? null,
				emphasisAnimation:
					(c as { emphasisAnimation?: unknown }).emphasisAnimation ?? null,
				keyframes: c.keyframes ?? [],
				effects: (c as { effects?: unknown }).effects ?? [],
			};
		}
	}

	// A generated clip's recipe is the part an agent actually edits, and it is
	// invisible in the clip row — surface it here so `set` never has to guess.
	const recipes = await aiRecipesFor(clipId);
	if (recipes) detail = { ...detail, ...recipes };

	if (typeof args.field === "string" && args.field.trim()) {
		const { found, value } = getByPath(detail, args.field.trim());
		return {
			clipId,
			kind: detail.kind,
			field: args.field.trim(),
			found,
			value: found ? value : null,
		};
	}
	return detail;
}

// ── media (image / video / audio) ────────────────────────────────────────────

export async function editorAddMedia(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	if (Array.isArray(args.items)) return editorAddMediaBatch(args, report);
	const store = await getStoreForMutation();
	// One undo takes the whole add back, as for a batch: the import, its track,
	// the clip, its length, place and fades. It took four.
	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${str(args.kind) || "media"}`);
	let added: Awaited<ReturnType<typeof addOneMedia>>;
	try {
		added = await addOneMedia(store, args, report);
	} finally {
		history.endGroup();
	}
	if (added.kind === "video") {
		const { hydrateProjectMediaBlobs } = await import(
			"@/lib/media/hydrate-project-blobs"
		);
		await hydrateProjectMediaBlobs({ requireVideoBlobs: true });
	}
	markMcpOwnsStore();
	report({ phase: "done", message: `${added.kind} added`, progress: 100 });
	return added;
}

/**
 * Many clips in one call (`items[]`). A 54-slide video was 54 of these calls
 * plus 27 keyframe calls for the fades, and every image add made its own track.
 * Here the batch is laid out first (add-media-batch.ts), each kind shares one
 * track unless two items overlap, the whole batch is one undo step, and an item
 * that cannot be added is reported in `failed` while the rest go on.
 */
async function editorAddMediaBatch(
	args: Record<string, unknown>,
	report: Report,
) {
	const store = await getStoreForMutation();
	const plan = planAddMediaBatch(args);
	const total = plan.items.length;
	if (total === 0 && plan.failed.length === 0)
		throw new Error(
			`items is empty. Pass up to ${ADD_MEDIA_MAX_ITEMS} entries of { src, start?, duration?, fadeIn?, fadeOut? }.`,
		);
	const added: Array<{
		index: number;
		clipId: string;
		trackId: string;
		mediaId: string;
		kind: string;
		start: number;
		duration: number;
		box?: ReturnType<typeof mediaCanvasBox>;
		trackNote?: string;
	}> = [];
	const failed = [...plan.failed];
	// The track each auto lane of each kind landed on, so later items reuse it.
	const laneTracks = new Map<string, string>();
	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${total} clips`);
	try {
		for (let n = 0; n < total; n++) {
			const item = plan.items[n];
			report({
				phase: "add",
				message: `Adding ${n + 1} of ${total}…`,
				progress: Math.round(5 + (90 * n) / total),
			});
			try {
				const itemArgs = { ...item.args };
				const named = str(itemArgs.trackId);
				const laneKey = `${item.kind}:${item.lane}`;
				if (!named) {
					const known = laneTracks.get(laneKey);
					if (known) itemArgs.trackId = known;
					// A second video lane is a new track: the single add would put
					// it back on the track that already holds footage.
					else if (item.kind === "video" && item.lane > 0)
						itemArgs.trackId = await addTrackAndGet(store, "video", 0);
				}
				const one = await addOneMedia(store, itemArgs, noop);
				if (!named) laneTracks.set(laneKey, one.trackId);
				added.push({
					index: item.index,
					clipId: one.clipId,
					trackId: one.trackId,
					mediaId: one.mediaId,
					kind: one.kind,
					start: one.start,
					duration: one.duration,
					...(one.box ? { box: one.box } : {}),
					...(one.trackNote ? { trackNote: one.trackNote } : {}),
				});
			} catch (err) {
				failed.push({
					index: item.index,
					src: item.src,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	} finally {
		history.endGroup();
	}
	failed.sort((a, b) => a.index - b.index);
	if (added.length === 0) {
		throw new Error(
			`None of the ${failed.length} item(s) could be added. Item ${failed[0].index}: ${failed[0].error}`,
		);
	}
	if (added.some((a) => a.kind === "video")) {
		const { hydrateProjectMediaBlobs } = await import(
			"@/lib/media/hydrate-project-blobs"
		);
		await hydrateProjectMediaBlobs({ requireVideoBlobs: true });
	}
	markMcpOwnsStore();
	report({
		phase: "done",
		message: `${added.length} of ${added.length + failed.length} added`,
		progress: 100,
	});
	// The top-level clipId/trackId are the last clip's: the tool's result schema
	// requires them, and a caller chaining one more edit usually wants that one.
	const last = added[added.length - 1];
	return {
		ok: true,
		clipId: last.clipId,
		trackId: last.trackId,
		mediaId: last.mediaId,
		kind: last.kind,
		start: last.start,
		duration: last.duration,
		added,
		failed,
		end: Math.max(...added.map((a) => a.start + a.duration)),
		videoClipCount: countClipsOnTracksOfType(store, "video"),
		imageClipCount: countClipsOnTracksOfType(store, "image"),
	};
}

/** One clip: fetch, import, place, time, position, fade. No blob hydrate. */
/**
 * Where a media clip's picture is on the canvas, in pixels from the top-left
 * (mediaCanvasBox, the renderer's own sizing): x/y go in as 0..1 fractions or
 * pixels from the centre, and scale multiplies the fitted size, so the numbers
 * alone do not say. `transform` evaluates a keyframed pose instead of the base.
 * Undefined for a cropped clip, media whose size is not known, or (without
 * `transform`) a clip whose position or scale is keyframed: the keyframes
 * replace the base values frame by frame, so its box is not where it draws.
 */
function mediaBoxOf(
	store: ProjectStore,
	clipId: string,
	transform?: Transform,
): ReturnType<typeof mediaCanvasBox> {
	const s = store.getState();
	const track = s.project.timeline.tracks.find((t) =>
		(t.clips ?? []).some((c) => c.id === clipId),
	);
	const clip = track?.clips.find((c) => c.id === clipId);
	if (!track || !clip?.transform) return undefined;
	if (
		!transform &&
		(clip.keyframes ?? []).some((k) => /^(position|scale)\.[xy]$/.test(k.property))
	)
		return undefined;
	const media = s.getMediaItem(clip.mediaId);
	const meta = media?.metadata;
	if (!meta || !(meta.width > 0) || !(meta.height > 0)) return undefined;
	return mediaCanvasBox({
		transform: transform ?? clip.transform,
		source: { width: meta.width, height: meta.height },
		canvas: { width: s.project.settings.width, height: s.project.settings.height },
		trackType: track.type,
		mediaType: media?.type,
	});
}

async function addOneMedia(
	store: ProjectStore,
	args: Record<string, unknown>,
	report: Report,
) {
	const kind = str(args.kind) as "image" | "video" | "audio";
	if (!["image", "video", "audio"].includes(kind))
		throw new Error("kind must be image|video|audio");
	const src = str(args.src);
	if (!src)
		throw new Error(
			"src (URL) is required, or items[] to add several in one call",
		);

	// Reject a player page or a folder link before spending a fetch on it, and
	// pick up the Drive/Dropbox rewrite while here.
	const { classifyMediaLink, contentTypeVerdict, mediaLinkRejection } =
		await import("@/lib/mcp/classify-media-link");
	const link = classifyMediaLink(src);
	if (!link.ingestible) throw new Error(mediaLinkRejection(link));
	const fetchUrl = link.fetchUrl;

	const start = Math.max(0, num(args.start, 0));

	// A source too large to store whole is N overlapping parts, and `src` addresses
	// only the first. Fetching it for a clip cut an hour in would either exhaust the
	// tab's memory or import the opening minutes under the requested clip's name, so
	// resolve the window to the part that holds it and import that.
	let requestedTrim =
		kind === "video" ? Math.max(0, num(args.trimStart, 0)) : 0;
	// No duration: a video or audio clip runs to the end of the file (below, once
	// it is imported and its length known), as an add by mediaId does. This window
	// only picks the part of a split source.
	const askedDuration = num(args.duration, Number.NaN);
	const requestedDuration = Number.isFinite(askedDuration)
		? askedDuration
		: kind === "audio"
			? 10
			: 5;
	let partUsed: { index: number; of: number } | null = null;
	let mediaUrl = fetchUrl;
	if (kind === "video" || kind === "audio") {
		const { resolveSourceManifest } = await import("@/lib/source/manifest");
		const manifest = await resolveSourceManifest({
			provider: str(args.provider) || undefined,
			fileId: str(args.sourceFileId) || undefined,
			parts: args.parts,
			totalDurationSec: args.totalDurationSec,
		});
		if (manifest && manifest.parts.length > 1) {
			const { resolveWindowToPart } = await import(
				"@/lib/bulk-generate/source-parts"
			);
			const resolved = resolveWindowToPart(
				manifest.parts,
				requestedTrim,
				requestedTrim + requestedDuration,
			);
			if (!resolved?.part.url) {
				throw new Error(
					`This source is split into parts and the part covering ${requestedTrim}s–` +
						`${requestedTrim + requestedDuration}s has no playable URL. Re-upload the source to split it again.`,
				);
			}
			mediaUrl = resolved.part.url;
			requestedTrim = resolved.localStartSec;
			partUsed = {
				index: manifest.parts.indexOf(resolved.part) + 1,
				of: manifest.parts.length,
			};
		}
	}

	report({ phase: "fetch", message: `Fetching ${kind}…`, progress: 20 });
	const res = await fetch(mediaUrl, { credentials: "omit" });
	if (!res.ok) throw new Error(`Fetch ${mediaUrl} → ${res.status}`);
	const blob = await res.blob();
	// A size floor cannot catch this: an HTML interstitial is comfortably over
	// 1KB, and it used to import cleanly and then decode to a black frame.
	// The add decodes the file and refuses one with no sound for kind "audio"
	// (below), so sound in a video container may come in as audio.
	const verdict = contentTypeVerdict(blob.type || null, kind, {
		decodesForSound: true,
	});
	if (!verdict.ok) {
		throw new Error(
			mediaLinkRejection({
				...link,
				ingestible: false,
				reason: verdict.reason,
				guidance:
					"Use the direct URL to the file itself, or upload it: source_upload_url if you hold the bytes, account_upload_link for the user to do it.",
			}),
		);
	}
	if (kind === "video" && blob.size < 1_000) {
		throw new Error(
			`Video fetch returned an empty/tiny body (${blob.size} bytes) from ${mediaUrl}`,
		);
	}
	const fallbackMime =
		kind === "video"
			? "video/mp4"
			: kind === "audio"
				? "audio/mpeg"
				: "image/jpeg";
	const mime = blob.type || fallbackMime;
	// A caller that knows what the file is called (a site's Media Library title) says so; the library tile shows it.
	const givenName = str(args.name).replace(/[\\/]/g, " ").trim().slice(0, 120);
	const ext = extFromMime(mime);
	const file = new File(
		[blob],
		givenName ? (givenName.toLowerCase().endsWith(`.${ext}`) ? givenName : `${givenName}.${ext}`) : `media.${ext}`,
		{ type: mime },
	);

	report({ phase: "import", message: "Importing…", progress: 45 });
	const mediaId = await importAndGetMediaId(store, file);
	// A guest's file from This computer: the item is that file, so it is not
	// kept there a second time (services/guest-library-keep.ts).
	const localFileId = str(args.provider) === "Local" ? str(args.sourceFileId) : "";
	if (localFileId && !getEditorHost().storage.account) {
		const { linkLocalSourceMedia } = await import("./local-sources");
		await linkLocalSourceMedia(localFileId, mediaId);
	}
	// What the file turned out to hold, which its name and MIME type do not say:
	// an audio-only .mp4 is listed as a video, and a silent screen capture has
	// nothing to put on an audio track. Refused here, before a clip is made, so
	// the caller is told which kind to ask for.
	const imported = store.getState().getMediaItem(mediaId);
	if (kind === "audio" && !mediaItemHasSound(imported)) {
		await store.getState().deleteMedia(mediaId);
		throw new Error(`${file.name} has no sound to put on an audio track.`);
	}
	if (kind === "video" && imported?.type === "audio") {
		await store.getState().deleteMedia(mediaId);
		throw new Error(
			`${file.name} has sound but no picture: add it with kind:"audio".`,
		);
	}
	// The URL the bytes actually came from — the part's, for a split source — since
	// this is what hydrate re-fetches on a later load.
	setMediaOriginalUrl(store, mediaId, mediaUrl);

	// The same length rule as an add by mediaId: the file's own length from the
	// trim when none was asked for, and never past its end (a clip longer than
	// its file plays black or silent for the rest).
	const whole =
		kind === "image" ? 0 : Math.max(0, num(imported?.metadata?.duration, 0));
	if (whole > 0) requestedTrim = Math.min(requestedTrim, Math.max(0, whole - 0.05));
	let duration = Number.isFinite(askedDuration)
		? Math.max(0.05, askedDuration)
		: whole > 0
			? whole - requestedTrim
			: requestedDuration;
	if (whole > 0) duration = Math.min(duration, Math.max(0.05, whole - requestedTrim));

	const placed = await placeMediaClip(store, args, {
		kind,
		mediaId,
		start,
		duration,
		trimStart: requestedTrim,
	});
	return {
		...placed,
		// Say so when the footage came from one part of a split source: the clip's
		// trim is local to that part, so a caller planning further trims needs to
		// know it is not addressing the whole source.
		...(partUsed
			? { sourcePart: `${partUsed.index} of ${partUsed.of}`, trimStart: requestedTrim }
			: {}),
	};
}

/**
 * A clip of a media item that is in the library, on a row of its kind: the
 * second half of editor_add_media, after the import. It reads the library and
 * the timeline and writes the timeline; it makes no request and reads no file.
 * `args` gives the row (`trackId`), the place (`x`, `y`, `scale`, `opacity`,
 * `fit`) and the fades.
 */
async function placeMediaClip(
	store: ProjectStore,
	args: Record<string, unknown>,
	media: {
		kind: "image" | "video" | "audio";
		mediaId: string;
		start: number;
		duration: number;
		trimStart: number;
	},
) {
	const { kind, mediaId, start } = media;
	const requestedDuration = media.duration;
	const requestedTrim = media.trimStart;
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;
	const trackType: TrackType =
		kind === "audio" ? "audio" : kind === "video" ? "video" : "image";
	const named = str(args.trackId)
		? await rowForNamedTrack(store, str(args.trackId), kind, start, requestedDuration)
		: undefined;
	const trackId =
		named?.trackId ??
		(kind === "video"
			? await resolveVideoTrackId(store)
			: await addTrackAndGet(store, trackType, 0));
	const clipId = await addClipAndGet(store, trackId, mediaId, start);

	// Local to the imported file, which for a split source is a part rather than the
	// whole, so the offset is the resolved one and not the caller's global figure.
	const trimStart = requestedTrim;
	// The caller has settled the length (addOneMedia, or the mediaId add).
	const duration = requestedDuration;
	setClipTiming(store, clipId, start, duration, trimStart);

	if (kind !== "audio") {
		const x = clamp01(args.x, 0.5);
		const y = clamp01(args.y, 0.5);
		store.getState().updateClipTransform(clipId, {
			position: { x: (x - 0.5) * width, y: (y - 0.5) * height },
			scale: { x: clamp01(args.scale, 1), y: clamp01(args.scale, 1) },
			opacity: clamp01(args.opacity, 1),
			fitMode: str(args.fit, "cover") as Transform["fitMode"],
		});
	}

	// Fades: the picture of an image or video (opacity keyframes, the same ones
	// the Inspector's Entry/Exit Fade writes) and the sound of audio or video.
	let fades: { fadeIn: number; fadeOut: number } | null = null;
	if (args.fadeIn !== undefined || args.fadeOut !== undefined) {
		const fadeIn =
			args.fadeIn === undefined
				? undefined
				: Math.max(0, requireNum(args.fadeIn, "fadeIn", "editor_add_media"));
		const fadeOut =
			args.fadeOut === undefined
				? undefined
				: Math.max(0, requireNum(args.fadeOut, "fadeOut", "editor_add_media"));
		const set = await store.getState().setClipFades(clipId, { fadeIn, fadeOut });
		if (set.error) throw new Error(set.error);
		// What was applied, which is the asked length held to the clip.
		const limit = kind === "audio" ? duration : duration / 2;
		fades = {
			fadeIn: Math.min(limit, fadeIn ?? 0),
			fadeOut: Math.min(limit, fadeOut ?? 0),
		};
	}

	bumpTimelineDuration(store, start + duration);

	// Hard verify the clip is still on a track — host loadProject / generate
	// restore have wiped MCP adds after a successful return in the past.
	const stillThere = store
		.getState()
		.project.timeline.tracks.some(
			(t) =>
				(kind !== "video" || t.type === "video") &&
				(t.clips ?? []).some((c) => c.id === clipId && c.mediaId === mediaId),
		);
	if (!stillThere) {
		throw new Error(
			`editor_add_media: ${kind} clip ${clipId} disappeared from the timeline after add ` +
				`(editor host or generate run likely replaced the project). Retry after the tab is idle.`,
		);
	}
	const videoClipCount = countClipsOnTracksOfType(store, "video");
	if (kind === "video" && videoClipCount < 1) {
		throw new Error(
			"editor_add_media: video imported but no clips remain on any video track — aborting.",
		);
	}
	// Reported for images too, because that is the count that goes up for them and
	// the one the verify step should be checking after an image add.
	const imageClipCount = countClipsOnTracksOfType(store, "image");
	// The resolved placement, so a caller sees the size `scale` gave without
	// rendering a frame: it multiplies the fitted size, not the canvas width.
	const box = kind === "audio" ? undefined : mediaBoxOf(store, clipId);

	return {
		ok: true,
		clipId,
		trackId,
		mediaId,
		kind,
		start,
		duration,
		videoClipCount,
		imageClipCount,
		onVideoTrack: kind === "video",
		...(named?.trackNote ? { trackNote: named.trackNote } : {}),
		...(box ? { canvas: { width, height }, box } : {}),
		...(fades ? { fades } : {}),
	};
}

/**
 * A file that is already in the open project's library, put on the timeline:
 * what a desktop plugin's `editor.call("editor_add_media", { kind, mediaId })`
 * runs (services/plugins/handlers.ts). It is editor_add_media without its
 * first half: nothing is fetched or imported, and `src`, `items`, `provider`,
 * `sourceFileId` and `parts` are never read (services/plugins/editor-tools.ts
 * refuses them before this is reached). The clip is placed by the same code as
 * the tool's (placeMediaClip), so the row rules, the place and the fades are
 * the tool's.
 *
 * Everything that can refuse the call is checked before the first change, so
 * a refused call leaves the project and the undo history as they were. The
 * add is one undo step; inside a group the caller opened, it joins that one.
 *
 * `duration` left out is the rest of the file from `trimStart` (5 s for a
 * picture), and a video's or a sound's range is held to the file.
 */
export async function editorPlaceLibraryMedia(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const project = store.getState().project;
	const mediaId = str(args.mediaId);
	// The files media.list gives: not a slot waiting for a file or a generation.
	const item = project.mediaLibrary.items.find(
		(m) => m.id === mediaId && !m.isPlaceholder && !m.isPending,
	);
	if (!mediaId || !item)
		throw new Error("There is no file with that id in the open project.");
	if (item.type !== "image" && item.type !== "video" && item.type !== "audio") {
		throw new Error(
			`${item.name} is a ${item.type === "model" ? "3D model" : item.type}: editor_add_media places a video, a sound or a picture.`,
		);
	}
	const kind = (str(args.kind) || item.type) as "image" | "video" | "audio";
	if (!["image", "video", "audio"].includes(kind))
		throw new Error("kind must be image|video|audio");
	// The words editor_add_media has for a file that is not what was asked for.
	if (kind === "audio" && !mediaItemHasSound(item))
		throw new Error(`${item.name} has no sound to put on an audio track.`);
	if (kind === "video" && item.type === "audio") {
		throw new Error(
			`${item.name} has sound but no picture: add it with kind:"audio".`,
		);
	}
	// A video's sound may go on an audio row; nothing else changes kind.
	if (kind !== item.type && !(kind === "audio" && item.type === "video")) {
		throw new Error(
			`${item.name} is ${item.type === "image" ? "an image" : `a ${item.type}`}: add it with kind:"${item.type}".`,
		);
	}
	const trackId = str(args.trackId);
	if (trackId && !project.timeline.tracks.some((t) => t.id === trackId))
		throw new Error("There is no track with that id in the open project.");
	const fade = (key: "fadeIn" | "fadeOut") => {
		if (args[key] !== undefined) requireNum(args[key], key, "editor_add_media");
	};
	fade("fadeIn");
	fade("fadeOut");

	const start = Math.max(0, num(args.start, 0));
	const whole = kind === "image" ? 0 : Math.max(0, num(item.metadata?.duration, 0));
	let trimStart = kind === "image" ? 0 : Math.max(0, num(args.trimStart, 0));
	if (whole > 0) trimStart = Math.min(trimStart, Math.max(0, whole - 0.05));
	const fallback = whole > 0 ? whole - trimStart : kind === "audio" ? 10 : 5;
	let duration = Math.max(0.05, num(args.duration, fallback));
	if (whole > 0) duration = Math.min(duration, Math.max(0.05, whole - trimStart));

	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${item.name}`);
	let placed: Awaited<ReturnType<typeof placeMediaClip>>;
	try {
		placed = await placeMediaClip(store, args, {
			kind,
			mediaId: item.id,
			start,
			duration,
			trimStart,
		});
	} finally {
		history.endGroup();
	}
	markMcpOwnsStore();
	return { ...placed, name: item.name, trimStart };
}

// ── text ─────────────────────────────────────────────────────────────────────

export async function editorAddText(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const text = str(args.text);
	if (!text.trim()) throw new Error("text is required");
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;

	const start = Math.max(0, num(args.start, 0));
	const duration = num(args.duration, 5);
	const trackId = str(args.trackId) || (await addTrackAndGet(store, "text", 0));

	const style: Partial<TextStyle> = {
		fontSize: Math.round(
			num(args.fontSize, Math.round(Math.min(width, height) * 0.07)),
		),
		fontFamily: str(args.fontFamily, "Inter"),
		color: str(args.color, "#ffffff"),
		fontWeight: num(args.fontWeight, 700) as TextStyle["fontWeight"],
		textAlign: str(args.textAlign, "center") as TextStyle["textAlign"],
		...(typeof args.backgroundColor === "string"
			? { backgroundColor: args.backgroundColor }
			: {}),
		...(typeof args.maxWidth === "number" ? { maxWidth: args.maxWidth } : {}),
	};
	// Checked before the clip exists, so a wrong run leaves nothing behind.
	const runs = args.runs == null ? null : textRuns(text, args.runs, "editor_add_text");
	// A built-in preset or one a plugin registered here; anything else is refused.
	const animation =
		typeof args.animation === "string" && args.animation
			? requireTextAnimation(args.animation, "animation", "editor_add_text")
			: null;
	const clip = store
		.getState()
		.createTextClip(trackId, start, text, duration, style);
	if (!clip) throw new Error("Failed to create text clip");
	if (runs?.length) store.getState().updateTextRuns(clip.id, { text, runs });

	store.getState().updateTextTransform(clip.id, {
		position: { x: clamp01(args.x, 0.5), y: clamp01(args.y, 0.5) },
		scale: { x: clamp01(args.scale, 0.8), y: clamp01(args.scale, 0.8) },
		opacity: clamp01(args.opacity, 1),
	});

	if (animation) {
		store
			.getState()
			.applyTextAnimationPreset(
				clip.id,
				animation,
				num(args.animationInDuration, 0.6),
				args.animationOut ? num(args.animationOutDuration, 0.6) : undefined,
			);
	}

	bumpTimelineDuration(store, start + duration);
	return { ok: true, clipId: clip.id, trackId, start, duration };
}

// ── svg graphics ──────────────────────────────────────────────────────────────

function parseViewBox(svg: string): {
	w: number;
	h: number;
	minX: number;
	minY: number;
} {
	const m = svg.match(/viewBox=["']([^"']+)["']/i);
	if (m) {
		const parts = m[1]
			.trim()
			.split(/[\s,]+/)
			.map(Number);
		if (
			parts.length >= 4 &&
			parts.every(Number.isFinite) &&
			parts[2] > 0 &&
			parts[3] > 0
		) {
			return { minX: parts[0], minY: parts[1], w: parts[2], h: parts[3] };
		}
	}
	const wm = svg.match(/width=["']?(\d+(?:\.\d+)?)/i);
	const hm = svg.match(/height=["']?(\d+(?:\.\d+)?)/i);
	if (wm && hm)
		return {
			w: Number(wm[1]) || 100,
			h: Number(hm[1]) || 100,
			minX: 0,
			minY: 0,
		};
	return { w: 100, h: 100, minX: 0, minY: 0 };
}

/**
 * ViewBox dimensions of an existing SVG clip: the live clip's, which is what its
 * transform scales, else parsed from the stored markup. Used to convert a
 * canvas-width scale FRACTION into a transform multiplier so editor_set_props
 * matches editor_add_svg's `scale` semantics. Not the side-band's
 * `originalClip`: an imported SVG keeps its size on screen there, and reading
 * that as the viewBox set the wrong size.
 */
function getSvgViewBox(
	store: ProjectStore,
	clipId: string,
): { w: number; h: number } {
	const live = store.getState().getSVGClip(clipId) as
		| { viewBox?: { width?: number; height?: number } }
		| undefined;
	const lw = Number(live?.viewBox?.width) || 0;
	const lh = Number(live?.viewBox?.height) || 0;
	if (lw > 0 && lh > 0) return { w: lw, h: lh };
	const project = store.getState().project as unknown as Record<
		string,
		unknown
	>;
	const shot = (project._shotstack ?? {}) as Record<string, unknown>;
	const entry = (
		(shot.svgClipData ?? {}) as Record<string, Record<string, unknown>>
	)[clipId];
	if (entry) {
		const src =
			(entry.originalAsset as { src?: string } | undefined)?.src ||
			(typeof entry.svgSrc === "string" ? (entry.svgSrc as string) : "");
		if (src) {
			const vb = parseViewBox(src);
			if (vb.w > 0 && vb.h > 0) return { w: vb.w, h: vb.h };
		}
	}
	return { w: 100, h: 100 };
}

function persistSvgClipData(
	store: ProjectStore,
	clipId: string,
	svg: string,
	trackId: string,
	startTime: number,
	duration: number,
	geo: {
		posX: number;
		posY: number;
		clipW: number;
		clipH: number;
		canvasW: number;
		canvasH: number;
	},
): void {
	const project = store.getState().project as unknown as Record<
		string,
		unknown
	>;
	const shot = (project._shotstack ?? {}) as Record<string, unknown>;
	const svgClipData = (shot.svgClipData ?? {}) as Record<string, unknown>;
	svgClipData[clipId] = {
		svgSrc: svg,
		startTime,
		duration,
		trackId,
		position: { x: geo.posX, y: geo.posY },
		positionAnchor: "center",
		scale: 1,
		opacity: 1,
		clipWidth: geo.clipW,
		clipHeight: geo.clipH,
		canvasWidth: geo.canvasW,
		canvasHeight: geo.canvasH,
		originalAsset: { type: "svg", src: svg },
		// Empty: the exporter spreads it under the clip it writes, and the viewBox
		// size kept here was written as the size on screen, so the SVG reopened at
		// its viewBox size. clipWidth/clipHeight above are the size.
		originalClip: {},
	};
	shot.svgClipData = svgClipData;
	store.setState({ project: { ...project, _shotstack: shot } as never });
}

/**
 * Re-sync a graphics clip's ShotStack side-band (`_shotstack.svgClipData` etc.)
 * from its live transform. `updateShapeTransform` only mutates the runtime clip,
 * but the side-band is the ONLY source `openReelToShotstack` / the headless
 * regenerate path read — so without this, position/scale/opacity/rotation edits
 * to SVG clips would be preview-only and lost on save/regenerate. SVG size is
 * carried via clipWidth/clipHeight (scale × viewBox); shape/sticker keep their
 * size and only sync the always-safe position + opacity.
 */
export function syncGraphicsSideband(
	store: ProjectStore,
	clipId: string,
	kind: ClipKind,
): void {
	const s = store.getState();
	const clip =
		kind === "svg"
			? s.getSVGClip(clipId)
			: kind === "shape"
				? s.getShapeClip(clipId)
				: kind === "sticker"
					? s.getStickerClip(clipId)
					: null;
	if (!clip) return;
	const t = (clip as unknown as { transform?: Transform }).transform;
	if (!t) return;
	const pos = t.position as { x?: number; y?: number } | undefined;
	const opacity = typeof t.opacity === "number" ? t.opacity : 1;
	const rotation = typeof t.rotation === "number" ? t.rotation : 0;

	const mapKey =
		kind === "svg"
			? "svgClipData"
			: kind === "shape"
				? "shapeClipData"
				: "stickerClipData";
	const project = store.getState().project as unknown as Record<
		string,
		unknown
	>;
	const shot = (project._shotstack ?? {}) as Record<string, unknown>;
	const map = (shot[mapKey] ?? {}) as Record<string, Record<string, unknown>>;
	const entry = map[clipId];
	if (!entry) return; // not template-backed (nothing to persist into)

	if (kind === "svg") {
		// As both saves write it (lib/editor/sideband/svg-clip.ts): the size from the live
		// viewBox, and the place against the entry's own anchor. The size used to
		// come from `originalClip`, which holds an imported SVG's size on screen
		// rather than its viewBox, and every SVG was re-anchored to the centre.
		map[clipId] = syncSvgGeometry(
			entry,
			clip as unknown as LiveSvgLike,
			store.getState().project.settings,
		);
		shot[mapKey] = map;
		store.setState({ project: { ...project, _shotstack: shot } as never });
		return;
	}

	entry.position = { x: (pos?.x ?? 0.5) - 0.5, y: (pos?.y ?? 0.5) - 0.5 };
	entry.positionAnchor = "center";
	entry.opacity = opacity;
	entry.rotation = rotation;
	if (kind === "shape") {
		// The size too: the entry was written at creation, before the caller's
		// sizeX/sizeY reached the transform, and saved as that 162×162 square.
		map[clipId] = syncShapeGeometry(
			entry,
			clip as unknown as LiveShapeLike,
			store.getState().project.settings,
		);
		shot[mapKey] = map;
		store.setState({ project: { ...project, _shotstack: shot } as never });
		return;
	}
	map[clipId] = entry;
	shot[mapKey] = map;
	store.setState({ project: { ...project, _shotstack: shot } as never });
}

/**
 * Place a Lottie (Bodymovin) animation as a graphics clip.
 *
 * Playback is a seek per frame rather than a running player, so the preview and
 * the encoded file land on the same frame — the same contract as the 3D scenes.
 * ops: add (default), update, remove, list.
 */
/**
 * editor_plugin_clip: clips of a registered clip kind,
 * such as a countdown. `kinds` lists what is installed and each kind's
 * settings; `add` places one; `update` changes its settings, timing or
 * placement. Moving, trimming and deleting also work through the usual clip
 * tools. A setting the kind does not accept is reported, never stored.
 */
export async function editorPluginClip(args: Record<string, unknown>) {
	const op = str(args.op) || "kinds";
	const { listClipKinds, getClipKind, normalizeClipData, graphicsEngine } = await import("@actioneditor/core");
	const { registerBuiltinClipKinds } = await import("../plugins/builtin");
	registerBuiltinClipKinds();

	if (op === "kinds") {
		return {
			ok: true,
			op,
			kinds: listClipKinds()
				.filter((k) => k.listed !== false)
				.map((k) => ({
					kind: k.kind,
					label: k.label,
					fields: k.fields,
					defaults: k.defaults(),
					...(k.defaultScale ? { defaultScale: k.defaultScale } : {}),
				})),
		};
	}

	// Split the incoming settings into what the kind keeps, what it changed and what it does not know.
	const checkData = (kindId: string, base: Record<string, unknown>) => {
		const raw = args.data;
		if (raw === undefined) return { data: undefined, corrected: [], ignored: [] };
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("data must be an object of settings, as op kinds lists them.");
		const kind = getClipKind(kindId);
		if (!kind) throw new Error(`The clip kind "${kindId}" is not installed here, so its settings cannot change. Timing and placement still can.`);
		const keys = new Set(kind.fields.map((f) => f.key));
		const given = raw as Record<string, unknown>;
		const ignored = Object.keys(given).filter((k) => !keys.has(k));
		const known = Object.fromEntries(Object.entries(given).filter(([k]) => keys.has(k)));
		const normal = normalizeClipData(kind, { ...base, ...known }) as Record<string, unknown>;
		const corrected = Object.keys(known)
			.filter((k) => JSON.stringify(normal[k]) !== JSON.stringify(known[k]))
			.map((k) => ({ key: k, given: known[k], used: normal[k] }));
		return { data: known, corrected, ignored };
	};

	const placement = (base: Transform): Transform => {
		const scale = args.scale;
		return {
			...base,
			position: { x: clamp01(args.x, base.position.x), y: clamp01(args.y, base.position.y) },
			scale:
				typeof scale === "number"
					? { x: clamp01(scale, base.scale.x), y: clamp01(scale, base.scale.y) }
					: scale && typeof scale === "object"
						? {
								x: clamp01((scale as { x?: unknown }).x, base.scale.x),
								y: clamp01((scale as { y?: unknown }).y, base.scale.y),
							}
						: base.scale,
			opacity: clamp01(args.opacity, base.opacity),
		};
	};

	const describe = (clip: { id: string; kind: string; trackId: string; startTime: number; duration: number; data: unknown; transform: Transform }) => ({
		clipId: clip.id,
		kind: clip.kind,
		trackId: clip.trackId,
		start: clip.startTime,
		duration: clip.duration,
		data: clip.data,
		transform: clip.transform,
	});

	const store = await getStoreForMutation();

	if (op === "add") {
		const kindId = requireStr(args.kind, "kind", "add");
		const kind = getClipKind(kindId);
		if (!kind || kind.listed === false) {
			const have = listClipKinds()
				.filter((k) => k.listed !== false)
				.map((k) => k.kind);
			throw new Error(`No clip kind "${kindId}". Installed: ${have.join(", ") || "none"}.`);
		}
		const checked = checkData(kindId, kind.defaults() as Record<string, unknown>);
		const start = Math.max(0, num(args.start, 0));
		const natural = kind.naturalDuration?.(normalizeClipData(kind, checked.data ?? {}));
		const duration = Math.max(0.1, num(args.duration, natural ?? 5));
		const { ensureTrack } = await import("../editor/motion/editor-clips");
		const trackId = str(args.trackId) || (await ensureTrack("graphics", start, duration));
		const clip = await store.getState().createPluginClip({
			kind: kindId,
			data: checked.data,
			startTime: start,
			duration,
			trackId,
		});
		if (!clip) throw new Error(`Could not add the ${kind.label} clip.`);
		const placed = placement(clip.transform);
		const final =
			JSON.stringify(placed) === JSON.stringify(clip.transform)
				? clip
				: (store.getState().updatePluginClip(clip.id, { transform: placed }) ?? clip);
		return {
			ok: true,
			op,
			...describe(final),
			...(checked.corrected.length ? { corrected: checked.corrected } : {}),
			...(checked.ignored.length ? { ignored: checked.ignored } : {}),
		};
	}

	if (op === "update") {
		const clipId = requireStr(args.clipId, "clipId", "update");
		const existing = graphicsEngine.getPluginClip(clipId);
		if (!existing) throw new Error(`No clip-kind clip "${clipId}". editor_state lists them.`);
		const checked = checkData(existing.kind, existing.data as Record<string, unknown>);
		const updated = store.getState().updatePluginClip(clipId, {
			startTime: Math.max(0, num(args.start, existing.startTime)),
			duration: Math.max(0.1, num(args.duration, existing.duration)),
			transform: placement(existing.transform),
			...(checked.data ? { data: checked.data } : {}),
		});
		if (!updated) throw new Error(`Could not change clip "${clipId}".`);
		return {
			ok: true,
			op,
			...describe(updated),
			...(checked.corrected.length ? { corrected: checked.corrected } : {}),
			...(checked.ignored.length ? { ignored: checked.ignored } : {}),
		};
	}

	throw new Error(`Unknown op "${op}" for editor_plugin_clip: use kinds, add or update.`);
}

export async function editorAddLottie(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const { graphicsEngine } = await import("@actioneditor/core");
	const op = str(args.op) || "add";

	if (op === "list") {
		return {
			ok: true,
			op,
			lottie: graphicsEngine.getAllLottieClips().map((clip) => ({
				clipId: clip.id,
				trackId: clip.trackId,
				start: clip.startTime,
				duration: clip.duration,
				loop: clip.loop,
				playbackRate: clip.playbackRate,
				source: clip.url ?? clip.mediaId ?? "inline JSON",
				transform: clip.transform,
			})),
		};
	}

	if (op === "remove") {
		const clipId = requireStr(args.clipId, "clipId", "remove");
		if (!s().deleteLottieClip(clipId))
			throw new Error(`No Lottie clip "${clipId}".`);
		return { ok: true, op, clipId };
	}

	const placement = (base: Transform): Transform => ({
		...base,
		position: {
			x: clamp01(args.x, base.position.x),
			y: clamp01(args.y, base.position.y),
		},
		scale: {
			x: clamp01(args.scale, base.scale.x),
			y: clamp01(args.scale, base.scale.y),
		},
		opacity: clamp01(args.opacity, base.opacity),
	});

	if (op === "update") {
		const clipId = requireStr(args.clipId, "clipId", "update");
		const existing = graphicsEngine.getLottieClip(clipId);
		if (!existing) throw new Error(`No Lottie clip "${clipId}".`);

		const updated = s().updateLottieClip(clipId, {
			startTime: Math.max(0, num(args.start, existing.startTime)),
			duration: Math.max(0.1, num(args.duration, existing.duration)),
			transform: placement(existing.transform),
			loop: typeof args.loop === "boolean" ? args.loop : existing.loop,
			playbackRate: Math.max(
				0.1,
				num(args.playbackRate, existing.playbackRate),
			),
		});
		if (!updated) throw new Error("update failed");
		return { ok: true, op, clipId, transform: updated.transform };
	}

	if (op !== "add") throw new Error(`Unknown op "${op}" for editor_add_lottie`);

	const url = str(args.url);
	const mediaId = str(args.mediaId);
	let animationJson: unknown;
	if (typeof args.json === "string" && args.json.trim()) {
		try {
			animationJson = JSON.parse(args.json);
		} catch {
			throw new Error("json is not valid JSON — pass the Bodymovin document.");
		}
	} else if (args.json && typeof args.json === "object") {
		animationJson = args.json;
	}

	if (!url && !mediaId && !animationJson) {
		throw new Error(
			"Pass url, mediaId, or json — a Lottie clip has nothing to draw otherwise.",
		);
	}

	const clip = await s().createLottieClip({
		animationJson,
		url: url || undefined,
		mediaId: mediaId || undefined,
		startTime: Math.max(0, num(args.start, 0)),
		duration: typeof args.duration === "number" ? args.duration : undefined,
		trackId: str(args.trackId) || undefined,
		transform: placement(DEFAULT_GRAPHIC_TRANSFORM),
		loop: args.loop !== false,
		playbackRate: Math.max(0.1, num(args.playbackRate, 1)),
	});
	if (!clip) throw new Error("Failed to create the Lottie clip");

	bumpTimelineDuration(store, clip.startTime + clip.duration);
	return {
		ok: true,
		op,
		clipId: clip.id,
		trackId: clip.trackId,
		start: clip.startTime,
		duration: clip.duration,
		loop: clip.loop,
		nextStep:
			"Call editor_render_preview at a time in the MIDDLE of the clip — frame zero of most Lottie files is empty or a held pose, so a still from the start looks like nothing rendered.",
	};
}

export async function editorAddSvg(args: Record<string, unknown>) {
	const store = await getStore();
	const svg = str(args.svg);
	if (!svg.includes("<svg"))
		throw new Error("svg must be SVG markup containing an <svg> element");
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;

	// Entry animation. A whiteboard hand implies a "draw" (stroke-reveal) entry.
	// Checked before the clip exists, so a wrong name leaves nothing behind. A
	// preset a pack or plugin registered brings its own duration and easing.
	const handStyle = str(args.whiteboardHand);
	const wantHand = handStyle.length > 0 && handStyle !== "none";
	const animation = requireSvgAnimation(
		str(args.animation) || (wantHand ? "draw" : "fade"),
		"animation",
		"editor_add_svg",
	);
	const animType = animation.type;
	const animPreset = svgAnimationPresetRegistry.isBuiltin(animation.id)
		? null
		: animation;

	const start = Math.max(0, num(args.start, 0));
	const duration = num(args.duration, 5);
	const trackId =
		str(args.trackId) || (await addTrackAndGet(store, "graphics", 0));

	const svgClip = store.getState().importSVG(svg, trackId, start, duration);
	if (!svgClip) throw new Error("Failed to import SVG");

	const vb = parseViewBox(svg);
	const aspect = vb.h > 0 ? vb.w / vb.h : 1;
	const scaleFrac = clamp01(args.scale, 0.5); // fraction of canvas width
	const targetW = scaleFrac * width;
	const targetH = targetW / aspect;
	const scaleX = targetW / vb.w;
	const scaleY = targetH / vb.h;
	const x = clamp01(args.x, 0.5);
	const y = clamp01(args.y, 0.5);

	const animDuration = num(
		args.animationDuration,
		animPreset ? animPreset.defaultDuration : animType === "draw" ? 4 : 0.5,
	);

	store.getState().updateSVGClip(svgClip.id, {
		transform: {
			...svgClip.transform,
			position: { x, y },
			scale: { x: scaleX, y: scaleY },
		},
		entryAnimation: {
			type: animType,
			duration: animDuration,
			easing: animPreset ? animPreset.defaultEasing : animType === "draw" ? "linear" : "ease-out",
		},
		...(wantHand ? { hand: { enabled: true, style: handStyle } } : {}),
	} as never);
	persistSvgClipData(store, svgClip.id, svg, trackId, start, duration, {
		posX: x - 0.5,
		posY: y - 0.5,
		clipW: targetW,
		clipH: targetH,
		canvasW: width,
		canvasH: height,
	});

	bumpTimelineDuration(store, start + duration);

	// Whiteboard hand is a property of the SVG clip (live compositor overlay),
	// not a disconnected image-track clip.
	const handAdded = wantHand ? handStyle : null;

	return {
		ok: true,
		clipId: svgClip.id,
		trackId,
		start,
		duration,
		animation: animation.id,
		whiteboardHand: handAdded,
	};
}

// ── image generation ──────────────────────────────────────────────────────────

/**
 * The init image for an img2img run.
 *
 * A caller either names something already in the project (`mediaId`) or passes a
 * URL. Preferring the library lookup matters because a generated image's own
 * `mediaId` is what the previous call returned, so "generate, then edit what you
 * just generated" needs no upload round trip.
 */
async function resolveInitImage(
	store: ProjectStore,
	ref: string,
): Promise<{ blob: Blob; source: "library" | "url" }> {
	const item = store
		.getState()
		.project.mediaLibrary.items.find((m) => m.id === ref);
	if (item) {
		const { loadMediaBlob } = await import("./media-storage");
		const blob = item.blob ?? (await loadMediaBlob(item.id));
		if (!blob) {
			throw new Error(
				`initImage '${ref}' is in the media library but its data is not available in this tab.`,
			);
		}
		return { blob, source: "library" };
	}
	if (ref.startsWith("local://")) {
		// A still kept in this browser (a guest's avatar or storyline still, local-storylines.ts).
		const { blobOfMediaUrl } = await import("./local-storylines");
		return { blob: await blobOfMediaUrl(ref), source: "url" };
	}
	if (!/^https?:|^blob:|^data:/.test(ref)) {
		throw new Error(
			`initImage '${ref}' is neither a mediaId in this project nor a URL. Use editor_set_project op:'listMedia' to see ids.`,
		);
	}
	const res = await fetch(ref, { credentials: "omit" });
	if (!res.ok) throw new Error(`Fetch initImage ${ref} → ${res.status}`);
	const blob = await res.blob();
	if (!blob.type.startsWith("image/") && blob.size < 100) {
		throw new Error(
			`initImage ${ref} did not return an image (${blob.size} bytes)`,
		);
	}
	return { blob, source: "url" };
}

/**
 * Said when editor_generate_image reaches a tab. Pictures are drawn by
 * Qwen-Image on a cloud box; the in-tab engine (SD-Turbo) was removed
 * 2026-11-21, so a tab has nothing to draw with. The relay sends the tool to a
 * box (lib/mcp/image-provider-rule.ts); this answers a job claimed before that.
 */
export const IMAGE_GENERATION_NOT_IN_TAB =
	'Pictures are no longer drawn in the browser tab. Call editor_generate_image again without provider (or with provider: "comfy"): it runs on a cloud box.';

/** editor_generate_image in the connected tab: refused, see IMAGE_GENERATION_NOT_IN_TAB. */
export async function editorGenerateImage(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	throw new Error(IMAGE_GENERATION_NOT_IN_TAB);
}

/**
 * Put a generated video on the timeline and describe where it went. Shared by
 * editor_animate_image and editor_generate_portrait: both produce a clip whose
 * duration is decided by the generator, not by the caller.
 */
/** The clip's last frame as a PNG in the person's storage, or null when the browser cannot read it. */
async function uploadLastFrame(context: MediaEditorContext, video: Blob): Promise<string | null> {
	if (typeof document === "undefined") return null;
	const src = URL.createObjectURL(video);
	try {
		const el = document.createElement("video");
		el.muted = true;
		el.preload = "auto";
		el.src = src;
		await new Promise<void>((resolve, reject) => {
			el.onloadedmetadata = () => resolve();
			el.onerror = () => reject(new Error("unreadable clip"));
		});
		await new Promise<void>((resolve, reject) => {
			el.onseeked = () => resolve();
			el.onerror = () => reject(new Error("unreadable clip"));
			el.currentTime = Math.max(0, (Number.isFinite(el.duration) ? el.duration : 0) - 0.05);
		});
		const canvas = document.createElement("canvas");
		canvas.width = el.videoWidth;
		canvas.height = el.videoHeight;
		if (!canvas.width || !canvas.height) return null;
		canvas.getContext("2d")?.drawImage(el, 0, 0);
		const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		if (!png) return null;
		const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
		const url = await uploadMediaBlob({ blob: png, filename: `last-frame-${Date.now()}.png`, contentType: "image/png", templateId: "editor-animate-scene", context });
		// A guest's is a blob: in this tab, which their Storyline keeps (local-storylines.ts).
		return /^(https?:\/\/|blob:)/i.test(url) ? url : null;
	} finally {
		URL.revokeObjectURL(src);
	}
}

async function addGeneratedVideo(
	context: MediaEditorContext,
	store: ProjectStore,
	args: Record<string, unknown>,
	opts: {
		blob: Blob;
		kind: string;
		durationSec: number;
		report: Report;
	},
): Promise<Record<string, unknown>> {
	const { blob, kind, durationSec, report } = opts;
	report({ phase: "upload", message: "Uploading the clip…", progress: 72 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const contentType = blob.type || "video/webm";
	const filename = `${kind}-${Date.now()}.${extFromMime(contentType)}`;
	const url = await uploadMediaBlob({
		blob,
		filename,
		contentType,
		templateId: `editor-${kind}`,
		context,
	});

	const file = new File([blob], filename, { type: contentType });
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, url);

	if (args.add === false) {
		markMcpOwnsStore();
		report({ phase: "done", message: "Clip generated", progress: 100 });
		return { mediaId, url, added: false, durationSec };
	}

	report({
		phase: "adding",
		message: "Adding the clip to the timeline…",
		progress: 90,
	});
	const start = Math.max(0, num(args.start, 0));
	// The track, the clip, its length and place are one undo step.
	const history = store.getState().actionHistory;
	history.beginGroup("Add generated clip");
	let trackId: string;
	let clipId: string;
	try {
		trackId = str(args.trackId) || (await addTrackAndGet(store, "video", 0));
		clipId = await addClipAndGet(store, trackId, mediaId, start);
		setClipTiming(store, clipId, start, durationSec, 0);
		const width = store.getState().project.settings.width;
		const height = store.getState().project.settings.height;
		const x = clamp01(args.x, 0.5);
		const y = clamp01(args.y, 0.5);
		store.getState().updateClipTransform(clipId, {
			position: { x: (x - 0.5) * width, y: (y - 0.5) * height },
			scale: { x: clamp01(args.scale, 1), y: clamp01(args.scale, 1) },
			opacity: clamp01(args.opacity, 1),
			fitMode: str(args.fit, "cover") as Transform["fitMode"],
		});
	} finally {
		history.endGroup();
	}
	bumpTimelineDuration(store, start + durationSec);
	markMcpOwnsStore();
	report({ phase: "done", message: "Clip added", progress: 100 });
	return {
		mediaId,
		url,
		added: true,
		clipId,
		trackId,
		start,
		duration: durationSec,
		durationSec,
	};
}

/** WebGPU or nothing: these three models have no cloud counterpart. */
async function requireWebGpu(what: string): Promise<void> {
	const { isWebGpuAvailable } = await import("./browser-ai/gpu-arbitration");
	if (!(await isWebGpuAvailable())) {
		throw new Error(
			`${what} runs on the connected tab's GPU and needs WebGPU (Chrome/Edge 113+ with a GPU). There is no cloud fallback for it.`,
		);
	}
}

/**
 * editor_animate_image — image-to-video in the connected tab.
 *
 * A geometric warp over the still: the camera move the prompt names, or a
 * parallax drift. No model and no GPU; the result says so rather than letting
 * an agent report "animated" for a pan.
 */
export async function editorAnimateImage(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<Record<string, unknown>> {
	const store = await getStoreForMutation();
	const imageRef = requireStr(args.image, "image", "editor_animate_image");
	const motionPrompt = str(args.motionPrompt).trim();
	const fps = Math.min(30, Math.max(8, Math.round(num(args.fps, 12))));
	const seconds = Math.min(6, Math.max(1, num(args.durationSec, 2)));
	const frames = Math.max(2, Math.round(seconds * fps));

	report({
		phase: "prepare",
		message: "Reading the source image…",
		progress: 8,
	});
	await waitForEditorReady();
	const { blob: image } = await resolveInitImage(store, imageRef);

	const { generateI2V } = await import("./browser-i2v/client");
	const res = await withSynthHeartbeat(
		report,
		{
			phase: "generating",
			message: motionPrompt
				? `Animating: "${motionPrompt}"…`
				: "Animating the image…",
			progress: 30,
		},
		() =>
			generateI2V(
				{
					image,
					motionPrompt: motionPrompt || undefined,
					strengthX: num(args.strengthX, 12),
					strengthY: num(args.strengthY, 8),
					frames,
					fps,
				},
				(p) =>
					report({
						phase: p.phase,
						message: p.message ?? p.phase,
						progress: p.pct ?? 45,
					}),
			),
	);
	if (!res.ok) throw new Error(res.message);

	const placed = await addGeneratedVideo(context, store, args, {
		blob: res.blob,
		kind: "animate-image",
		durationSec: frames / fps,
		report,
	});
	return {
		ok: true,
		mode: res.mode,
		// An agent recommending this to a user should know which it got: the
		// geometric path is a camera move over a still, not generated motion.
		note: res.cameraMove
			? `The prompt asks only for a camera move (${res.cameraMove}), so the geometric path drew that move over the still: smooth, at once, with no model loaded. It does not invent new content.`
			: "Rendered with the geometric path (a parallax camera move over the still). It is real motion, but it does not invent new content. For generated motion, run it on a cloud box (provider: \"comfy\").",
		...(res.cameraMove ? { cameraMove: res.cameraMove } : {}),
		fps,
		frames,
		...placed,
	};
}

/**
 * editor_generate_portrait — a talking-head clip from one photo and a script.
 *
 * Kokoro speaks the script, JoyVASA turns that audio into motion, LivePortrait
 * renders the frames. When those models aren't published the lite path animates
 * the mouth from the audio envelope, which is a different thing — so, as with
 * animation, the result says which ran.
 */
export async function editorGenerateMesh(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Image-to-3D runs on the cloud worker only — there is no in-browser path. Enable the cloud fallback or wait for a Comfy-capable machine.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

export async function editorGenerateProductMesh(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Product packshot (TRELLIS) runs on the cloud worker only — there is no in-browser path. Wait until comfy_trellis is downloaded.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

export async function editorAnimateScene(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Scene animation (Wan I2V, or Wan S2V with speech) runs on the cloud worker only — there is no in-browser path. Enable the cloud fallback or wait for a Comfy-capable machine.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

/**
 * editor_upscale_video on this computer (Local AI's Upscale, desktop app,
 * stage 6): Real-ESRGAN through the app's own job API, guests included, no
 * credits. Null when Local AI has no Upscale ready, so the caller goes on as
 * before. The result goes into the media library; editor_add_media places it.
 */
export async function upscaleOnThisComputer(
	_context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
	signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
	const { localMachineFor, runMachineJob } = await import("./gpu-machine");
	const local = await localMachineFor("upscale");
	if (!local) return null;
	const ref = str(args.video) || str(args.url) || str(args.image) || str(args.mediaId);
	if (!ref) throw new Error("editor_upscale_video needs video (or image): a URL or a mediaId.");
	const store = await getStoreForMutation();
	await waitForEditorReady();
	report({ phase: "prepare", message: "Reading the source…", progress: 5 });
	const { blob } = await resolveInitImage(store, ref);
	const video = blob.type.startsWith("video/") || (!blob.type.startsWith("image/") && Boolean(str(args.video) || str(args.url)));
	const type = blob.type || (video ? "video/mp4" : "image/png");
	const source = new File([blob], `upscale-source.${video ? (type.includes("webm") ? "webm" : type.includes("quicktime") ? "mov" : "mp4") : extFromMime(type)}`, { type });
	const values: Record<string, string | number | File> = { image: source };
	if (args.width != null && str(args.width)) values.width = num(args.width, 0);
	else values.scale = String(Math.min(4, Math.max(1.1, num(args.scale, 2))));
	report({ phase: "generating", message: "Upscaling on this computer…", progress: 10 });
	const { job, files } = await runMachineJob(local, "upscale", values, {
		signal,
		onUpdate: (next) => {
			const pct = next.progress?.max ? Math.round((next.progress.value / next.progress.max) * 100) : null;
			report({ phase: "generating", message: `Upscaling on this computer${pct !== null ? ` ${pct}%` : ""}…`, progress: pct !== null ? 10 + Math.round(pct * 0.7) : 15 });
		},
	});
	const file = files[0];
	if (!file) throw new Error("Upscale on this computer finished without a file.");
	report({ phase: "saving", message: "Adding to the media library…", progress: 85 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const url = await uploadMediaBlob({ blob: file, filename: file.name, contentType: file.type, templateId: "editor-machine", context: _context });
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, url);
	markMcpOwnsStore();
	report({ phase: "done", message: "In the media library", progress: 100 });
	return {
		ok: true,
		ranOn: "this computer",
		machineJobId: job.id,
		mediaId,
		url,
		kind: file.type.startsWith("video/") ? "video" : "image",
		note: "Upscaled on this computer with Real-ESRGAN and added to the media library. Put it on the timeline with editor_add_media.",
	};
}

export async function editorUpscaleVideo(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Real-ESRGAN upscale runs on the cloud worker only — there is no in-browser path. Enable the cloud fallback or wait for a Comfy-capable machine.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

export async function editorGeneratePortrait(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<Record<string, unknown>> {
	const store = await getStoreForMutation();
	const imageRef = requireStr(args.image, "image", "editor_generate_portrait");
	const script = requireStr(args.script, "script", "editor_generate_portrait");
	// Always a talking clip, so 512px unless the caller opts into preview.
	const quality = portraitQuality(args.quality);
	const fps = Math.min(30, Math.max(8, Math.round(num(args.fps, 12))));
	const speed = Math.max(0.5, Math.min(2, num(args.speed, 1)));
	const exaggeration = Math.max(0, Math.min(1.5, num(args.exaggeration, 0.5)));

	report({ phase: "prepare", message: "Reading the portrait…", progress: 6 });
	await waitForEditorReady();
	await requireWebGpu("Talking-portrait generation");
	const { blob: image } = await resolveInitImage(store, imageRef);

	const { generateTalkingPortrait } = await import(
		"./browser-talking-portrait/client"
	);
	const res = await withSynthHeartbeat(
		report,
		{
			phase: "generating",
			message: "Speaking the script and animating the face…",
			progress: 25,
		},
		() =>
			generateTalkingPortrait(
				{
					image,
					script,
					voiceId: str(args.voiceId) || undefined,
					fps,
					quality,
					speed,
					exaggeration,
				},
				(p) =>
					report({
						phase: p.phase,
						message: p.message ?? p.phase,
						progress: p.pct ?? 45,
					}),
			),
	);
	if (!res.ok) throw new Error(res.message);

	const placed = await addGeneratedVideo(context, store, args, {
		blob: res.blob,
		kind: "generate-portrait",
		durationSec: res.audioDuration,
		report,
	});
	const clipId = typeof placed.clipId === "string" ? placed.clipId : "";
	if (clipId) {
		const { writeTalkingPortrait } = await import("../editor/ai-scene-ext");
		writeTalkingPortrait(clipId, {
			script,
			voiceId: str(args.voiceId) || "af_heart",
			speed,
			exaggeration,
			quality,
			fps,
			stillUrl: str(args.image) || undefined,
			renderedMode: res.mode,
			status: "done",
		});
	}
	return {
		ok: true,
		mode: res.mode,
		note:
			res.mode === "lite"
				? "Rendered with the lite path: the mouth is driven by the audio envelope because the JoyVASA/LivePortrait models are not published on this deployment. Speech is real; head motion is not."
				: "Rendered with the JoyVASA + LivePortrait neural path.",
		quality,
		fps,
		speed,
		exaggeration,
		width: res.width,
		height: res.height,
		...placed,
	};
}

// ── captions ──────────────────────────────────────────────────────────────────
// Caption size in canvas pixels: defaultCaptionFontSize when the caller omits
// it, and resolveCaptionFontSize swaps a size under 4% of the short side for
// that default and reports it (lib/mcp/quality-defaults.ts).

interface WordTiming {
	text: string;
	start: number;
	end: number;
}

function buildSubtitlesFromWords(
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
	let chunkStart = 0;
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
		if (chunk.length === 0) chunkStart = wt.start;
		const exceedsWords = chunk.length >= opts.wordsPerChunk;
		const exceedsDuration = wt.end - chunkStart > opts.maxChunkDuration;
		if ((exceedsWords || exceedsDuration) && chunk.length > 0) flush();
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

function evenlyDistribute(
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
	// Ensure a captions track exists (create when requested or none present).
	const existing = store
		.getState()
		.project.timeline.tracks.find((t) => t.type === "captions");
	let trackId = str(args.trackId) || existing?.id || "";
	if (!trackId || args.newTrack === true) {
		trackId = await addTrackAndGet(store, "captions");
	}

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
		trackId,
		fontFamily: str(args.fontFamily, "Arial"),
		fontSize: sized.fontSize,
		color: str(args.color, "#ffffff"),
		backgroundColor: str(args.backgroundColor, "rgba(0, 0, 0, 0.7)"),
		position: str(args.position, "bottom") as "top" | "center" | "bottom",
		wordsPerLine: Math.round(num(args.wordsPerLine, 4)),
		lines: Math.round(num(args.lines, 2)),
		animationStyle,
	});
	const { translateSubtitles } = await import("./caption-translate");
	const subs = await translateSubtitles(built, str(args.language));
	// One undo step for the whole caption pass, not one per cue.
	await store.getState().addSubtitles(subs as never);

	const end = words[words.length - 1].end;
	bumpTimelineDuration(store, end);
	return {
		ok: true,
		trackId,
		count: subs.length,
		wordCount: words.length,
		...(sized.corrected ? { fontSizeCorrected: sized.corrected } : {}),
	};
}

/**
 * Words a Sources transcript already holds for the clip's file, moved onto the
 * timeline: file time `t` plays at `clip.startTime + (t - inPoint) / speed`.
 * Null when the file was not transcribed here, so Whisper runs as before.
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
	const { findLocalSourceForMedia, localTranscriptWords } = await import("./local-sources");
	const row = await findLocalSourceForMedia(media.id, { name: media.name, size: media.size }).catch(() => null);
	// Words as they read: each once, in time order, none running on over a pause.
	const { normalizeTranscriptWords } = await import("@/lib/transcript/words");
	const words = normalizeTranscriptWords(localTranscriptWords(row));
	if (!words.length) return null;
	const inPoint = clip.inPoint || 0;
	const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
	const clipEnd = clip.startTime + clip.duration;
	const placed: WordTiming[] = [];
	for (const w of words) {
		const start = clip.startTime + (w.start - inPoint) / speed;
		const end = clip.startTime + (w.end - inPoint) / speed;
		if (end <= clip.startTime || start >= clipEnd) continue;
		placed.push({ text: w.text, start: Math.max(clip.startTime, start), end: Math.min(clipEnd, end) });
	}
	if (!placed.length) return null;
	report({ phase: "stt", message: "Local Browser · Using the transcript from Sources", progress: 60 });
	const trackId = await addTrackAndGet(store, "captions");
	const { width, height } = store.getState().project.settings;
	const built = buildSubtitlesFromWords(placed, {
		wordsPerChunk: 8,
		maxChunkDuration: 5,
		trackId,
		fontFamily: "Arial",
		fontSize: fontSize ?? defaultCaptionFontSize(width, height),
		color: "#ffffff",
		backgroundColor: "rgba(0, 0, 0, 0.7)",
		position: "bottom" as const,
		wordsPerLine: 4,
		lines: 2,
		animationStyle: "word-highlight" as const,
	});
	const { translateSubtitles } = await import("./caption-translate");
	const subs = await translateSubtitles(built, language, {
		onStatus: (message) => report({ phase: "translating", message, progress: 80 }),
	});
	await store.getState().addSubtitles(subs as never);
	report({ phase: "done", message: "Local Browser · Captions added from the transcript", progress: 100 });
	return { ok: true, trackId, count: subs.length, wordCount: placed.length, reusedTranscript: true };
}

export async function editorCaptionsFromAudio(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId (an audio/video clip) is required");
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
	const base = clip.startTime;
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
		if (!trackId) trackId = await addTrackAndGet(store, "captions");
		const built = buildSubtitlesFromWords(list, captionStyle());
		const { translateSubtitles } = await import("./caption-translate");
		const subs = await translateSubtitles(built, language);
		cueCount += subs.length;
		await store.getState().addSubtitles(subs as never);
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
		await placeWords(fresh.map((w) => ({ text: w.text, start: base + w.start, end: base + w.end })));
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
		await placeWords(
			words
				.filter((w) => w.start >= placedThrough)
				.map((w) => ({
					text: w.text,
					start: base + w.start,
					end: base + w.end,
				})),
		);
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
	const { captionsPlan, captionWordsOnSpace } = await import("./peer-captions");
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
	const plan = captionsPlan(getEditorHost().compute.cloud);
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

// ── inspector properties: transform / alignment / blending / 3d / emphasis ────

function alignToPosition(
	align: { h?: string; v?: string },
	kind: ClipKind,
	width: number,
	height: number,
	margin = 0.08,
): { x?: number; y?: number } {
	// Media uses center-origin pixels; text + svg/graphics use normalized 0..1.
	const out: { x?: number; y?: number } = {};
	if (align.h) {
		const norm =
			align.h === "left" ? margin : align.h === "right" ? 1 - margin : 0.5;
		out.x = isPixelSpace(kind) ? (norm - 0.5) * width : norm;
	}
	if (align.v) {
		const norm =
			align.v === "top" ? margin : align.v === "bottom" ? 1 - margin : 0.5;
		out.y = isPixelSpace(kind) ? (norm - 0.5) * height : norm;
	}
	return out;
}

export async function editorSetProps(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const kind = classifyClip(store, clipId);
	if (kind === "unknown") throw new Error("clip not found");
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;
	const applied: string[] = [];

	// Build a Transform patch from transform/alignment fields. Transform's fields
	// are readonly, so use a mutable shape and cast when applying.
	const patch: {
		position?: { x: number; y: number };
		scale?: { x: number; y: number };
		rotation?: number;
		opacity?: number;
		anchor?: { x: number; y: number };
		fitMode?: Transform["fitMode"];
	} = {};
	const align =
		(args.align as { h?: string; v?: string } | undefined) ?? undefined;
	const alignPos = align ? alignToPosition(align, kind, width, height) : {};

	// A PiP preset is a named position+scale pair (see PIP_PRESETS). It seeds the
	// patch, and any explicit x/y/scale below overrides it — so "bottom-right, but
	// a bit bigger" is one call.
	// The registry is asked, so a layout from a preset pack or a plugin works.
	const preset =
		args.pipPreset === undefined
			? undefined
			: requirePipPreset(args.pipPreset, "pipPreset", "editor_set_props");
	const presetTransform = preset
		? resolvePipPreset(preset, { width, height })
		: undefined;
	// The preset's position is in canvas pixels, which is what a media clip stores;
	// text and graphics store a normalized 0..1 point where 0.5 is the centre.
	const presetPos = preset
		? isPixelSpace(kind)
			? presetTransform!.position
			: { x: preset.position.x + 0.5, y: preset.position.y + 0.5 }
		: undefined;

	const hasX = typeof args.x === "number";
	const hasY = typeof args.y === "number";
	if (
		hasX ||
		hasY ||
		alignPos.x !== undefined ||
		alignPos.y !== undefined ||
		presetPos
	) {
		const centerX = isPixelSpace(kind) ? 0 : 0.5;
		const centerY = isPixelSpace(kind) ? 0 : 0.5;
		const fallbackX = alignPos.x ?? presetPos?.x ?? centerX;
		const fallbackY = alignPos.y ?? presetPos?.y ?? centerY;
		if (isPixelSpace(kind)) {
			patch.position = {
				x: hasX ? (clamp01(args.x, 0.5) - 0.5) * width : fallbackX,
				y: hasY ? (clamp01(args.y, 0.5) - 0.5) * height : fallbackY,
			};
		} else {
			// text + svg/shape/sticker: normalized 0..1
			patch.position = {
				x: hasX ? clamp01(args.x, 0.5) : fallbackX,
				y: hasY ? clamp01(args.y, 0.5) : fallbackY,
			};
		}
	}
	if (
		typeof args.scale === "number" ||
		typeof args.scaleX === "number" ||
		typeof args.scaleY === "number" ||
		presetTransform
	) {
		if (kind === "svg") {
			// SVG `scale` is a FRACTION OF CANVAS WIDTH (matches editor_add_svg),
			// not a raw transform multiplier. Convert through the clip's viewBox so
			// a given fraction yields the same on-screen size as add_svg. Dividing
			// both axes by the viewBox WIDTH preserves aspect for the uniform case.
			const vb = getSvgViewBox(store, clipId);
			const fracX = num(
				args.scaleX,
				num(args.scale, presetTransform?.scale.x ?? 0.5),
			);
			const fracY = num(
				args.scaleY,
				num(args.scale, presetTransform?.scale.y ?? 0.5),
			);
			patch.scale = {
				x: vb.w > 0 ? (fracX * width) / vb.w : fracX,
				y: vb.w > 0 ? (fracY * width) / vb.w : fracY,
			};
		} else {
			const fallback = kind === "text" ? 0.8 : 1;
			// An explicit `scale` applies to both axes and beats the preset; scaleX/scaleY
			// beat everything.
			const baseX = num(args.scale, presetTransform?.scale.x ?? fallback);
			const baseY = num(args.scale, presetTransform?.scale.y ?? fallback);
			patch.scale = { x: num(args.scaleX, baseX), y: num(args.scaleY, baseY) };
		}
	}
	if (typeof args.rotation === "number") patch.rotation = args.rotation;
	if (typeof args.opacity === "number")
		patch.opacity = clamp01(args.opacity, 1);
	if (typeof args.anchorX === "number" || typeof args.anchorY === "number") {
		patch.anchor = {
			x: clamp01(args.anchorX, 0.5),
			y: clamp01(args.anchorY, 0.5),
		};
	}
	if (typeof args.fit === "string")
		patch.fitMode = args.fit as Transform["fitMode"];

	if (Object.keys(patch).length > 0) {
		if (kind === "text") store.getState().updateTextTransform(clipId, patch);
		else if (kind === "svg" || kind === "shape" || kind === "sticker") {
			store.getState().updateShapeTransform(clipId, patch);
			// Persist the edit into the ShotStack side-band so it survives
			// save/regenerate (updateShapeTransform only touches the runtime clip).
			syncGraphicsSideband(store, clipId, kind);
		} else store.getState().updateClipTransform(clipId, patch);
		applied.push("transform");
		if (preset) applied.push(`pipPreset:${preset.id}`);
	}

	// Blending
	if (typeof args.blendMode === "string") {
		store.getState().updateClipBlendMode(clipId, args.blendMode as BlendMode);
		applied.push("blendMode");
	}
	if (typeof args.blendOpacity === "number") {
		// Store expects 0..100. Accept either a 0..1 fraction (scaled up) or a
		// 0..100 percentage, so callers can't accidentally send ~1% opacity.
		const raw = args.blendOpacity;
		const pct =
			raw <= 1 ? clamp01(raw, 1) * 100 : Math.min(100, Math.max(0, raw));
		store.getState().updateClipBlendOpacity(clipId, pct);
		applied.push("blendOpacity");
	}

	// 3D
	if (
		typeof args.rotateX === "number" ||
		typeof args.rotateY === "number" ||
		typeof args.rotateZ === "number"
	) {
		store.getState().updateClipRotate3D(clipId, {
			x: num(args.rotateX, 0),
			y: num(args.rotateY, 0),
			z: num(args.rotateZ, 0),
		});
		store.getState().updateClipTransformStyle(clipId, "preserve-3d");
		applied.push("rotate3d");
	}
	if (typeof args.perspective === "number") {
		store.getState().updateClipPerspective(clipId, args.perspective);
		applied.push("perspective");
	}

	// Emphasis (Ken-Burns / attention presets)
	if (typeof args.emphasis === "string" && args.emphasis) {
		const emphasis: EmphasisAnimation = {
			type: args.emphasis as EmphasisAnimation["type"],
			speed: num(args.emphasisSpeed, 1),
			intensity: num(args.emphasisIntensity, 1),
			loop: args.emphasisLoop !== false,
			...(typeof args.zoomScale === "number"
				? { zoomScale: args.zoomScale }
				: {}),
			...(typeof args.focusX === "number" && typeof args.focusY === "number"
				? {
						focusPoint: {
							x: clamp01(args.focusX, 0.5),
							y: clamp01(args.focusY, 0.5),
						},
					}
				: {}),
		};
		store.getState().updateClipEmphasisAnimation(clipId, emphasis);
		applied.push("emphasis");
	}

	if (applied.length === 0)
		throw new Error("No recognized properties provided");
	// Where a moved or resized picture now is, in canvas px (as editor_add_media).
	const box =
		kind === "media" &&
		applied.some((a) => a === "transform" || a.startsWith("pipPreset:"))
			? mediaBoxOf(store, clipId)
			: undefined;
	return { ok: true, clipId, applied, ...(box ? { box } : {}) };
}

// ── keyframes / transitions / motion path / text animation ────────────────────

type RawKF = {
	id: string;
	time: number;
	property: string;
	value: number;
	easing: string;
};

/** Read a clip's current raw keyframes (text or media; empty for others). */
function readClipKeyframes(
	store: ProjectStore,
	clipId: string,
	kind: string,
): RawKF[] {
	const s = store.getState();
	const kfs = (clip: unknown): RawKF[] =>
		((clip as { keyframes?: RawKF[] } | undefined)?.keyframes ?? []) as RawKF[];
	if (kind === "text") return kfs(s.getTextClip(clipId));
	if (kind === "svg") return kfs(s.getSVGClip(clipId));
	if (kind === "shape") return kfs(s.getShapeClip(clipId));
	if (kind === "sticker") return kfs(s.getStickerClip(clipId));
	if (kind === "media") {
		return kfs(
			s.project.timeline.tracks
				.flatMap((t) => t.clips)
				.find((cl) => cl.id === clipId),
		);
	}
	return [];
}

/** The graphics kinds the graphics engine animates from a clip's keyframes. */
const GRAPHIC_KINDS = new Set(["svg", "shape", "sticker"]);

/**
 * Write a clip's keyframes, whatever kind of clip it is.
 *
 * Graphics used to be refused here on the grounds that the engine ignored their
 * keyframes. It no longer does — `GraphicsEngine.getAnimatedTransform` animates
 * position, scale, rotation and opacity, and both the preview and the export go
 * through it — so refusing them now would deny a working feature.
 */
function writeClipKeyframes(
	store: ProjectStore,
	clipId: string,
	kind: ClipKind,
	keyframes: RawKF[],
): void {
	if (kind === "text")
		store.getState().updateTextClipKeyframes(clipId, keyframes as never);
	else if (GRAPHIC_KINDS.has(kind))
		store.getState().updateGraphicClipKeyframes(clipId, keyframes as never);
	else store.getState().updateClipKeyframes(clipId, keyframes as never);
}

/**
 * Merge new keyframes into a clip's existing set, replacing only the properties
 * present in `incoming` and preserving all others. Keeps editor_set_keyframes
 * and editor_set_motion_path composable (e.g. a motion path + a separate
 * opacity/scale animation coexist instead of clobbering each other).
 */
function mergeKeyframesByProperty(
	existing: RawKF[],
	incoming: RawKF[],
): RawKF[] {
	const replaced = new Set(incoming.map((k) => k.property));
	const kept = existing.filter((k) => !replaced.has(k.property));
	return [...kept, ...incoming].sort((a, b) => a.time - b.time);
}

/**
 * 3D scene and object clips live in the SceneEngine rather than on a timeline
 * track, so they never resolve through `classifyClip` — which is what made
 * `editor_set_keyframes` answer "No clip" for the very ids the 3D tools hand
 * out. Returns null when the id belongs to some other kind of clip.
 */
async function setScene3DKeyframes(
	store: ProjectStore,
	clipId: string,
	kfs: RawKF[],
	replace: boolean,
	units?: PositionUnits,
) {
	const { sceneEngine } = await import("@actioneditor/core");
	const object = sceneEngine.getObjectClip(clipId);
	const scene = object ? undefined : sceneEngine.getSceneClip(clipId);
	if (!object && !scene) return null;
	// Refused before anything is written: converted as a canvas position, a
	// value in metres would put the object somewhere nobody asked for.
	if (units) {
		throw new Error(
			"units converts positions on the 2D canvas; a 3D clip's positions are metres. Leave units out.",
		);
	}

	const root = object
		? { transform: object.transform }
		: { camera: scene?.camera, lights: scene?.lights };
	// A scene animates two things, so a bare path is tried against each root.
	const prefixes = object ? ["transform."] : ["camera.", "lights."];
	const legal = object
		? "transform.position.x/.y/.z (metres), transform.rotation.x/.y/.z (degrees), transform.scale.x/.y/.z, transform.opacity"
		: "camera.position.x/.y/.z, camera.pointOfInterest.x/.y/.z (metres), camera.fov (degrees), lights.ambient, lights.directional.intensity, lights.directional.position.x/.y/.z";

	const resolved = kfs.map((kf) => {
		// Accept the bare "position.x" every other clip type uses, so the path
		// does not depend on remembering which root a 3D clip hangs off.
		const property = getByPath(root, kf.property).found
			? kf.property
			: (prefixes.find((p) => getByPath(root, `${p}${kf.property}`).found) ??
					prefixes[0]) + kf.property;
		// The engine skips paths it cannot resolve, so an unchecked typo here is
		// a keyframe that exists, reads back, and animates nothing.
		if (typeof getByPath(root, property).value !== "number") {
			throw new Error(
				`"${kf.property}" is not an animatable channel of this 3D clip. One axis per keyframe: ${legal}.`,
			);
		}
		return { ...kf, property };
	});

	const existing = ((object ?? scene)?.keyframes ?? []) as RawKF[];
	const merged = replace
		? resolved
		: mergeKeyframesByProperty(existing, resolved);
	const updated = object
		? store
				.getState()
				.updateObject3DClip(clipId, { keyframes: merged as never })
		: store.getState().updateSceneClip(clipId, { keyframes: merged as never });
	if (!updated) throw new Error(`Could not write keyframes to "${clipId}".`);

	return {
		ok: true,
		clipId,
		kind: object ? "object3d" : "scene3d",
		count: resolved.length,
		total: merged.length,
		nextStep:
			"Keyframe times are timeline seconds and values hold before the first key and after the last. Check the move with editor_render_preview at a couple of times inside the span.",
	};
}

export async function editorSetKeyframes(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const input = Array.isArray(args.keyframes)
		? (args.keyframes as Array<Record<string, unknown>>)
		: [];
	if (input.length === 0) throw new Error("keyframes[] is required");
	// What the caller's position values are in. Left out, they are written raw,
	// in the clip's own units, as they always were (toStoredPosition).
	const units =
		args.units === undefined || args.units === null || args.units === ""
			? undefined
			: requireOneOf(args.units, POSITION_UNITS, "units", "editor_set_keyframes");
	const kfs: RawKF[] = input.map((k, i) => ({
		id: str(k.id) || `kf-${Date.now()}-${i}`,
		time: num(k.time, 0),
		property: str(k.property),
		value: num(k.value, 0),
		easing: str(k.easing, "ease-in-out"),
	}));

	const kind = classifyClip(store, clipId);
	if (kind === "unknown") {
		// Not on a track: 3D scene and object clips live in the SceneEngine.
		const scene3d = await setScene3DKeyframes(
			store,
			clipId,
			kfs,
			args.replace === true,
			units,
		);
		if (scene3d) return scene3d;
		throw new Error(`No clip ${clipId}`);
	}
	const { width, height } = store.getState().project.settings;
	const stored = units
		? kfs.map((k) =>
				k.property === "position.x" || k.property === "position.y"
					? {
							...k,
							value: toStoredPosition(
								kind,
								k.value,
								k.property === "position.x" ? width : height,
								units,
							),
						}
					: k,
			)
		: kfs;
	// Merge by property so this call replaces only the properties you pass and
	// preserves any others already set (incl. a prior motion path). Pass
	// replace:true to overwrite the clip's entire keyframe list instead.
	const merged =
		args.replace === true
			? stored
			: mergeKeyframesByProperty(readClipKeyframes(store, clipId, kind), stored);
	writeClipKeyframes(store, clipId, kind, merged);
	return {
		ok: true,
		clipId,
		kind,
		count: kfs.length,
		total: merged.length,
		// Echoed so a tab too old to read `units` shows by its absence (the relay
		// warns when it was asked for and is missing).
		...(units ? { units } : {}),
		positionUnits: isPixelSpace(kind) ? "px" : "fraction",
		...placementAt(store, clipId, kind, merged, stored),
	};
}

/**
 * Where a clip is at the first and last of the position/scale keyframes just
 * set, in canvas pixels from the top-left whatever unit they were written in:
 * media as the box its picture fills (`boxAt`, the `box` editor_add_media
 * returns), text and graphics as the point their position names (`pointAt`:
 * the centre of a graphic or a centred title). Times are as given.
 */
function placementAt(
	store: ProjectStore,
	clipId: string,
	kind: ClipKind,
	keyframes: RawKF[],
	incoming: RawKF[],
) {
	const times = incoming
		.filter((k) => /^(position|scale)\.[xy]$/.test(k.property))
		.map((k) => k.time);
	if (times.length === 0) return {};
	const at = [...new Set([Math.min(...times), Math.max(...times)])];
	// The renderer's own reading: a property's keyframes, holding before the
	// first and after the last, or the base value when it has none.
	const valueAt = (property: string, time: number, base: number) => {
		const own = keyframeEngine.getKeyframesForProperty(keyframes as never, property);
		if (own.length === 0) return base;
		const v = keyframeEngine.getValueAtTime(own, time).value;
		return typeof v === "number" ? v : base;
	};
	const s = store.getState();
	if (kind === "media") {
		const clip = s.project.timeline.tracks
			.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);
		if (!clip?.transform) return {};
		const base = clip.transform;
		const boxAt = at.flatMap((time) => {
			const box = mediaBoxOf(store, clipId, {
				...base,
				position: {
					x: valueAt("position.x", time, base.position.x),
					y: valueAt("position.y", time, base.position.y),
				},
				scale: {
					x: valueAt("scale.x", time, base.scale.x),
					y: valueAt("scale.y", time, base.scale.y),
				},
			});
			return box ? [{ time, box }] : [];
		});
		return boxAt.length > 0 ? { boxAt } : {};
	}
	const position = findEngineClip(store, clipId)?.transform?.position;
	if (!position) return {};
	const { width, height } = s.project.settings;
	const px = (v: number) => Math.round(v * 10) / 10;
	return {
		pointAt: at.map((time) => ({
			time,
			x: px(valueAt("position.x", time, position.x) * width),
			y: px(valueAt("position.y", time, position.y) * height),
		})),
	};
}

/** Motion path → position keyframes (media pixels / text normalized). */
export async function editorSetMotionPath(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const kind = classifyClip(store, clipId);
	const timing = findClipTiming(store, clipId);
	if (!timing) throw new Error("clip not found");
	const pts = Array.isArray(args.points)
		? (args.points as Array<Record<string, unknown>>)
		: [];
	if (pts.length < 2)
		throw new Error("points[] needs at least 2 {x,y} waypoints");
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;
	const easing = str(args.easing, "ease-in-out");

	if (kind === "unknown") throw new Error(`No clip ${clipId}`);

	const kfs: RawKF[] = [];
	pts.forEach((pt, i) => {
		const t =
			typeof pt.time === "number"
				? pt.time
				: (i / (pts.length - 1)) * timing.duration;
		const nx = clamp01(pt.x, 0.5);
		const ny = clamp01(pt.y, 0.5);
		const vx = isPixelSpace(kind) ? (nx - 0.5) * width : nx;
		const vy = isPixelSpace(kind) ? (ny - 0.5) * height : ny;
		kfs.push({
			id: `kf-mp-x-${i}`,
			time: t,
			property: "position.x",
			value: vx,
			easing,
		});
		kfs.push({
			id: `kf-mp-y-${i}`,
			time: t,
			property: "position.y",
			value: vy,
			easing,
		});
	});
	// Merge by property: replace only position.x/position.y so any scale/opacity/
	// rotation keyframes set separately survive (and vice versa).
	const merged = mergeKeyframesByProperty(
		readClipKeyframes(store, clipId, kind),
		kfs,
	);
	writeClipKeyframes(store, clipId, kind, merged);
	// Recorded on the motion-path engine too, so the inspector's Motion Path panel and the
	// canvas handles show the path this call created rather than an empty one.
	const { syncMotionPathFromKeyframes } = await import(
		"@/packages/actioneditor-editor/bridges/motion-path-bridge"
	);
	syncMotionPathFromKeyframes(clipId, merged as never, timing.duration);
	return { ok: true, clipId, kind, points: pts.length };
}

/**
 * The cross-clip transition a call asked for: a built-in, or one a plugin has
 * registered on this page. The registry is read when the call arrives, because
 * the tool's schema is written on a server that cannot know what this editor
 * has loaded; it lets any `owner/name` through, and this is where an id that
 * is not here is refused.
 */
function requireCrossClipTransition(v: unknown): TransitionId {
	const id = str(v).trim();
	if (isRegisteredTransition(id)) return id;
	const known = listTransitions()
		.map((t) => t.id)
		.join(", ");
	throw new Error(
		isPluginTransitionId(id)
			? `editor_set_transition: the transition "${id}" is not registered in this editor (its plugin may be off or not installed). Registered: ${known}`
			: `editor_set_transition: type must be one of ${known} (got ${JSON.stringify(v)})`,
	);
}

export async function editorSetTransition(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const kind = classifyClip(store, clipId);
	const timing = findClipTiming(store, clipId);
	if (!timing) throw new Error("clip not found");

	// A transition *between* two clips is a different thing from an entry/exit
	// animation on one: it blends the outgoing and incoming frames over the cut.
	const nextClipId = str(args.nextClipId);
	if (nextClipId) {
		const clips = store
			.getState()
			.project.timeline.tracks.flatMap((t) => t.clips);
		const clipA = clips.find((c) => c.id === clipId);
		const clipB = clips.find((c) => c.id === nextClipId);
		if (!clipA || !clipB)
			throw new Error(
				"nextClipId must be a media clip on the same track as clipId. Entry/exit presets for text and graphics do not take nextClipId.",
			);
		const type = requireCrossClipTransition(
			args.type ?? args.entry ?? "crossfade",
		);
		// A plugin's transition starts from its own defaults, as it does when
		// picked in the Inspector, with the caller's `params` over them for the
		// settings it declares. The built-ins declare none and start from nothing.
		const { params, ignored: ignoredParams } = crossClipTransitionParams(
			type,
			args.params,
		);
		if (args.direction !== undefined)
			params.direction = requireOneOf(
				args.direction,
				["left", "right", "up", "down"] as const,
				"direction",
				"editor_set_transition",
			);
		if (args.softness !== undefined)
			params.softness = clamp01(args.softness, 0);
		const result = await applyTransition(
			clipA,
			clipB,
			type,
			num(args.duration, 1),
			Object.keys(params).length > 0 ? params : undefined,
		);
		if (!result.success)
			throw new Error(result.error ?? "Could not apply transition");
		return {
			ok: true,
			clipId,
			nextClipId,
			kind: "cross-clip",
			type,
			transitionId: result.transitionId ?? null,
			duration: result.maxDuration
				? Math.min(num(args.duration, 1), result.maxDuration)
				: num(args.duration, 1),
			warning: result.warning ?? null,
			...(ignoredParams.length > 0 ? { ignoredParams } : {}),
		};
	}
	const entry = typeof args.entry === "string" ? args.entry : undefined;
	const exit = typeof args.exit === "string" ? args.exit : undefined;
	if (!entry && !exit) throw new Error("Provide entry and/or exit preset");

	if (kind === "text") {
		// Text uses the native text-animation system (entrance preset + optional out).
		const preset = requireTextAnimation(
			entry ?? exit,
			entry ? "entry" : "exit",
			"editor_set_transition",
		);
		store
			.getState()
			.applyTextAnimationPreset(
				clipId,
				preset,
				num(args.duration, 0.6),
				exit ? num(args.duration, 0.6) : undefined,
			);
		return {
			ok: true,
			clipId,
			kind,
			entry: preset,
			exit: exit ? preset : null,
		};
	}

	// SVG/graphics: native entry/exit presets, which the engine drives internally.
	// Graphics keyframes work too (editor_set_keyframes), but a preset is a single
	// named gesture rather than a hand-built one.
	if (kind === "svg" || kind === "shape" || kind === "sticker") {
		// An animation type, or a preset a pack or plugin registered (it names a
		// type with its own duration and easing). Each side given must be known.
		const entryPreset = entry
			? requireSvgAnimation(entry, "entry", "editor_set_transition")
			: null;
		const exitPreset = exit
			? requireSvgAnimation(exit, "exit", "editor_set_transition")
			: null;
		const entryType = entryPreset?.type ?? null;
		const exitType = exitPreset?.type ?? null;
		const own = (preset: typeof entryPreset) =>
			preset && !svgAnimationPresetRegistry.isBuiltin(preset.id) ? preset : null;
		if (kind !== "svg")
			throw new Error(
				"Entry/exit transitions are currently supported on svg graphics (plus text and media). For a shape/sticker, add it as an SVG.",
			);
		const updates: {
			entryAnimation?: { type: string; duration: number; easing: string };
			exitAnimation?: { type: string; duration: number; easing: string };
		} = {};
		if (entryType)
			updates.entryAnimation = {
				type: entryType,
				duration: num(args.duration, own(entryPreset)?.defaultDuration ?? 0.6),
				easing: str(args.easing, own(entryPreset)?.defaultEasing ?? "ease-out"),
			};
		if (exitType)
			updates.exitAnimation = {
				type: exitType,
				duration: num(args.duration, own(exitPreset)?.defaultDuration ?? 0.6),
				easing: str(args.easing, own(exitPreset)?.defaultEasing ?? "ease-in"),
			};
		store.getState().updateSVGClip(clipId, updates as never);
		return { ok: true, clipId, kind, entry: entryType, exit: exitType };
	}

	// Media (regular timeline): keyframe-based transitions (pixel space).
	const clip = store
		.getState()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	const base = clip?.transform ?? {
		position: { x: 0, y: 0 },
		scale: { x: 1, y: 1 },
		opacity: 1,
	};
	// Each side takes its own preset, and `duration` is honoured (it used to be
	// ignored here: every media transition ran min(0.8 s, half the clip), and
	// one preset was applied to both ends).
	for (const [side, preset] of [
		["entry", entry],
		["exit", exit],
	] as const) {
		if (preset && !MEDIA_TRANSITIONS.has(preset))
			throw new Error(
				`Unknown media ${side} transition "${preset}". Use fade|slide-left|slide-right|slide-up|slide-down|zoom-in|zoom-out.`,
			);
	}
	const asked =
		args.duration === undefined
			? undefined
			: requireNum(args.duration, "duration", "editor_set_transition");
	const easing = str(args.easing) || undefined;
	const kfs = mediaTransitionKeyframes({
		entry,
		exit,
		duration: timing.duration,
		entryDuration: asked,
		exitDuration: asked,
		entryEasing: easing,
		exitEasing: easing,
		baseXpx: base.position.x,
		baseYpx: base.position.y,
		baseScale: base.scale.x,
		opacity: base.opacity ?? 1,
		width: store.getState().project.settings.width,
		height: store.getState().project.settings.height,
	});
	// Only the side being set is replaced: setting an entry used to wipe the
	// exit animation already on the clip, and the other way round.
	const existing = ((clip?.keyframes ?? []) as RawKF[]).filter(
		(k) =>
			!(entry && isEntryKeyframe(k)) && !(exit && isExitKeyframe(k)),
	);
	store.getState().updateClipKeyframes(clipId, [...existing, ...kfs] as never);
	const applied = readClipFades({ duration: timing.duration, keyframes: kfs });
	return {
		ok: true,
		clipId,
		kind,
		entry: entry ?? null,
		exit: exit ?? null,
		keyframes: kfs.length,
		entryDuration: entry
			? Math.max(0, ...kfs.filter(isEntryKeyframe).map((k) => k.time))
			: null,
		exitDuration: exit
			? timing.duration -
				Math.min(timing.duration, ...kfs.filter(isExitKeyframe).map((k) => k.time))
			: null,
		...(applied.fadeIn || applied.fadeOut ? { fades: applied } : {}),
	};
}

export async function editorAnimateText(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	if (!store.getState().getTextClip(clipId)) throw new Error("Not a text clip");
	const preset = requireTextAnimation(args.preset, "preset", "editor_animate_text");
	store
		.getState()
		.applyTextAnimationPreset(
			clipId,
			preset,
			num(args.inDuration, 0.6),
			typeof args.outDuration === "number" ? args.outDuration : undefined,
		);
	return { ok: true, clipId, preset };
}

export async function editorAddParticle(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const timing = findClipTiming(store, clipId);
	if (!timing) throw new Error("clip not found");
	const type = str(args.type, "sparkle");

	const { getParticleEngine } = await import("@actioneditor/core");
	// A preset id (built-in, or from a preset pack or plugin) or an effect type.
	const preset = requireParticlePreset(type, "type", "editor_add_particle");
	const engine = getParticleEngine();
	const effect = {
		id: `particle-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
		clipId,
		type: preset.type,
		startTime: num(args.start, timing.startTime),
		duration: num(args.duration, timing.duration),
		config: preset.config,
		enabled: true,
	};
	engine.addEffect(effect as never);
	return {
		ok: true,
		clipId,
		effectId: effect.id,
		type: effect.type,
	};
}

// ── preview render + save ─────────────────────────────────────────────────────

type StoreProject = ReturnType<ProjectStore["getState"]>["project"];

/**
 * Mean-luma threshold below which a sampled frame counts as black. Same value
 * as the video-side guard in lib/bulk-generate/reframe-clip.ts.
 */
const BLACK_FRAME_LUMA = 12;

/**
 * Mean luma of a rendered still, or `null` when this environment cannot sample
 * it. Null means "unknown" and must never be treated as black — a check
 * limitation reporting a false failure is precisely the regression the video
 * black-guard had to be walked back from on headless Salad.
 */
async function meanLumaOfImageBlob(blob: Blob): Promise<number | null> {
	if (
		typeof createImageBitmap !== "function" ||
		typeof OffscreenCanvas === "undefined"
	) {
		return null;
	}
	let bitmap: ImageBitmap | null = null;
	try {
		bitmap = await createImageBitmap(blob);
		const canvas = new OffscreenCanvas(64, 64);
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) return null;
		ctx.fillStyle = "#000";
		ctx.fillRect(0, 0, 64, 64);
		ctx.drawImage(bitmap, 0, 0, 64, 64);
		const { data } = ctx.getImageData(0, 0, 64, 64);
		let sum = 0;
		for (let i = 0; i < data.length; i += 4) {
			// Rec. 601 luma
			sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
		}
		return sum / (data.length / 4);
	} catch {
		return null;
	} finally {
		bitmap?.close();
	}
}

/**
 * Count media clips that should be painting at `time` and whose bytes are
 * actually present. A black frame is only suspicious when something was
 * supposed to be visible — a genuinely empty timeline renders black correctly.
 */
function renderableMediaClipsAt(project: StoreProject, time: number): number {
	let n = 0;
	for (const track of project.timeline.tracks) {
		if (track.type !== "video" && track.type !== "image") continue;
		if (track.hidden) continue;
		for (const clip of track.clips ?? []) {
			if (time < clip.startTime) continue;
			if (time >= clip.startTime + clip.duration) continue;
			const media = project.mediaLibrary.items.find(
				(i) => i.id === clip.mediaId,
			);
			if (media?.blob) n++;
		}
	}
	return n;
}

export async function renderCurrentProjectFrame(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<{
	imageUrl: string;
	time: number;
	width: number;
	height: number;
	format: string;
	captionsHidden: boolean;
	preparedSources?: number;
}> {
	// The engine must be up before the project is read: the previous version
	// rendered whatever a half-initialized store held, which is how previews
	// came back at DEFAULT_PROJECT_SETTINGS instead of the real canvas size.
	await waitForEditorReady();
	const store = await getStore();
	// Hold the store so the editor host cannot loadProject a differently-shaped
	// template out from under the render.
	markMcpOwnsStore();

	const time = await resolveTimeArg(args);
	const format = (
		["jpg", "png", "webp"].includes(str(args.format)) ? str(args.format) : "jpg"
	) as "jpg" | "png" | "webp";
	const hideCaptions = args.hideCaptions === true;
	// `quality` is overloaded on purpose and unambiguously: a STRING is the size
	// ladder the dialog shows ("1080p"), a NUMBER is the JPEG/WebP quality slider
	// (was hardcoded at 90, so an agent could not ask for a crisper QC still).
	const imageQuality = Math.min(
		100,
		Math.max(1, Math.round(num(args.quality, 90))),
	);

	// Unconditional, and it throws when video/audio bytes are missing. The old
	// conditional fetch skipped items that had no originalUrl yet, so
	// VideoEngine.renderFrame hit `if (!mediaItem?.blob) continue` and returned
	// the black-cleared canvas as a success.
	const { hydrateProjectMediaBlobs } = await import(
		"@/lib/media/hydrate-project-blobs"
	);
	await hydrateProjectMediaBlobs({
		requireVideoBlobs: true,
		onProgress: (message) =>
			report({ phase: "loading", message, progress: 30 }),
	});

	const baseProject = store.getState().project;

	// Stills round to the nearest integer, not an even number: nothing here goes
	// through a video encoder, so a 1001-wide PNG is a legitimate answer.
	const { width, height } = resolveSizeArgs(args, baseProject, false);

	// Opt-in only. A QC still at export size is the one case worth a GPU round
	// trip; defaulting it on would make "show me the frame" start a multi-minute
	// Real-ESRGAN run nobody asked for.
	let preparedSources = 0;
	if (args.prepareSources === true) {
		const prepared = await maybePrepare(
			args,
			context,
			baseProject,
			width,
			height,
			(p) =>
				report({ phase: p.phase, message: p.message, progress: p.progress }),
		);
		preparedSources = prepared.prepared;
	}

	// Re-read: prepare re-points clips at the upscaled children, so rendering
	// `baseProject` would composite the soft originals it just replaced.
	const project = preparedSources > 0 ? store.getState().project : baseProject;

	const renderProject = hideCaptions
		? {
				...project,
				timeline: {
					...project.timeline,
					subtitles: [],
					tracks: project.timeline.tracks.map((t) =>
						t.type === "captions" ? { ...t, hidden: true } : t,
					),
				},
			}
		: project;

	const expectedMediaClips = renderableMediaClipsAt(renderProject, time);
	const hasVideoClips = countClipsOnTracksOfType(store, "video") > 0;

	// A hidden editor session mounts no preview, and the preview was the only
	// thing that fetched font stylesheets: every still it rendered drew its
	// text in the fallback face. Fonts are loaded and waited for first; one
	// that will not load is named in the result, not a reason to fail.
	const { ensureLiveProjectFonts } = await import("@/lib/fonts/render-fonts");
	const { fontsMissingWarning } = await import("@/lib/fonts/web-fonts");
	const fontsMissing = await ensureLiveProjectFonts(renderProject);

	const { getExportEngine, getVideoEngine } = await import("@actioneditor/core");
	const engine = getExportEngine();
	await engine.initialize();

	/**
	 * A still pulled out of a video needs a settled decoder. WebCodecs frame
	 * reuse is what produces a black first frame here, so drop the element
	 * cache and take the CPU path, matching the decode hardening in
	 * lib/bulk-generate/reframe-clip.ts.
	 */
	const renderOnce = async (mode: "auto" | "cpu") => {
		if (hasVideoClips) {
			try {
				getVideoEngine().clearVideoElementCache();
			} catch {}
		}
		engine.setRenderMode(mode);
		return engine.exportFrame(renderProject, time, {
			format,
			quality: imageQuality,
			width,
			height,
		});
	};

	let blob: Blob;
	try {
		report({
			phase: "rendering",
			message: `Rendering frame at ${time.toFixed(2)}s…`,
			progress: 60,
		});
		const firstMode: "auto" | "cpu" = hasVideoClips ? "cpu" : "auto";
		let result = await renderOnce(firstMode);
		if (!result.success || !result.blob) {
			throw new Error(result.error?.message || "Frame render failed");
		}

		if (expectedMediaClips > 0) {
			const luma = await meanLumaOfImageBlob(result.blob);
			if (luma !== null && luma < BLACK_FRAME_LUMA) {
				report({
					phase: "rendering",
					message: "Frame came back black — retrying on the CPU decode path…",
					progress: 70,
				});
				result = await renderOnce("cpu");
				if (!result.success || !result.blob) {
					throw new Error(
						result.error?.message || "Frame render failed on retry",
					);
				}
				const retryLuma = await meanLumaOfImageBlob(result.blob);
				if (retryLuma !== null && retryLuma < BLACK_FRAME_LUMA) {
					throw new Error(
						`Rendered frame is black at ${time.toFixed(2)}s even though ${expectedMediaClips} media clip(s) with loaded footage cover that time. ` +
							"This is a decode failure, not an empty timeline — refusing to upload a black plate. Check that the source media decodes in this browser.",
					);
				}
			}
		}
		blob = result.blob;
	} finally {
		// The export engine is a singleton; leaving it pinned to CPU would slow
		// every later export in this tab.
		engine.setRenderMode("auto");
	}

	let imageUrl: string;
	if (!getEditorHost().storage.account) {
		// A guest has no account to upload to: the still stays in this page.
		imageUrl = URL.createObjectURL(blob);
	} else {
		report({ phase: "uploading", message: "Uploading image…", progress: 85 });
		const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
		const mime = format === "jpg" ? "image/jpeg" : `image/${format}`;
		imageUrl = await uploadMediaBlob({
			blob,
			filename: `editor-preview-${Math.round(time * 1000)}ms.${format}`,
			contentType: mime,
			templateId: "editor-preview",
			context,
		});
	}
	report({ phase: "done", message: "Image ready", progress: 100 });
	return {
		imageUrl,
		time,
		width,
		height,
		format,
		captionsHidden: hideCaptions,
		...(preparedSources > 0 ? { preparedSources } : {}),
		...(fontsMissing.length > 0
			? { fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) }
			: {}),
	};
}

export async function editorSaveTemplate(
	context: MediaEditorContext,
	args: Record<string, unknown>,
): Promise<{
	ok: true;
	templateId: string;
	name: string;
	/** "created" made a new template row; "overwrote" saved onto an existing one. */
	saved: "created" | "overwrote";
	pipelineId?: string;
	nextStep: unknown;
}> {
	// A guest's project is saved on this device and nowhere else.
	if (!getEditorHost().storage.account) {
		const { guestSaveDeps, saveGuestTemplate } = await import("./guest-local-template");
		const out = await saveGuestTemplate(args, await guestSaveDeps(context));
		noteSessionMatchesTemplate();
		releaseMcpStore();
		// A guest's pipelines are kept in this browser (services/local-pipelines.ts),
		// and a saved template joins one as an account's does: the pipeline named,
		// else the one open in the editor. Nothing here asks a server.
		const { attachGuestTemplateToPipeline } = await import("./guest-local-template");
		return { ...out, ...(await attachGuestTemplateToPipeline(out, args, await rememberDestinationPipeline(args))) };
	}
	const { isRowPreviewActive } = await import(
		"@/packages/actioneditor-editor/editor/generate/row-preview"
	);
	const { getOpenTemplateLineage, isOpenTemplateFork } = await import(
		"@/packages/actioneditor-editor/editor/open-template-lineage"
	);
	// Without a templateId the project goes back onto the template it was opened
	// from or first saved to (lib/template/sync.ts resolveMcpSaveTarget). Every
	// such save used to make a new row, and a new group on the pipeline.
	const {
		mcpTemplateChangedMessage,
		resolveMcpSaveTarget,
		syncedTemplate,
		versionIfOnlyRowFieldsChanged,
	} = await import("@/lib/template/sync");
	const { boundTemplateFor } = await import("./project-template-binding");
	const target = resolveMcpSaveTarget({
		explicitId: str(args.templateId),
		asNew: args.asNew === true,
		boundTemplateId: boundTemplateFor(
			(await getStore()).getState().project.id,
		),
	});
	const overwriteId = target.templateId;
	const open = getOpenTemplateLineage();
	if (
		isRowPreviewActive() &&
		!isOpenTemplateFork() &&
		args.asRowFork !== true
	) {
		throw new Error(
			"A Merge Data row is previewed on the pipeline template. Call pipeline_fork_row and save onto that fork — do not overwrite the master.",
		);
	}
	const store = await getStore();
	const explicitName = str(args.name).trim();
	const projectName = store.getState().project.name.trim();
	const placeholderName =
		!projectName ||
		projectName === "Untitled" ||
		projectName === "Untitled Template";
	const name =
		explicitName || (placeholderName ? "" : projectName) || "Untitled Template";
	let saveId = overwriteId;
	if (
		args.asRowFork === true &&
		isRowPreviewActive() &&
		!isOpenTemplateFork()
	) {
		const { prepareSaveOntoRowFork } = await import(
			"@/packages/actioneditor-editor/editor/save-as-row-fork"
		);
		const forked = await prepareSaveOntoRowFork();
		saveId = forked.forkId;
	}
	// A reload that did not know the template's name leaves the project called
	// Untitled. Writing that back over an existing row is how Isolation A became
	// Untitled a minute after it was saved.
	const preserveName = !explicitName && placeholderName && !!saveId;
	// The version this realm loaded or last saved rides every overwrite, so a
	// save cannot go over one made since (the user's editor, another session).
	// `force: true` is the caller saying it means to.
	const namedVersion = str(args.expectedUpdatedAt).trim();
	// The realm keeps one version slot, which a generation run's loads take over;
	// the per-template record still has this one.
	const versionFor = (id: string | undefined) =>
		namedVersion ||
		(args.force === true || !id
			? ""
			: (heldTemplateVersion(id) ?? syncedTemplate(id)?.updatedAt ?? ""));
	// Off the editor on screen, the session counts as saved once the row has it
	// (autosave's hash), so a render of this template can run in this tab
	// straight after (lib/mcp/visible-editor.ts). On screen, the host marks its
	// own saves: a person may edit while this one is on the network.
	// Undo steps the history caps leave out are said in the result.
	let historyNote: string | undefined;
	const saveOnto = (id: string | undefined, expectedUpdatedAt: string) =>
		saveProjectAsTemplate(context, name, {
			templateId: id,
			preserveName: preserveName && !!id,
			...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
			markSaved: !visibleEditorOpen(),
			onHistoryNote: (note) => {
				historyNote = note;
			},
		});
	let templateId: string;
	let saved: "created" | "overwrote" = saveId ? "overwrote" : "created";
	try {
		templateId = await saveOnto(saveId, versionFor(saveId));
	} catch (err) {
		if (err instanceof TemplateChangedError && saveId) {
			// updated_at moves on a rename or a change of projects too. Only a
			// different edit is someone else's work.
			const current = namedVersion
				? null
				: await versionIfOnlyRowFieldsChanged({
						templatesApiBase: context.templatesApiBase,
						templatesApiQuery: context.templatesApiQuery,
						templateId: saveId,
					});
			// Still a TemplateChangedError (a park reads the class and gives up
			// its copy), now saying what the caller can do about it.
			const refused = (e: TemplateChangedError) => {
				e.message = mcpTemplateChangedMessage(e.currentUpdatedAt);
				return e;
			};
			if (!current) throw refused(err);
			try {
				templateId = await saveOnto(saveId, current);
			} catch (again) {
				if (again instanceof TemplateChangedError) throw refused(again);
				throw again;
			}
		} else if (
			target.inferred &&
			saveId === target.templateId &&
			err instanceof Error &&
			/Failed to save template: (404|409)\b/.test(err.message)
		) {
			// The template it was opened from is not this user's to write (a
			// built-in, or one shared with them): keep the work as their own row,
			// as a save without a templateId always did.
			templateId = await saveOnto(undefined, "");
			saved = "created";
		} else {
			throw err;
		}
	}
	// This realm's session now has somewhere to be parked: until the first save
	// there is no template to hibernate onto. (The server learns the same thing
	// from the result; see bindEditorSessionTemplate.)
	noteHeldSessionTemplate(templateId);
	noteSessionMatchesTemplate();
	// The work is persisted, so the page may own the store again. Without this the
	// claim lingers for 30 minutes and the editor opens blank on the template the
	// agent just wrote.
	releaseMcpStore();
	const { nextStepAfterEditorSave } = await import("@/lib/mcp/workflow");
	const { width, height } = store.getState().project.settings;
	const { canvasRatioId } = await import("@/lib/bulk-generate/row-templates");
	const ratioId = canvasRatioId(width, height);
	if (isOpenTemplateFork() || args.asRowFork === true || open.kind === "fork") {
		return {
			ok: true,
			templateId,
			name,
			saved,
			...(historyNote ? { historyNote } : {}),
			nextStep: {
				workflow: "template-publish",
				step: 3,
				label: "Row fork saved. Done unless the user asks to generate this row",
				args: {},
				remaining:
					"Nothing is required. Not pipeline_set_generate_section: a fork is never the group master.",
				alternatives: [
					{
						tool: "generate_run",
						label: "User asked to generate this row",
						args: { pipelineId: "<pipeline-id>", mode: "one" },
					},
				],
			},
		};
	}
	let assignedPipelineId: string | null = null;
	let adapted: Array<{ ratio: string; templateId: string }> | undefined;
	try {
		const dest = await rememberDestinationPipeline(args);
		const {
			maybeAssignSavedTemplateToSelectedPipeline,
		} = await import(
			"@/packages/actioneditor-editor/editor/assign-saved-template-pipeline"
		);
		const assigned = await maybeAssignSavedTemplateToSelectedPipeline({
			templateId,
			name,
			ratioId,
			pipelineId: dest,
		});
		if (assigned.action === "new-group" || assigned.action === "unchanged") {
			assignedPipelineId = assigned.pipelineId;
			adapted = assigned.adapted;
		}
	} catch (err) {
		console.warn("[editorSaveTemplate] Pipeline auto-assign failed:", err);
	}
	return {
		ok: true,
		templateId,
		name,
		saved,
		...(historyNote ? { historyNote } : {}),
		...(assignedPipelineId ? { pipelineId: assignedPipelineId } : {}),
		nextStep: nextStepAfterEditorSave(templateId, name, undefined, {
			ratioId,
			assignedPipelineId,
			adapted,
		}),
	};
}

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
			"../stores/shotstack-metadata-store"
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
async function clearExistingCaptions(store: ProjectStore): Promise<number> {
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
	let trackId: string;
	let clipId: string;
	let captionsAdded = false;
	let captionsTrackId: string | undefined;
	let captionTimingSource: "whisper" | "even" | undefined;
	let clearedCaptionCount = 0;
	let fontSizeCorrected: FontSizeCorrection | undefined;
	try {
		trackId = str(args.trackId) || (await addTrackAndGet(store, "audio", 0));
		clipId = await addClipAndGet(store, trackId, mediaId, start);
		setClipTiming(store, clipId, start, duration, 0);

		// Record what said it, so the human who opens the project after the agent
		// can fix a typo in the Inspector instead of asking for the whole
		// narration again — the same reason the UI path keeps a recipe.
		const { writeVoiceover } = await import("../editor/ai-scene-ext");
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
		trackId,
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
				() => generateTTS(sampleText, { voiceId, speed }),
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
			errors.push(`${voiceId}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	report({
		phase: "done",
		message: `Generated ${samples.length} preview${samples.length === 1 ? "" : "s"}`,
		progress: 100,
	});
	if (samples.length === 0) {
		throw new Error(
			`Could not generate any voice previews. ${errors.join("; ")}`,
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

// ── timeline surgery ─────────────────────────────────────────────────────────

/**
 * Resolve a clip id to its track, across media, text and graphics clips.
 *
 * The engine-owned kinds are looked up too, and named in the error when the id is
 * unknown: listing only the media ids read as "your text clip does not exist"
 * when the truth was "this tool could not see it".
 */
async function requireClipTrack(
	store: ProjectStore,
	clipId: string,
): Promise<string> {
	const s = store.getState();
	const track = s.project.timeline.tracks.find((t) =>
		t.clips.some((c) => c.id === clipId),
	);
	if (track) return track.id;
	const engineClip = findEngineClip(store, clipId);
	if (engineClip) return engineClip.trackId;

	const known = [
		...s.project.timeline.tracks.flatMap((t) =>
			t.clips.map((c) => `${c.id} (media)`),
		),
		...(await listEngineClipIds(store)),
	].slice(0, 20);
	throw new Error(
		known.length > 0
			? `No clip "${clipId}" in this project. Existing clip ids: ${known.join(", ")}. Call editor_state to list the timeline.`
			: `No clip "${clipId}" — the project has no clips yet.`,
	);
}

/** `id (kind)` for every clip the TitleEngine and GraphicsEngine hold. */
async function listEngineClipIds(store: ProjectStore): Promise<string[]> {
	const out: string[] = [];
	for (const c of store.getState().getAllTextClips?.() ?? []) {
		out.push(`${c.id} (text)`);
	}
	const ge = await graphicsEngine();
	for (const c of ge?.getAllShapeClips?.() ?? []) out.push(`${c.id} (shape)`);
	for (const c of ge?.getAllSVGClips?.() ?? []) out.push(`${c.id} (svg)`);
	for (const c of ge?.getAllStickerClips?.() ?? [])
		out.push(`${c.id} (sticker)`);
	for (const c of ge?.getAllLottieClips?.() ?? []) out.push(`${c.id} (lottie)`);
	for (const c of ge?.getAllPluginClips?.() ?? []) out.push(`${c.id} (${c.kind})`);
	return out;
}

/** The live GraphicsEngine, or null when the editor has not started one. */
async function graphicsEngine() {
	try {
		const { useEngineStore } = await import("../stores/engine-store");
		return useEngineStore.getState().getGraphicsEngine?.() ?? null;
	} catch {
		return null;
	}
}

function requireTrack(store: ProjectStore, trackId: string) {
	const track = store
		.getState()
		.project.timeline.tracks.find((t) => t.id === trackId);
	if (track) return track;
	const known = store
		.getState()
		.project.timeline.tracks.map((t) => `${t.id} (${t.type})`);
	throw new Error(
		known.length > 0
			? `No track "${trackId}". Existing tracks: ${known.join(", ")}.`
			: `No track "${trackId}" — the project has no tracks yet.`,
	);
}

/**
 * Unwrap an ActionResult, surfacing the executor's own reason for refusing —
 * including its recovery suggestion, which is usually the actionable half (e.g.
 * TRACK_LOCKED tells the agent to unlock the track first).
 */
function unwrap(result: ActionResult, op: string): void {
	if (result.success) return;
	const parts = [
		result.error?.message || `${op} failed`,
		result.error?.suggestion,
		result.error?.code ? `(${result.error.code})` : undefined,
	].filter(Boolean);
	throw new Error(parts.join(" "));
}

/**
 * Resolve a clip id that has to be a media clip for the op to mean anything, and
 * say which kind it actually is when it isn't.
 */
async function requireMediaClip(
	store: ProjectStore,
	clipId: string,
	op: string,
): Promise<string> {
	const trackId = await requireClipTrack(store, clipId);
	const kind = classifyClip(store, clipId);
	if (kind !== "media") {
		throw new Error(
			`editor_edit_clip "${op}" works on media clips; "${clipId}" is a ${kind} clip. ${ENGINE_CLIP_REFUSALS[op] ?? ""}`.trim(),
		);
	}
	return trackId;
}

/**
 * The ops editor_edit_clip can honour on a clip that has no source footage
 * behind it — a text, shape, SVG or sticker clip.
 *
 * The rest are all source-media or track-neighbour concepts, so they are refused
 * by name rather than half-applied.
 */
const ENGINE_CLIP_OPS = ["delete", "duplicate", "move", "trim"] as const;

/** Why an op does not apply to a clip the engines own, in the agent's terms. */
const ENGINE_CLIP_REFUSALS: Record<string, string> = {
	split:
		"There is no source footage to cut: duplicate it and trim the two copies to the halves you want.",
	rippleDelete:
		'Use "delete" — a ripple closes the gap on a track of media clips.',
	trimToPlayhead:
		'Use "trim": on a clip with no source footage, inPoint and outPoint are read as its timeline in and out.',
	slip: "There is no source content behind it to slip.",
	slide:
		'Use "move" — sliding absorbs the shift into the neighbouring media clips.',
	roll: "A roll moves the cut between two adjacent media clips.",
	separateAudio: "It has no audio.",
	setVolume: "It has no audio.",
	setPan: "It has no audio.",
	copy: 'The clipboard holds timeline clips only — use "duplicate" instead.',
	paste: "The clipboard holds timeline clips only.",
	nest: "A compound clip groups timeline clips only.",
};

/**
 * editor_edit_clip for a clip one of the engines owns rather than the timeline.
 *
 * Every op below has to land in two places. The engines are what the preview
 * draws from, and `_shotstack.<kind>ClipData` is what `openReelToShotstack`
 * writes the saved template from — so an edit that skips the side-band shows in
 * the preview and is missing from the MP4, and a delete that skips it comes back
 * from the dead on save.
 */
async function editEngineClip(
	store: ProjectStore,
	clip: TextClip | ShapeClip | SVGClip | StickerClip,
	clipId: string,
	op: string,
	args: Record<string, unknown>,
) {
	const s = () => store.getState();
	const kind = classifyClip(store, clipId);
	const trackId = clip.trackId;

	if (!(ENGINE_CLIP_OPS as readonly string[]).includes(op)) {
		throw new Error(
			`editor_edit_clip "${op}" does not apply to a ${kind} clip. ${
				ENGINE_CLIP_REFUSALS[op] ?? ""
			} A ${kind} clip supports: ${ENGINE_CLIP_OPS.join(", ")}.`.replace(
				/\s+/g,
				" ",
			),
		);
	}

	if (op === "delete") {
		const deleted =
			kind === "text"
				? s().deleteTextClip(clipId)
				: kind === "shape"
					? s().deleteShapeClip(clipId)
					: kind === "svg"
						? s().deleteSVGClip(clipId)
						: s().deleteStickerClip(clipId);
		if (!deleted) {
			throw new Error(
				`Could not delete ${kind} clip "${clipId}" — its engine is not running. Call editor_begin first.`,
			);
		}
		writeEngineSideband(store, kind, clipId, null);
		return { ok: true, op, clipId, trackId, kind };
	}

	if (op === "duplicate") {
		const start = Math.max(0, num(args.time, clip.startTime + clip.duration));
		const newClipId = await duplicateEngineClip(store, clip, kind, start);
		bumpTimelineDuration(store, start + clip.duration);
		return {
			ok: true,
			op,
			clipId,
			trackId,
			kind,
			newClipId,
			startTime: start,
			duration: clip.duration,
		};
	}

	if (op === "move") {
		const time = Math.max(0, requireNum(args.time, "time", "move"));
		const destination = str(args.trackId);
		if (destination && destination !== trackId) {
			throw new Error(
				`A ${kind} clip stays on the track that owns it — move it in time, or delete it and add it again on ${destination}.`,
			);
		}
		applyEngineClipTiming(store, kind, clipId, { startTime: time });
		bumpTimelineDuration(store, time + clip.duration);
		return { ok: true, op, clipId, trackId, kind, startTime: time };
	}

	// trim. With no source footage, in and out are the clip's own timeline in and
	// out — which is the only reading of them that changes anything here.
	const inPoint = typeof args.inPoint === "number" ? args.inPoint : undefined;
	const outPoint =
		typeof args.outPoint === "number" ? args.outPoint : undefined;
	if (inPoint === undefined && outPoint === undefined) {
		throw new Error("trim requires inPoint and/or outPoint");
	}
	const startTime = Math.max(0, inPoint ?? clip.startTime);
	const end = outPoint ?? clip.startTime + clip.duration;
	const duration = end - startTime;
	if (!(duration > 0)) {
		throw new Error(
			`trim would leave ${kind} clip "${clipId}" with no duration — outPoint (${end}) must be after inPoint (${startTime}).`,
		);
	}
	applyEngineClipTiming(store, kind, clipId, { startTime, duration });
	bumpTimelineDuration(store, startTime + duration);
	return { ok: true, op, clipId, trackId, kind, startTime, duration };
}

/** Retime an engine-owned clip, keeping its side-band entry in step. */
function applyEngineClipTiming(
	store: ProjectStore,
	kind: ClipKind,
	clipId: string,
	timing: { startTime?: number; duration?: number },
): void {
	if (!store.getState().updateEngineClipTiming(clipId, timing)) {
		throw new Error(
			`Could not retime ${kind} clip "${clipId}" — its engine is not running. Call editor_begin first.`,
		);
	}
	// Only the text side-band is rewritten from its engine at save time, so
	// without this a moved shape or SVG exported where it used to be.
	writeEngineSideband(store, kind, clipId, timing);
}

/**
 * Copy an engine-owned clip, placed at `start`.
 *
 * Each kind goes through the same store creator `editor_add_*` uses, so the copy
 * is undoable and persisted exactly like a fresh one, and is then overwritten in
 * the engine with the source clip's own fields — keyframes, blend mode, polygon
 * points — which those creators have no parameters for.
 */
async function duplicateEngineClip(
	store: ProjectStore,
	clip: TextClip | ShapeClip | SVGClip | StickerClip,
	kind: ClipKind,
	start: number,
): Promise<string> {
	const s = () => store.getState();
	const notReady = (what: string) =>
		new Error(
			`Could not duplicate ${what} clip "${clip.id}" — its engine is not running. Call editor_begin first.`,
		);

	if (kind === "text") {
		const src = clip as TextClip;
		const copy = s().createTextClip(
			src.trackId,
			start,
			src.text,
			src.duration,
			src.style,
		);
		if (!copy) throw notReady("text");
		s().updateTextTransform(copy.id, { ...src.transform });
		if (src.animation) s().updateTextAnimation(copy.id, src.animation);
		if (src.keyframes?.length) {
			s().updateTextClipKeyframes(copy.id, [...src.keyframes]);
		}
		// The save upserts a side-band entry for any text clip the engine holds
		// (see syncTitleClipsIntoTemplate), so the copy needs nothing here.
		return copy.id;
	}

	const engine = await graphicsEngine();
	if (!engine) throw notReady(kind);

	if (kind === "shape") {
		const src = clip as ShapeClip;
		const copy = s().createShapeClip(
			src.trackId,
			start,
			src.shapeType,
			src.duration,
			src.style,
		);
		if (!copy) throw notReady("shape");
		engine.restoreShapeClip({
			...src,
			id: copy.id,
			trackId: copy.trackId,
			startTime: start,
		});
		const restored = s().getShapeClip(copy.id);
		if (restored) {
			// Written outright rather than merged: the entry createShapeClip just
			// made describes a default-sized shape, and the copy is the source's
			// size.
			const { shapeSidebandEntry } = await import(
				"../stores/graphics-sideband"
			);
			writeEngineSideband(
				store,
				"shape",
				copy.id,
				shapeSidebandEntry(restored, {
					width: s().project.settings.width || 1080,
					height: s().project.settings.height || 1080,
				}),
				{ replace: true },
			);
		}
		return copy.id;
	}

	if (kind === "svg") {
		const src = clip as SVGClip;
		const copy = s().importSVG(
			src.svgContent,
			src.trackId,
			start,
			src.duration,
		);
		if (!copy) throw notReady("svg");
		engine.restoreSVGClip({
			...src,
			id: copy.id,
			trackId: copy.trackId,
			startTime: start,
		});
		copyEngineSideband(store, "svg", src.id, copy.id, { startTime: start });
		return copy.id;
	}

	const src = clip as StickerClip;
	const copy = s().createStickerClip({
		...src,
		id: `${src.id}-copy-${Date.now().toString(36)}`,
		startTime: start,
	});
	if (!copy) throw notReady("sticker");
	return copy.id;
}

/** The `_shotstack` map that carries each kind of engine-owned clip. */
const ENGINE_SIDEBAND_MAPS: Partial<Record<ClipKind, string>> = {
	text: "textClipData",
	shape: "shapeClipData",
	svg: "svgClipData",
	sticker: "stickerClipData",
};

function engineSidebandEntry(
	store: ProjectStore,
	kind: ClipKind,
	clipId: string,
): Record<string, unknown> | undefined {
	const mapKey = ENGINE_SIDEBAND_MAPS[kind];
	if (!mapKey) return undefined;
	const shot = (store.getState().project as unknown as Record<string, unknown>)
		._shotstack as Record<string, unknown> | undefined;
	return ((shot?.[mapKey] as
		| Record<string, Record<string, unknown>>
		| undefined) ?? {})[clipId];
}

/**
 * Patch, replace or remove a clip's side-band entry.
 *
 * A patch on a clip with no entry is a no-op: a clip the agent added itself is
 * engine-only until the save writes it, and inventing a half-populated entry
 * here would be emitted by `openReelToShotstack` as a clip with no asset.
 */
function writeEngineSideband(
	store: ProjectStore,
	kind: ClipKind,
	clipId: string,
	patch: Record<string, unknown> | null,
	opts: { replace?: boolean } = {},
): void {
	const mapKey = ENGINE_SIDEBAND_MAPS[kind];
	if (!mapKey) return;
	const project = store.getState().project as unknown as Record<
		string,
		unknown
	>;
	const shot = { ...((project._shotstack ?? {}) as Record<string, unknown>) };
	const map = {
		...((shot[mapKey] ?? {}) as Record<string, Record<string, unknown>>),
	};
	if (patch === null) {
		if (!(clipId in map)) return;
		delete map[clipId];
	} else if (opts.replace) {
		map[clipId] = patch;
	} else {
		const existing = map[clipId];
		if (!existing) return;
		map[clipId] = { ...existing, ...patch };
	}
	shot[mapKey] = map;
	store.setState({ project: { ...project, _shotstack: shot } as never });
}

/** Give a duplicated clip its own copy of the source's side-band entry. */
function copyEngineSideband(
	store: ProjectStore,
	kind: ClipKind,
	fromClipId: string,
	toClipId: string,
	patch: Record<string, unknown>,
): void {
	const source = engineSidebandEntry(store, kind, fromClipId);
	if (!source) return;
	writeEngineSideband(
		store,
		kind,
		toClipId,
		{ ...structuredClone(source), ...patch },
		{ replace: true },
	);
}

/**
 * Every clip edit can change how long the video runs, and each op returns from
 * its own branch, so the backdrop is re-fitted once here rather than at ~30
 * return sites.
 */
export async function editorEditClip(args: Record<string, unknown>) {
	const result = await runEditClipOp(args);
	(await getStoreForMutation()).getState().syncBackgroundTrack();
	return result;
}

async function runEditClipOp(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const op = requireStr(args.op, "op", "editor_edit_clip");
	const s = () => store.getState();

	// Ops that don't take a single clipId.
	if (op === "paste") {
		const trackId = requireStr(args.trackId, "trackId", "paste");
		requireTrack(store, trackId);
		const time = requireNum(args.time, "time", "paste");
		const results = await s().pasteClips(trackId, time);
		const failed = results.find((r) => !r.success);
		if (failed) unwrap(failed, "paste");
		if (results.length === 0) {
			throw new Error(
				'Nothing to paste — call editor_edit_clip with op "copy" first.',
			);
		}
		return { ok: true, op, trackId, pastedCount: results.length };
	}

	if (op === "rippleDeleteRange") {
		// Every track at once: the store plans it (actioneditor-core
		// timeline/ripple-range.ts) and applies it as one undo step; the same
		// function is behind the editor's "Ripple Delete All Tracks".
		const start = requireNum(args.start, "start", "rippleDeleteRange");
		const end = requireNum(args.end, "end", "rippleDeleteRange");
		const trackIds = Array.isArray(args.trackIds)
			? args.trackIds.filter((v): v is string => typeof v === "string")
			: undefined;
		const { rippleDeleteRangeAndFollow } = await import("./ripple-range");
		const result = await rippleDeleteRangeAndFollow(
			start,
			end,
			trackIds && trackIds.length > 0 ? { trackIds } : undefined,
		);
		if (!result.success) {
			throw new Error(`rippleDeleteRange: ${result.error}`);
		}
		// Only the text side-band is rewritten from its engine at save time, so a
		// moved or removed shape, SVG or sticker has to be told here.
		for (const gone of result.engineRemoved) {
			writeEngineSideband(store, gone.kind as ClipKind, gone.id, null);
		}
		for (const moved of result.engineUpdated) {
			writeEngineSideband(store, moved.kind as ClipKind, moved.id, {
				startTime: moved.startTime,
				duration: moved.duration,
			});
		}
		const { engineUpdated: _moved, engineRemoved: _gone, success: _ok, ...rest } =
			result;
		return {
			ok: true,
			op,
			...rest,
			duration: s().project.timeline.duration,
		};
	}

	if (op === "roll") {
		const leftClipId = requireStr(args.leftClipId, "leftClipId", "roll");
		const rightClipId = requireStr(args.rightClipId, "rightClipId", "roll");
		await requireMediaClip(store, leftClipId, "roll");
		await requireMediaClip(store, rightClipId, "roll");
		const delta = requireNum(args.delta, "delta", "roll");
		unwrap(await s().rollEdit(leftClipId, rightClipId, delta), "roll");
		return { ok: true, op, leftClipId, rightClipId, delta };
	}

	if (op === "copy") {
		const ids = Array.isArray(args.clipIds)
			? args.clipIds.filter((v): v is string => typeof v === "string")
			: [str(args.clipId)].filter(Boolean);
		if (ids.length === 0) {
			throw new Error("copy requires clipId or clipIds");
		}
		for (const id of ids) await requireMediaClip(store, id, "copy");
		s().copyClips(ids);
		return { ok: true, op, clipIds: ids };
	}

	if (op === "nest") {
		const ids = Array.isArray(args.clipIds)
			? args.clipIds.filter((v): v is string => typeof v === "string")
			: [];
		if (ids.length < 2) {
			throw new Error("nest requires clipIds with at least 2 clips to group");
		}
		for (const id of ids) await requireMediaClip(store, id, "nest");

		const { getNestedSequenceEngine } = await import("@actioneditor/core");
		const engine = getNestedSequenceEngine();
		const clips = s()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.filter((c) => ids.includes(c.id));
		const tracks = s().project.timeline.tracks.filter((t) =>
			t.clips.some((c) => ids.includes(c.id)),
		);
		const compound = engine.createCompoundClip(clips, tracks, {
			name: str(args.name) || `Compound ${new Date().toLocaleTimeString()}`,
		});
		return {
			ok: true,
			op,
			compoundClipId: compound.id,
			name: compound.name,
			clipIds: ids,
			note: "Grouped into a reusable compound clip. Place a copy on the timeline from the Nested Sequence inspector panel.",
		};
	}

	// Everything below acts on one clip.
	const clipId = requireStr(args.clipId, "clipId", op);
	const trackId = await requireClipTrack(store, clipId);

	// Text and graphics clips are not on timeline.tracks, so the ActionExecutor
	// behind the ops below cannot touch them at all.
	const engineClip = findEngineClip(store, clipId);
	if (engineClip) {
		return await editEngineClip(store, engineClip, clipId, op, args);
	}

	switch (op) {
		case "delete":
			unwrap(await s().removeClip(clipId), "delete");
			return { ok: true, op, clipId, trackId };

		case "rippleDelete":
			unwrap(await s().rippleDeleteClip(clipId), "rippleDelete");
			return { ok: true, op, clipId, trackId };

		case "split": {
			const time = requireNum(args.time, "time", "split");
			unwrap(await s().splitClip(clipId, time), "split");
			const parts = s()
				.project.timeline.tracks.find((t) => t.id === trackId)
				?.clips.filter((c) => c.id === clipId || c.id.startsWith(`${clipId}-`))
				.map((c) => c.id);
			return { ok: true, op, clipId, trackId, time, clipIds: parts };
		}

		case "duplicate": {
			const before = new Set(
				s().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)),
			);
			unwrap(await s().duplicateClip(clipId), "duplicate");
			const added = s()
				.project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id))
				.find((id) => !before.has(id));
			return { ok: true, op, clipId, trackId, newClipId: added };
		}

		case "move": {
			const time = requireNum(args.time, "time", "move");
			const destination = str(args.trackId) || undefined;
			if (destination) requireTrack(store, destination);
			unwrap(await s().moveClip(clipId, time, destination), "move");
			return {
				ok: true,
				op,
				clipId,
				trackId: destination ?? trackId,
				startTime: time,
			};
		}

		case "trim": {
			const inPoint =
				typeof args.inPoint === "number" ? args.inPoint : undefined;
			const outPoint =
				typeof args.outPoint === "number" ? args.outPoint : undefined;
			if (inPoint === undefined && outPoint === undefined) {
				throw new Error("trim requires inPoint and/or outPoint");
			}

			// A clip that export prepare sharpened holds only the window that was
			// cut from its long parent, so a trim can ask for footage this file
			// does not contain. Rebuilding is a GPU job: say so and let the caller
			// opt in with `extend: true` rather than spending minutes uninvited.
			const existing = s().getClip(clipId);

			// A still has no source time. The source trim below read inPoint and
			// outPoint as one anyway: the end moved when the start was asked for,
			// the in point was saved as a `trim` nothing reads, and a sharpened
			// still (a 0 s window) answered needsExtend to every trim. In and out
			// are the clip's timeline in and out here, as the trim handles in the
			// editor and the text and shape clips already have it.
			if (existing && s().getMediaItem(existing.mediaId)?.type === "image") {
				const startTime = Math.max(0, inPoint ?? existing.startTime);
				const end = outPoint ?? existing.startTime + existing.duration;
				if (!(end > startTime)) {
					throw new Error(
						`trim would leave image clip "${clipId}" with no duration: on an image, inPoint and outPoint are timeline seconds, and outPoint (${end}) must be after inPoint (${startTime}).`,
					);
				}
				const history = s().actionHistory;
				history.beginGroup("Trim image");
				try {
					// Moving later, shorten first; moving earlier, move first:
					// either way the clip never reaches past the span asked for,
					// so a neighbour is not overlapped on the way.
					const later = startTime > existing.startTime;
					if (later) unwrap(await s().trimClip(clipId, 0, end - startTime), "trim");
					if (startTime !== existing.startTime) {
						unwrap(await s().moveClip(clipId, startTime), "trim");
					}
					if (!later) unwrap(await s().trimClip(clipId, 0, end - startTime), "trim");
					// Left in place, a lengthened still faded out early and stayed
					// invisible for the rest of its time.
					moveExitKeyframesWithEnd(store, clipId, existing.duration);
				} finally {
					history.endGroup();
				}
				bumpTimelineDuration(store, end);
				const trimmed = s().getClip(clipId);
				return {
					ok: true,
					op,
					clipId,
					trackId,
					kind: "image",
					startTime: trimmed?.startTime ?? startTime,
					duration: trimmed?.duration ?? end - startTime,
				};
			}
			const wantedIn = inPoint ?? existing?.inPoint ?? 0;
			const wantedOut = outPoint ?? existing?.outPoint ?? 0;
			const planned = planClipExtendTrim(clipId, wantedIn, wantedOut);
			if (planned) {
				if (args.extend !== true) {
					return {
						ok: false,
						op,
						clipId,
						trackId,
						needsExtend: true,
						parentMediaId: planned.need.parentMediaId,
						parentName: planned.parentName,
						availableSec: planned.availableSec,
						extendedSec: planned.extendedSec,
						detail: `This clip is a ${planned.availableSec.toFixed(1)}s sharpened slice of "${planned.parentName}"; the trim reaches ${planned.extendedSec.toFixed(1)}s. Re-send with extend: true to cut and upscale the wider window from the parent (a GPU job), or keep the trim inside ${planned.availableSec.toFixed(1)}s.`,
					};
				}
				const run = await runClipExtendTrim(planned);
				if (!run.ok) {
					throw new Error(run.reason || "Could not rebuild the wider window");
				}
				// The rebuilt child IS the requested window, and the retarget already
				// put the clip on 0..length of it. Replaying the trim here would
				// re-apply old-child coordinates to the new file and cut it short.
				const extended = s().getClip(clipId);
				return {
					ok: true,
					op,
					clipId,
					trackId,
					inPoint: extended?.inPoint,
					outPoint: extended?.outPoint,
					duration: extended?.duration,
					extended: true,
					childMediaId: run.childMediaId,
				};
			}

			// The fade-out moves with the new end in the same undo step, as the
			// trim handles do it.
			const trimHistory = s().actionHistory;
			trimHistory.beginGroup(TRIM_CLIP_LABEL);
			try {
				unwrap(await s().trimClip(clipId, inPoint, outPoint), "trim");
				moveExitKeyframesWithEnd(store, clipId, existing?.duration);
			} finally {
				trimHistory.endGroup();
			}
			const clip = s().getClip(clipId);
			return {
				ok: true,
				op,
				clipId,
				trackId,
				inPoint: clip?.inPoint,
				outPoint: clip?.outPoint,
				duration: clip?.duration,
			};
		}

		case "trimToPlayhead": {
			const time = requireNum(args.time, "time", "trimToPlayhead");
			const trimStart = args.trimStart !== false;
			const before = s().getClip(clipId)?.duration;
			const trimHistory = s().actionHistory;
			trimHistory.beginGroup("Trim to playhead");
			try {
				unwrap(
					await s().trimToPlayhead(clipId, time, trimStart),
					"trimToPlayhead",
				);
				moveExitKeyframesWithEnd(store, clipId, before);
			} finally {
				trimHistory.endGroup();
			}
			const clip = s().getClip(clipId);
			return {
				ok: true,
				op,
				clipId,
				trackId,
				trimmed: trimStart ? "start" : "end",
				startTime: clip?.startTime,
				duration: clip?.duration,
			};
		}

		case "slip": {
			const delta = requireNum(args.delta, "delta", "slip");
			unwrap(await s().slipClip(clipId, delta), "slip");
			const clip = s().getClip(clipId);
			return { ok: true, op, clipId, trackId, delta, inPoint: clip?.inPoint };
		}

		case "slide": {
			const delta = requireNum(args.delta, "delta", "slide");
			unwrap(await s().slideClip(clipId, delta), "slide");
			const clip = s().getClip(clipId);
			return {
				ok: true,
				op,
				clipId,
				trackId,
				delta,
				startTime: clip?.startTime,
			};
		}

		case "separateAudio": {
			unwrap(await s().separateAudio(clipId), "separateAudio");
			const audioTrack = s().project.timeline.tracks.find(
				(t) => t.type === "audio" && t.clips.length > 0,
			);
			return { ok: true, op, clipId, trackId, audioTrackId: audioTrack?.id };
		}

		case "setVolume": {
			const volume = requireNum(args.volume, "volume", "setVolume");
			if (!s().setClipVolume(clipId, volume)) {
				throw new Error("setVolume failed");
			}
			return {
				ok: true,
				op,
				clipId,
				trackId,
				volume: s().getClip(clipId)?.volume,
			};
		}

		case "setPan": {
			const pan = requireNum(args.pan, "pan", "setPan");
			if (!s().setClipPan(clipId, pan)) throw new Error("setPan failed");
			return { ok: true, op, clipId, trackId, pan };
		}

		default:
			throw new Error(`Unknown op "${op}" for editor_edit_clip`);
	}
}

export async function editorEditTrack(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const op = requireStr(args.op, "op", "editor_edit_track");
	const trackId = requireStr(args.trackId, "trackId", op);
	const track = requireTrack(store, trackId);
	const s = () => store.getState();
	// The toggles default to turning the thing ON, so `{ op: "mute" }` reads the
	// way an agent means it.
	const enabled = args.enabled !== false;

	switch (op) {
		case "delete":
			unwrap(await s().removeTrack(trackId), "delete");
			return { ok: true, op, trackId, name: track.name };

		case "rename": {
			const name = requireStr(args.name, "name", "rename");
			s().renameTrack(trackId, name);
			return { ok: true, op, trackId, name };
		}

		case "reorder": {
			const position = Math.round(
				requireNum(args.position, "position", "reorder"),
			);
			unwrap(await s().reorderTrack(trackId, position), "reorder");
			const index = s().project.timeline.tracks.findIndex(
				(t) => t.id === trackId,
			);
			return { ok: true, op, trackId, position: index };
		}

		case "lock":
			unwrap(await s().lockTrack(trackId, enabled), "lock");
			return { ok: true, op, trackId, locked: enabled };

		case "hide":
			unwrap(await s().hideTrack(trackId, enabled), "hide");
			return { ok: true, op, trackId, hidden: enabled };

		case "mute":
			unwrap(await s().muteTrack(trackId, enabled), "mute");
			return { ok: true, op, trackId, muted: enabled };

		case "solo":
			unwrap(await s().soloTrack(trackId, enabled), "solo");
			return { ok: true, op, trackId, solo: enabled };

		case "setVolume": {
			const volume = requireNum(args.volume, "volume", "setVolume");
			if (!s().setTrackVolume(trackId, volume)) {
				throw new Error("setVolume failed");
			}
			return {
				ok: true,
				op,
				trackId,
				volume: s().getTrack(trackId)?.volume,
			};
		}

		case "setPan": {
			const pan = requireNum(args.pan, "pan", "setPan");
			if (!s().setTrackPan(trackId, pan)) throw new Error("setPan failed");
			return { ok: true, op, trackId, pan: s().getTrack(trackId)?.pan };
		}

		case "addAdjustmentLayer": {
			const { getAdjustmentLayerEngine } = await import("@actioneditor/core");
			const engine = getAdjustmentLayerEngine();
			const start = num(args.start, 0);
			const duration =
				num(args.duration, 0) || s().getTimelineDuration() - start;
			if (!(duration > 0)) {
				throw new Error(
					"An adjustment layer needs a duration — pass one, or add clips to the timeline first.",
				);
			}

			const effects = (Array.isArray(args.effects) ? args.effects : [])
				.filter(
					(e): e is Record<string, unknown> => !!e && typeof e === "object",
				)
				.map((e, i) => ({
					id: `adj-effect-${Date.now()}-${i}`,
					type: str(e.type),
					params: (e.params as Record<string, unknown>) ?? {},
					enabled: true,
				}))
				.filter((e) => e.type);

			const layer = engine.createAdjustmentLayer(trackId, start, {
				name: str(args.name) || "Adjustment layer",
				duration,
				effects: effects as Effect[],
				opacity: clamp01(args.opacity, 1),
				blendMode: str(args.blendMode, "normal") as BlendMode,
			});

			return {
				ok: true,
				op,
				trackId,
				layerId: layer.id,
				startTime: start,
				duration,
				effectCount: effects.length,
			};
		}

		default:
			throw new Error(`Unknown op "${op}" for editor_edit_track`);
	}
}

// ── styling: text, effects, masks, crop ──────────────────────────────────────

/**
 * Restyle an existing text clip.
 *
 * Deliberately reuses `editor_add_text`'s argument names so an agent doesn't have
 * to learn two spellings for the same property, and extends them with the
 * typography the Inspector exposes but `editor_add_text` never did: font style,
 * decoration, vertical alignment, stroke, shadow, line height and letter spacing.
 */
export async function editorSetText(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const clipId = requireStr(args.clipId, "clipId", "editor_set_text");

	const existing = store.getState().getTextClip(clipId);
	if (!existing) {
		const known = store
			.getState()
			.getAllTextClips()
			.map((c) => c.id)
			.slice(0, 20);
		throw new Error(
			known.length > 0
				? `No text clip "${clipId}". Existing text clip ids: ${known.join(", ")}. Use editor_add_text to create one, or editor_state to list the timeline.`
				: `No text clip "${clipId}" — the project has no text clips yet. Use editor_add_text first.`,
		);
	}

	const applied: string[] = [];

	const newText = typeof args.text === "string" ? args.text : existing.text;
	if (!newText.trim()) throw new Error("text cannot be blank");
	// Checked before anything changes, so a wrong run changes nothing.
	const runs =
		args.runs === undefined ? undefined : args.runs === null ? null : textRuns(newText, args.runs, "editor_set_text");

	if (typeof args.text === "string") {
		store.getState().updateTextContent(clipId, newText);
		applied.push("text");
	}
	if (runs !== undefined) {
		store.getState().updateTextRuns(clipId, runs?.length ? { text: newText, runs } : null);
		applied.push("runs");
	}

	// Only the keys the caller actually passed go into the patch; the engine
	// shallow-merges, so an absent key preserves the current value.
	const style: Record<string, unknown> = {};
	const copyStr = (arg: string, field = arg) => {
		if (typeof args[arg] === "string") {
			style[field] = args[arg];
			applied.push(field);
		}
	};
	const copyNum = (arg: string, field = arg) => {
		if (typeof args[arg] === "number" && Number.isFinite(args[arg])) {
			style[field] = args[arg];
			applied.push(field);
		}
	};
	// Nothing validates a tool's arguments against its schema, so an unlisted
	// keyword would land on the style and render as nothing at all.
	const copyEnum = (arg: string, allowed: readonly string[]) => {
		if (args[arg] === undefined) return;
		style[arg] = requireOneOf(args[arg], allowed, arg, "editor_set_text");
		applied.push(arg);
	};

	copyStr("fontFamily");
	copyNum("fontSize");
	copyStr("color");
	copyStr("backgroundColor");
	copyEnum("textAlign", ["left", "center", "right", "justify"]);
	copyEnum("verticalAlign", ["top", "middle", "bottom"]);
	copyEnum("fontStyle", ["normal", "italic"]);
	copyEnum("textDecoration", ["none", "underline", "line-through", "overline"]);
	copyStr("strokeColor");
	copyNum("strokeWidth");
	copyStr("shadowColor");
	copyNum("shadowBlur");
	copyNum("shadowOffsetX");
	copyNum("shadowOffsetY");
	copyNum("lineHeight");
	copyNum("letterSpacing");
	copyNum("maxWidth");

	// fontWeight takes a number (100..900) or a keyword.
	if (
		typeof args.fontWeight === "number" ||
		typeof args.fontWeight === "string"
	) {
		style.fontWeight = args.fontWeight;
		applied.push("fontWeight");
	}

	// `bold` and `italic` are conveniences over fontWeight/fontStyle, since an
	// agent asked to "make it bold" shouldn't have to know the numeric scale.
	if (typeof args.bold === "boolean") {
		style.fontWeight = args.bold ? 700 : 400;
		applied.push("fontWeight");
	}
	if (typeof args.italic === "boolean") {
		style.fontStyle = args.italic ? "italic" : "normal";
		applied.push("fontStyle");
	}
	if (typeof args.underline === "boolean") {
		style.textDecoration = args.underline ? "underline" : "none";
		applied.push("textDecoration");
	}

	// Clearing the background is a real intent ("remove the box behind the text"),
	// and only an explicit null can express it — an absent key means "leave it".
	if (args.backgroundColor === null) {
		style.backgroundColor = undefined;
		applied.push("backgroundColor");
	}

	if (Object.keys(style).length > 0) {
		store.getState().updateTextStyle(clipId, style as Partial<TextStyle>);
	}

	if (applied.length === 0) {
		throw new Error(
			"editor_set_text needs at least one property to change. Pass text, runs, or any of fontFamily/fontSize/color/fontWeight/bold/italic/underline/textAlign/verticalAlign/backgroundColor/strokeColor/strokeWidth/shadowColor/shadowBlur/shadowOffsetX/shadowOffsetY/lineHeight/letterSpacing/maxWidth.",
		);
	}

	// MCP tool calls are one-shot, so flush the debounced snapshot immediately;
	// otherwise the edit stays uncommitted until some later timer fires and
	// editor_history wouldn't show it.
	commitPendingClipHistory();

	const updated = store.getState().getTextClip(clipId);
	return {
		ok: true,
		clipId,
		applied,
		text: updated?.text ?? "",
		style: updated?.style ?? {},
		...(updated?.styledRuns ? { runs: updated.styledRuns.runs } : {}),
	};
}

/** A tool call's `runs` as runs for `text`, or an error naming the wrong entry. */
function textRuns(text: string, value: unknown, tool: string) {
	if (!Array.isArray(value)) throw new Error(`${tool}: runs must be an array of { match | start+end, style… }`);
	const out = runsFromSpecs(text, value as RunSpec[]);
	if ("error" in out) throw new Error(`${tool}: ${out.error}`);
	return out.runs;
}

/**
 * Bring the effects bridge up before an effect is applied.
 *
 * Every store action that touches an effect calls the SYNCHRONOUS
 * `getEffectsBridge()`, which starts initialization and returns the instance
 * un-initialized, so the first call after a cold start returned null and the tool
 * had to answer "the effects engine may not be ready". The editor UI initializes
 * the bridge when it mounts; an agent session — a headless worker especially —
 * has no mount, and what warmed it was the incidental `getEffectsBridge()` inside
 * a preview render. So the first editor_set_effects failed and the second, after
 * a preview, worked. Awaiting it here is what the interactive editor and the
 * filter-presets panel both do.
 */
async function warmEffectsBridge(store: ProjectStore): Promise<void> {
	const { width, height } = store.getState().project.settings;
	const { getEffectsBridgeAsync } = await import("../bridges/effects-bridge");
	const bridge = await getEffectsBridgeAsync(width || 1920, height || 1080);
	if (!bridge.isInitialized()) {
		throw new Error(
			"The effects engine could not start in this session — it needs WebGL. Retry with preferContainer: true to run on the worker.",
		);
	}
}

/**
 * Look controls for one clip: the filter chain, colour grading, a LUT, chroma key
 * and background removal.
 *
 * These are four different storage mechanisms behind one tool because from the
 * caller's side they're one concern ("how does this clip look"): filters and
 * chroma key live on `clip.effects`, grading and the LUT in the core grading
 * store, and background removal in its own engine.
 */
export async function editorSetEffects(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const clipId = requireStr(args.clipId, "clipId", "editor_set_effects");
	await requireClipTrack(store, clipId);
	await warmEffectsBridge(store);

	const s = () => store.getState();
	const applied: string[] = [];

	// A chain loaded from the saved template sits on the clip but not in the
	// bridge, so the replace below would remove nothing and the save would carry
	// the old chain and the new one. See adoptClipEffectChain.
	{
		const { getEffectsBridge } = await import("../bridges/effects-bridge");
		const clip = s()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);
		if (clip) adoptClipEffectChain(getEffectsBridge(), clipId, clip.effects);
	}

	// ── filter chain ──────────────────────────────────────────────────────────
	const effectsArg = args.effects;
	if (effectsArg !== undefined) {
		if (!Array.isArray(effectsArg)) {
			throw new Error(
				"effects must be an array of { type, params?, enabled? }",
			);
		}

		// `replace` (the default) makes the call idempotent, which matters for an
		// agent that retries: appending would otherwise stack a second blur on
		// every attempt.
		const replace = args.replaceEffects !== false;
		if (replace) {
			for (const existing of s().getVideoEffects(clipId)) {
				s().removeVideoEffect(clipId, existing.id);
			}
		}

		for (const entry of effectsArg as Array<Record<string, unknown>>) {
			const type = requireStr(
				entry?.type,
				"effects[].type",
				"editor_set_effects",
			);
			if (!(RENDERED_EFFECT_TYPES as readonly string[]).includes(type)) {
				throw new Error(
					`Unknown effect type "${type}". Supported: ${RENDERED_EFFECT_TYPES.join(", ")}.`,
				);
			}
			const params = (entry.params as Record<string, unknown>) ?? {};
			const effect = s().addVideoEffect(
				clipId,
				type as VideoEffectType,
				params,
			);
			if (!effect) {
				throw new Error(
					`Could not add the "${type}" effect to clip "${clipId}" — the effects engine started but rejected it. Check the params against editor_get_clip, or reload the editor tab.`,
				);
			}
			if (entry.enabled === false) {
				s().toggleVideoEffect(clipId, effect.id, false);
			}
		}
		applied.push(replace ? "effects (replaced)" : "effects (appended)");
	}

	// ── chroma key ────────────────────────────────────────────────────────────
	const chroma = args.chromaKey as Record<string, unknown> | undefined;
	if (chroma !== undefined) {
		if (typeof chroma !== "object" || chroma === null) {
			throw new Error("chromaKey must be an object");
		}

		// Chroma key is a normal entry in the effect chain, so reuse whichever one
		// is already there rather than stacking a second key on the same clip.
		const current = s()
			.getVideoEffects(clipId)
			.find((e) => e.type === "chromaKey");

		const params: Record<string, unknown> = {};
		if (chroma.keyColor !== undefined)
			params.keyColor = parseKeyColor(chroma.keyColor);
		for (const key of ["tolerance", "edgeSoftness", "spillSuppression"]) {
			if (typeof chroma[key] === "number") {
				params[key] = Math.max(0, Math.min(1, chroma[key] as number));
			}
		}

		if (chroma.enabled === false) {
			if (current) s().toggleVideoEffect(clipId, current.id, false);
		} else if (current) {
			if (Object.keys(params).length > 0) {
				s().updateVideoEffect(clipId, current.id, params);
			}
			s().toggleVideoEffect(clipId, current.id, true);
		} else {
			const effect = s().addVideoEffect(clipId, "chromaKey", {
				keyColor: { r: 0, g: 1, b: 0 },
				tolerance: 0.3,
				edgeSoftness: 0.1,
				spillSuppression: 0.5,
				...params,
			});
			if (!effect) throw new Error("Could not add the chroma key effect.");
		}
		applied.push("chromaKey");
	}

	// ── colour grading ────────────────────────────────────────────────────────
	// Each grading stage is filled out to a complete structure before it reaches
	// the engine: every field becomes a shader uniform, and a missing one arrives
	// as NaN and renders the frame black rather than failing.
	const grade: Record<string, unknown> = {};
	if (args.colorWheels !== undefined) {
		grade.colorWheels = normalizeColorWheels(args.colorWheels);
	}
	if (args.curves !== undefined) grade.curves = normalizeCurves(args.curves);
	if (args.hsl !== undefined) grade.hsl = normalizeHsl(args.hsl);

	if (args.lut !== undefined) {
		const lut = args.lut as Record<string, unknown> | null;
		if (lut === null) {
			grade.lut = undefined;
			applied.push("lut (cleared)");
		} else {
			grade.lut = await parseLutArg(lut);
			applied.push("lut");
		}
	}

	if (args.resetColorGrading === true) {
		s().resetColorGrading(clipId);
		applied.push("colorGrading (reset)");
	}
	if (Object.keys(grade).length > 0) {
		if (!s().updateColorGrading(clipId, grade as never)) {
			throw new Error(
				`Could not grade clip "${clipId}" — the effects engine started but rejected the settings. Check them against editor_get_clip.`,
			);
		}
		for (const key of Object.keys(grade)) {
			if (key !== "lut") applied.push(key);
		}
	}

	// ── background removal ────────────────────────────────────────────────────
	const bg = args.backgroundRemoval as Record<string, unknown> | undefined;
	if (bg !== undefined) {
		if (typeof bg !== "object" || bg === null) {
			throw new Error("backgroundRemoval must be an object");
		}
		const engine = initializeBackgroundRemovalEngine();
		const patch: Record<string, unknown> = {};
		if (typeof bg.enabled === "boolean") patch.enabled = bg.enabled;
		if (bg.mode !== undefined) {
			patch.mode = requireOneOf(
				bg.mode,
				["blur", "color", "image", "video", "transparent"],
				"backgroundRemoval.mode",
				"editor_set_effects",
			);
		}
		if (typeof bg.blurAmount === "number") patch.blurAmount = bg.blurAmount;
		if (typeof bg.backgroundColor === "string")
			patch.backgroundColor = bg.backgroundColor;
		if (typeof bg.backgroundImageUrl === "string")
			patch.backgroundImageUrl = bg.backgroundImageUrl;
		if (typeof bg.backgroundVideoUrl === "string")
			patch.backgroundVideoUrl = bg.backgroundVideoUrl;
		if (typeof bg.edgeBlur === "number") patch.edgeBlur = bg.edgeBlur;
		if (typeof bg.threshold === "number") {
			patch.threshold = Math.max(0, Math.min(1, bg.threshold));
		}
		// Default to enabling: a caller passing settings without `enabled` plainly
		// wants the background removed, and silently leaving it off is the kind of
		// no-op that's hard to diagnose from the other side of the MCP.
		if (patch.enabled === undefined) patch.enabled = true;

		engine.setSettings(clipId, patch as never);
		applied.push("backgroundRemoval");
	}

	if (applied.length === 0) {
		throw new Error(
			"editor_set_effects needs at least one of: effects, chromaKey, colorWheels, curves, hsl, lut, resetColorGrading, backgroundRemoval.",
		);
	}

	commitPendingClipHistory();

	const bgEngine = initializeBackgroundRemovalEngine();
	return {
		ok: true,
		clipId,
		applied,
		effects: s()
			.getVideoEffects(clipId)
			.map((e) => ({
				id: e.id,
				type: e.type,
				enabled: e.enabled,
				params: e.params,
			})),
		backgroundRemoval: bgEngine.getSettings(clipId),
		// So the caller can tell a real matte from the low-accuracy fallback.
		segmentationMethod: bgEngine.getLastMethod(),
	};
}

/**
 * Build LUT data from a LUT file's text or a URL to one.
 *
 * A LUT is bytes, and an agent can't hand over a Uint8Array, so the tool takes the
 * file's source text instead. The format is sniffed rather than declared, since a
 * URL's extension is a poor guide to its contents.
 */
async function parseLutArg(lut: Record<string, unknown>): Promise<LUTData> {
	let text = typeof lut.cube === "string" ? lut.cube : "";
	if (!text && typeof lut.url === "string") {
		const res = await fetch(lut.url);
		if (!res.ok) {
			throw new Error(
				`Could not fetch the LUT from ${lut.url} (${res.status})`,
			);
		}
		text = await res.text();
	}
	if (!text) {
		throw new Error(
			"lut needs either `cube` (the text of a .cube file) or `url` pointing at one.",
		);
	}

	return parseLutText(text, num(lut.intensity, 1));
}

/**
 * Add, adjust or remove masks on a clip.
 *
 * Masks live in `MaskEngine`, not on the clip, and the engine's edit listener
 * records undo entries for every mutation, so no snapshotting is needed here.
 */
export async function editorSetMask(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const op = requireStr(args.op, "op", "editor_set_mask");

	const { useEngineStore } = await import("../stores/engine-store");
	const engine = await useEngineStore.getState().getMaskEngine();
	// The engine is constructed at a default 1920x1080; a mask's 0..1 path is
	// rasterized against these dimensions, so a mismatched canvas shifts the mask.
	const { width, height } = store.getState().project.settings;
	engine.resize(width, height);

	const describe = (mask: Mask) => ({
		id: mask.id,
		clipId: mask.clipId,
		type: mask.type,
		feathering: mask.feathering,
		expansion: mask.expansion,
		opacity: mask.opacity,
		inverted: mask.inverted,
		pointCount: mask.path.points.length,
		keyframeCount: mask.keyframes.length,
	});

	switch (op) {
		case "add": {
			const clipId = requireStr(args.clipId, "clipId", "add");
			await requireClipTrack(store, clipId);
			const shape = str(args.shape, "rectangle");

			let mask: Mask;
			if (shape === "polygon") {
				const points = parseMaskPoints(args.points);
				if (points.length < 3) {
					throw new Error("A polygon mask needs at least 3 points.");
				}
				mask = engine.createShapeMask(clipId, { type: "polygon", points });
			} else if (shape === "ellipse") {
				mask = engine.createShapeMask(clipId, {
					type: "ellipse",
					cx: clamp01(args.cx, 0.5),
					cy: clamp01(args.cy, 0.5),
					rx: clamp01(args.rx, 0.25),
					ry: clamp01(args.ry, 0.25),
				});
			} else if (shape === "rectangle") {
				mask = engine.createShapeMask(clipId, {
					type: "rectangle",
					x: clamp01(args.x, 0.25),
					y: clamp01(args.y, 0.25),
					width: clamp01(args.width, 0.5),
					height: clamp01(args.height, 0.5),
					...(typeof args.cornerRadius === "number"
						? { cornerRadius: clamp01(args.cornerRadius, 0) }
						: {}),
				});
			} else if (shape === "freehand") {
				const points = parseMaskPoints(args.points);
				if (points.length < 3) {
					throw new Error("A freehand mask needs at least 3 points.");
				}
				mask = engine.createDrawnMask(clipId, { points, closed: true });
			} else {
				throw new Error(
					`Unknown shape "${shape}". Supported: rectangle, ellipse, polygon, freehand.`,
				);
			}

			// Apply any properties passed alongside the shape, so one call can add a
			// feathered, inverted mask rather than needing three.
			applyMaskProps(engine, mask.id, args);

			return {
				ok: true,
				op,
				clipId,
				maskId: mask.id,
				mask: describe(engine.getMask(mask.id) ?? mask),
			};
		}

		case "update": {
			const maskId = requireStr(args.maskId, "maskId", "update");
			if (!engine.getMask(maskId)) {
				throw new Error(
					`No mask "${maskId}". Call editor_set_mask with op "list".`,
				);
			}
			if (args.points !== undefined) {
				const points = parseMaskPoints(args.points);
				if (points.length < 3)
					throw new Error("A mask path needs at least 3 points.");
				engine.updateMaskPath(maskId, { points, closed: true });
			}
			const changed = applyMaskProps(engine, maskId, args);
			if (!changed && args.points === undefined) {
				throw new Error(
					"editor_set_mask update needs at least one of: points, feathering, expansion, opacity, inverted.",
				);
			}
			const mask = engine.getMask(maskId);
			return { ok: true, op, maskId, mask: mask ? describe(mask) : null };
		}

		case "delete": {
			const maskId = requireStr(args.maskId, "maskId", "delete");
			if (!engine.getMask(maskId)) {
				throw new Error(`No mask "${maskId}".`);
			}
			engine.deleteMask(maskId);
			return { ok: true, op, maskId };
		}

		case "clear": {
			const clipId = requireStr(args.clipId, "clipId", "clear");
			const removed = engine.getMasksForClip(clipId).length;
			engine.deleteMasksForClip(clipId);
			return { ok: true, op, clipId, removed };
		}

		case "list": {
			const clipId = str(args.clipId);
			const masks = clipId
				? engine.getMasksForClip(clipId)
				: engine.getAllMasks();
			return {
				ok: true,
				op,
				clipId: clipId || undefined,
				masks: masks.map(describe),
			};
		}

		default:
			throw new Error(
				`Unknown op "${op}" for editor_set_mask. Supported: add, update, delete, clear, list.`,
			);
	}
}

/** Apply the shared mask properties present in `args`. Returns whether any did. */
function applyMaskProps(
	engine: MaskEngine,
	maskId: string,
	args: Record<string, unknown>,
): boolean {
	let changed = false;
	// Clamped to the ranges the Inspector's sliders allow. Feathering and expansion
	// are pixel radii the engine blurs and dilates by, so an unbounded value is a
	// multi-second stall on a 1080p frame rather than a stronger effect.
	if (typeof args.feathering === "number") {
		engine.setFeathering(maskId, Math.max(0, Math.min(100, args.feathering)));
		changed = true;
	}
	if (typeof args.expansion === "number") {
		engine.setExpansion(maskId, Math.max(-100, Math.min(100, args.expansion)));
		changed = true;
	}
	if (typeof args.opacity === "number") {
		engine.setOpacity(maskId, clamp01(args.opacity, 1));
		changed = true;
	}
	if (typeof args.inverted === "boolean") {
		engine.setInverted(maskId, args.inverted);
		changed = true;
	}
	return changed;
}

/**
 * Crop a clip, either to explicit bounds or by running auto-reframe.
 *
 * Auto-reframe is the slow path: it decodes and analyses the clip's frames for
 * faces, so it reports progress and can hand off to job polling.
 */
export async function editorSetCrop(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const clipId = requireStr(args.clipId, "clipId", "editor_set_crop");
	await requireClipTrack(store, clipId);

	if (args.reset === true) {
		// `undefined` removes the crop; `{0,0,1,1}` would leave a redundant full-frame
		// crop on the clip that later code still has to reason about.
		store.getState().updateClipTransform(clipId, { crop: undefined });
		commitPendingClipHistory();
		return { ok: true, clipId, reset: true };
	}

	if (args.autoReframe === true) {
		return editorAutoReframe(store, clipId, args, report);
	}

	const crop = {
		x: clamp01(args.x, 0),
		y: clamp01(args.y, 0),
		width: clamp01(args.width, 1),
		height: clamp01(args.height, 1),
	};
	if (crop.width <= 0 || crop.height <= 0) {
		throw new Error("crop width and height must be greater than 0");
	}
	if (crop.x + crop.width > 1.0001 || crop.y + crop.height > 1.0001) {
		throw new Error(
			`The crop rect runs past the frame: x+width=${(crop.x + crop.width).toFixed(3)}, y+height=${(crop.y + crop.height).toFixed(3)}. All four values are fractions of the source frame, so both sums must be <= 1.`,
		);
	}

	const patch: Record<string, unknown> = { crop };
	if (args.fillMode !== undefined) {
		patch.cropFillMode = requireOneOf(
			args.fillMode,
			["blur", "black"],
			"fillMode",
			"editor_set_crop",
		);
	}

	if (
		!store.getState().updateClipTransform(clipId, patch as Partial<Transform>)
	) {
		throw new Error(`Could not crop clip ${clipId} — its track may be locked.`);
	}
	commitPendingClipHistory();

	return { ok: true, clipId, crop, fillMode: patch.cropFillMode ?? null };
}

/**
 * Run auto-reframe over a clip and write the result as animated crop keyframes.
 *
 * Reuses the same engine and apply path as the Inspector's Auto Reframe panel, so
 * an agent gets the identical result a human would.
 */
async function editorAutoReframe(
	store: ProjectStore,
	clipId: string,
	args: Record<string, unknown>,
	report: Report,
) {
	const clip = store
		.getState()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) throw new Error(`No clip "${clipId}" on the timeline.`);

	const media = store
		.getState()
		.project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
	if (!media) {
		throw new Error(
			`Clip ${clipId} has no media to analyse (mediaId ${clip.mediaId ?? "none"}).`,
		);
	}
	if (media.type !== "video") {
		throw new Error(
			`Auto-reframe needs a video clip; ${clipId} is ${media.type}. Pass explicit x/y/width/height instead.`,
		);
	}

	report({
		phase: "prepare",
		message: "Loading auto-reframe models",
		progress: 5,
	});
	const [
		{ initializeAutoReframeEngine, resolveAutoQuality },
		{ applyReframeToClip },
	] = await Promise.all([
		import("@actioneditor/core"),
		import("@/lib/editor/automation"),
	]);

	const engine = initializeAutoReframeEngine();
	if (!engine.isInitialized()) {
		await engine.initialize((progress, message) => {
			report({
				phase: "models",
				message,
				// Model load occupies the first fifth of the reported range.
				progress: 5 + Math.round(progress * 15),
			});
		});
	}

	// Prefer the remote URL; fall back to the hydrated blob. Unlike the Inspector,
	// there's no "just resize the canvas" fallback here — silently resizing the
	// project instead of reframing would look like success to the caller.
	const url =
		media.originalUrl || (media.blob ? URL.createObjectURL(media.blob) : "");
	if (!url) {
		throw new Error(
			`Media ${media.id} has neither a URL nor a loaded blob to analyse. Hydrate the project's media first, or pass explicit x/y/width/height.`,
		);
	}
	const createdObjectUrl = !media.originalUrl;

	const video = document.createElement("video");
	video.crossOrigin = "anonymous";
	video.preload = "auto";
	video.muted = true;
	video.src = url;

	const ratio =
		args.ratio === undefined
			? "9:16"
			: requireOneOf(
					args.ratio,
					["9:16", "1:1", "16:9", "4:5", "4:3"],
					"ratio",
					"editor_set_crop",
				);
	try {
		await withTimeout(
			new Promise<void>((resolve, reject) => {
				video.onloadeddata = () => resolve();
				video.onerror = () =>
					reject(new Error(`Could not load video for ${media.id}`));
			}),
			VIDEO_LOAD_TIMEOUT_MS,
			// A remote URL that never responds would otherwise leave the MCP job
			// polling forever with no way to tell a slow decode from a dead one.
			`Timed out after ${VIDEO_LOAD_TIMEOUT_MS / 1000}s loading video for ${media.id}. Check that the media URL is reachable, or pass explicit x/y/width/height.`,
		);

		report({
			phase: "analyze",
			message: `Analysing ${clipId} for ${ratio}`,
			progress: 25,
		});
		const result = await engine.analyzeClipFromVideo(
			video,
			{
				targetRatio: ratio as never,
				// Clamped, not just defaulted: these feed a smoothing filter, and a
				// smoothing of 50 doesn't mean "very smooth", it means a broken track.
				trackingSpeed: clamp01(args.trackingSpeed, 0.5),
				smoothing: clamp01(args.smoothing, 0.7),
				padding: clamp01(args.padding, 0.1),
				centerBias: clamp01(args.centerBias, 0.3),
				followSubject: args.followSubject !== false,
				quality: resolveAutoQuality(video.videoWidth, video.videoHeight),
			} as never,
			(progress, message) => {
				report({
					phase: "analyze",
					message,
					progress: 25 + Math.round(progress * 70),
				});
			},
			{ startTime: clip.inPoint, endTime: clip.outPoint },
		);

		if (!result.success) {
			throw new Error(
				result.message ||
					"Auto-reframe analysis failed. Pass explicit x/y/width/height to crop manually.",
			);
		}

		await applyReframeToClip({
			clipId,
			reframeResult: result,
			sourceWidth: video.videoWidth,
			sourceHeight: video.videoHeight,
			targetRatio: ratio as never,
			expandedFillMode:
				typeof args.fillMode === "string"
					? (args.fillMode as "blur" | "black")
					: undefined,
		});
		commitPendingClipHistory();

		return {
			ok: true,
			clipId,
			autoReframe: true,
			ratio,
			keyframeCount: result.keyframes?.length ?? 0,
			// Surfaced because a jittery track usually wants more smoothing, and the
			// caller can't see the result to judge it.
			jittery: result.jittery ?? false,
			jitterScore: result.jitterScore ?? null,
		};
	} finally {
		if (createdObjectUrl) URL.revokeObjectURL(url);
		video.src = "";
		video.remove();
	}
}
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

	// ── level and pan ─────────────────────────────────────────────────────────
	if (args.volume !== undefined) {
		// 0..4 rather than 0..1: the fader allows up to about +12dB, matching the
		// mixer's range, and clamping to 1 would silently cap a deliberate boost.
		const volume = Math.max(
			0,
			Math.min(4, requireNum(args.volume, "volume", "editor_set_audio")),
		);
		if (!s().setClipVolume(clipId, volume)) {
			throw new Error(
				`Could not set the volume on ${clipId} — its track may be locked.`,
			);
		}
		applied.push("volume");
	}

	if (args.pan !== undefined) {
		const pan = Math.max(
			-1,
			Math.min(1, requireNum(args.pan, "pan", "editor_set_audio")),
		);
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
	if (args.effects !== undefined) {
		if (!Array.isArray(args.effects)) {
			throw new Error(
				"effects must be an array of { type, params?, enabled? }",
			);
		}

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

		for (const entry of args.effects as Array<Record<string, unknown>>) {
			const type = requireOneOf(
				entry?.type,
				CHAINED_AUDIO_EFFECT_TYPES,
				"effects[].type",
				"editor_set_audio",
			);
			const effect = {
				id: `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
				type,
				params: normalizeAudioEffectParams(type, entry.params),
				enabled: entry.enabled !== false,
			} as unknown as Effect;
			if (!s().addAudioEffect(clipId, effect)) {
				throw new Error(`Could not add the "${type}" effect to ${clipId}.`);
			}
		}
		applied.push(replace ? "effects (replaced)" : "effects (appended)");
	}

	// ── volume envelope ───────────────────────────────────────────────────────
	if (args.volumeAutomation !== undefined) {
		const raw = args.volumeAutomation;
		if (raw === null) {
			s().setClipVolumeAutomation(clipId, null);
			applied.push("volumeAutomation (cleared)");
		} else {
			const points = parseAutomationPoints(raw, clip.duration);
			if (!s().setClipVolumeAutomation(clipId, points)) {
				throw new Error(`Could not set the volume envelope on ${clipId}.`);
			}
			applied.push("volumeAutomation");
		}
	}

	// ── ducking ───────────────────────────────────────────────────────────────
	// Last, deliberately: ducking WRITES the volume envelope, so running it after
	// an explicit `volumeAutomation` in the same call means the more specific
	// request wins rather than the ordering being accidental.
	let ducking: unknown = null;
	if (args.ducking !== undefined) {
		ducking = await applyDuckingArg(store, clipId, args.ducking, report);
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

/**
 * editor_add_sound — the built-in music and SFX catalog.
 *
 * Two ops rather than one: the catalog is generated in the browser at runtime, so
 * an agent has no way to know an id exists. Without `list` the only usable call
 * would be a guess, which is why this is a discovery tool that also inserts.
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

	const { useEngineStore } = await import("../stores/engine-store");
	const engine = await useEngineStore.getState().getSoundLibraryEngine();
	// The catalog is synthesized on first use, so nothing is listable or
	// addable until that finishes.
	report({
		phase: "prepare",
		message: "Loading the sound catalog…",
		progress: 10,
	});
	await engine.ensureInitialized();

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

	if (op === "list") {
		const category =
			args.category === undefined
				? undefined
				: requireOneOf(args.category, SOUND_CATEGORIES, "category", "list");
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

	const soundId = requireStr(args.soundId, "soundId", "editor_add_sound add");
	const sound = engine.getSound(soundId);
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
	const blob = engine.getSoundBlob(soundId);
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

	const start = Math.max(0, num(args.start, 0));
	// The catalog's own duration, so a 0.5s whoosh does not become a 5s clip of
	// mostly silence.
	const duration = Math.max(0.1, num(args.duration, sound.duration));
	const volume =
		args.volume === undefined
			? undefined
			: Math.max(0, Math.min(4, num(args.volume, 1)));

	// A track, a clip, its timing and its level are one edit, so one undo step.
	const history = s().actionHistory;
	history.beginGroup(`Add ${sound.name}`);
	let trackId: string;
	let clipId: string;
	try {
		trackId = str(args.trackId) || (await addTrackAndGet(store, "audio", 0));
		clipId = await addClipAndGet(store, trackId, mediaId, start);
		setClipTiming(store, clipId, start, duration, 0);
		if (volume !== undefined) s().setClipVolume(clipId, volume);
	} finally {
		history.endGroup();
	}

	markMcpOwnsStore();
	bumpTimelineDuration(store, start + duration);
	report({ phase: "done", message: `${sound.name} added`, progress: 100 });
	return {
		ok: true,
		op,
		...describeSound(sound),
		mediaId,
		url,
		clipId,
		trackId,
		start,
		duration,
		...(volume === undefined ? {} : { volume }),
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

	// The engine needs an entry before keyframes or freezes can be added to it, and
	// its `originalDuration` is the clip's source span — what a ramp is measured
	// against, and what the effective duration is integrated over.
	engine.initializeClip(
		clipId,
		Math.max(0, clip.outPoint - clip.inPoint) || clip.duration,
	);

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
			// `sourceTime` and `startTime` are the same value here: the frame held is
			// the one that would have played at that point, which is what an agent
			// asking to "freeze at 2s" means.
			engine.createFreezeFrame(
				clipId,
				freeze.time,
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
		"../bridges/motion-tracking-bridge"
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
		bridge.removeAttachment(elementId);
		return { ok: true, op, elementId };
	}

	if (op === "attach") {
		const elementId = requireStr(
			args.elementId,
			"elementId",
			"editor_track_motion attach",
		);
		findClipOrThrow(store, elementId);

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

		bridge.applyTrackingToElement(trackId, elementId, {
			x: num(args.offsetX, 0),
			y: num(args.offsetY, 0),
		});
		bridge.setApplyScale(elementId, args.applyScale !== false);
		bridge.setApplyRotation(elementId, args.applyRotation !== false);

		// The attachment lives in the engine, so nudge modifiedAt to get it saved.
		const { project } = store.getState();
		store.setState({ project: { ...project, modifiedAt: Date.now() } });

		return {
			ok: true,
			op,
			trackId,
			elementId,
			offsetX: num(args.offsetX, 0),
			offsetY: num(args.offsetY, 0),
			applyScale: args.applyScale !== false,
			applyRotation: args.applyRotation !== false,
		};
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
		"../bridges/silence-cut-bridge"
	);
	const { getBeatSyncBridge } = await import("../bridges/beat-sync-bridge");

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

// ── content: shapes, captions I/O, markers, project settings ────────────────

/** The shape kinds `GraphicsEngine.renderShape` can draw. */
const SHAPE_TYPES = [
	"rectangle",
	"circle",
	"ellipse",
	"triangle",
	"arrow",
	"line",
	"polygon",
	"star",
] as const;

/**
 * Add a shape, or an emoji/sticker, to the timeline; or restyle an existing shape.
 *
 * Shapes are drawn into a square of `min(canvasW, canvasH) * 0.15` and sized by
 * their transform scale, so `size` here is expressed as a fraction of that square
 * — 1 is the default 15% of the canvas, 2 is 30%.
 *
 * Emoji take the SVG path rather than the sticker path. Sticker clips are
 * runtime-only: neither template converter direction knows about them, so a
 * sticker renders in the preview and then vanishes on save. The emoji is
 * rasterised and wrapped in an `<svg>`, which round-trips like any other vector.
 */
export async function editorAddShape(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = str(args.op) || "add";

	if (op === "restyle") {
		const clipId = requireStr(args.clipId, "clipId", "restyle");
		const existing = s().getShapeClip(clipId);
		if (!existing) {
			throw new Error(
				`No shape clip "${clipId}". editor_add_shape restyle only applies to shapes; use editor_set_text for text and editor_set_props for position and scale.`,
			);
		}
		const style = shapeStyleFromArgs(args, existing.style);
		const updated = s().updateShapeStyle(clipId, style);
		if (!updated) throw new Error("restyle failed");
		return {
			ok: true,
			op,
			clipId,
			shape: updated.shapeType,
			style: {
				fill: updated.style.fill?.color,
				stroke: updated.style.stroke?.color,
				strokeWidth: updated.style.stroke?.width,
				cornerRadius: updated.style.cornerRadius,
			},
		};
	}

	if (op !== "add") throw new Error(`Unknown op "${op}" for editor_add_shape`);

	const start = Math.max(0, num(args.start, 0));
	const duration = Math.max(0.1, num(args.duration, 5));
	const trackId =
		str(args.trackId) || (await addTrackAndGet(store, "graphics", 0));
	const x = clamp01(args.x, 0.5);
	const y = clamp01(args.y, 0.5);
	const opacity = clamp01(args.opacity, 1);
	const rotation = num(args.rotation, 0);

	const emoji = str(args.emoji);
	if (emoji) {
		// Sized as a fraction of canvas width, matching editor_add_svg's `scale`.
		const { stickerLibrary } = await import("@actioneditor/core");
		const { stickerAsSvg } = await import("../stores/graphics-sideband");
		const dataUrl = stickerLibrary.emojiToDataUrl(emoji);
		if (!dataUrl.startsWith("data:image/")) {
			throw new Error(
				"Could not rasterise the emoji — the editor tab may not be visible. Retry with the editor in the foreground.",
			);
		}
		const svgResult = await editorAddSvg({
			svg: stickerAsSvg({ imageUrl: dataUrl }),
			start,
			duration,
			trackId,
			x,
			y,
			scale: num(args.scale, 0.15),
			animation: str(args.animation) || undefined,
		});
		return { ...svgResult, op, emoji };
	}

	const shape = requireOneOf(
		args.shape,
		SHAPE_TYPES,
		"shape",
		"editor_add_shape",
	);

	const clip = s().createShapeClip(
		trackId,
		start,
		shape,
		duration,
		shapeStyleFromArgs(args),
	);
	if (!clip) {
		throw new Error(
			"Failed to create the shape — the graphics engine is not ready. Call editor_begin first.",
		);
	}

	// Size and place it. `size` is a multiple of the shape's own 15%-of-canvas
	// base square, which is what the renderer and the save side-band agree on.
	const size = Math.max(0.01, num(args.size, 1));
	s().updateShapeTransform(clip.id, {
		position: { x, y },
		scale: { x: num(args.sizeX, size), y: num(args.sizeY, size) },
		rotation,
		opacity,
	});
	// updateShapeTransform only touches the runtime clip; carry the geometry into
	// the side-band the template writer reads.
	syncGraphicsSideband(store, clip.id, "shape");
	bumpTimelineDuration(store, start + duration);

	return {
		ok: true,
		op,
		clipId: clip.id,
		trackId,
		shape,
		start,
		duration,
		size,
	};
}

/**
 * A 3D viewport on the canvas: the rectangle a Three.js world is drawn into,
 * plus the camera framing it.
 *
 * The viewport is 2D placement, in fractions of the canvas — it is not the size
 * of the world. The world is measured in metres, and how much of it you see is
 * the camera's business.
 */
export async function editorAddScene3d(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const { sceneEngine } = await import("@actioneditor/core");
	const op = str(args.op) || "add";

	if (op === "list") {
		return {
			ok: true,
			op,
			scenes: sceneEngine.getAllSceneClips().map((scene) => ({
				sceneId: scene.id,
				trackId: scene.trackId,
				name: scene.name,
				start: scene.startTime,
				duration: scene.duration,
				camera: scene.camera,
				lights: scene.lights,
				objectCount: sceneEngine.getObjectsForScene(scene.id).length,
			})),
		};
	}

	if (op === "remove") {
		const sceneId = requireStr(args.sceneId, "sceneId", "remove");
		if (!s().deleteSceneClip(sceneId)) {
			throw new Error(`No 3D scene "${sceneId}".`);
		}
		return { ok: true, op, sceneId };
	}

	const isUpdate = op === "update";
	if (!isUpdate && op !== "add") {
		throw new Error(`Unknown op "${op}" for editor_add_scene3d`);
	}

	/**
	 * A follow overrides where the camera aims, so it is only worth binding to
	 * something that exists — a typo'd clip id would otherwise read as a camera
	 * that silently ignores its own keyframes.
	 */
	const unbindFollow = str(args.followClipId) === "none";

	const followFromArgs = (
		base: SceneClip["camera"],
		position: { x: number; y: number; z: number },
	): SceneClip["camera"]["follow"] | undefined => {
		const clipId = str(args.followClipId);
		if (unbindFollow) return undefined;
		if (!clipId) return base.follow;

		const target = sceneEngine.getObjectClip(clipId);
		if (!target) {
			throw new Error(
				`followClipId "${clipId}" is not a 3D object. Use editor_add_object3d with op:"list" to see the objects in this scene, or pass followClipId:"none" to unbind.`,
			);
		}

		const mode = str(args.followMode) === "track" ? "track" : "aim";
		const explicit =
			args.followOffsetX !== undefined ||
			args.followOffsetY !== undefined ||
			args.followOffsetZ !== undefined;

		// A ride-along with no offset given keeps the framing the camera already
		// has, by freezing the gap between it and the target as it stands now.
		const start = target.transform.position;
		const offset =
			mode === "track"
				? {
						x: num(args.followOffsetX, explicit ? 0 : position.x - start.x),
						y: num(args.followOffsetY, explicit ? 0 : position.y - start.y),
						z: num(args.followOffsetZ, explicit ? 0 : position.z - start.z),
					}
				: undefined;

		return {
			clipId,
			mode,
			...(offset ? { offset } : {}),
			...(args.aimHeight !== undefined
				? { aimHeight: clamp01(args.aimHeight, 0.9) }
				: base.follow?.aimHeight !== undefined
					? { aimHeight: base.follow.aimHeight }
					: {}),
		};
	};

	const cameraFromArgs = (base: SceneClip["camera"]): SceneClip["camera"] => {
		const position = {
			x: num(args.cameraX, base.position.x),
			y: num(args.cameraY, base.position.y),
			z: num(args.cameraZ, base.position.z),
		};
		const follow = followFromArgs(base, position);
		const camera: {
			-readonly [K in keyof SceneClip["camera"]]: SceneClip["camera"][K];
		} = {
			...base,
			position,
			pointOfInterest: {
				x: num(args.lookAtX, base.pointOfInterest.x),
				y: num(args.lookAtY, base.pointOfInterest.y),
				z: num(args.lookAtZ, base.pointOfInterest.z),
			},
			fov: Math.max(1, num(args.fov, base.fov)),
		};
		// Assigned rather than spread: `...base` already carries any existing
		// follow, so unbinding has to remove the key, not decline to add it.
		if (follow) camera.follow = follow;
		else delete camera.follow;
		return camera;
	};

	const lightsFromArgs = (base: SceneClip["lights"]): SceneClip["lights"] => ({
		...base,
		ambient: Math.max(0, num(args.ambient, base.ambient)),
		directional: {
			...base.directional,
			color: str(args.lightColor) || base.directional.color,
			intensity: Math.max(
				0,
				num(args.lightIntensity, base.directional.intensity),
			),
			position: {
				x: num(args.lightX, base.directional.position.x),
				y: num(args.lightY, base.directional.position.y),
				z: num(args.lightZ, base.directional.position.z),
			},
		},
	});

	if (isUpdate) {
		const sceneId = requireStr(args.sceneId, "sceneId", "update");
		const existing = sceneEngine.getSceneClip(sceneId);
		if (!existing) throw new Error(`No 3D scene "${sceneId}".`);

		const background = str(args.background);
		const updated = s().updateSceneClip(sceneId, {
			startTime: num(args.start, existing.startTime),
			duration: Math.max(0.1, num(args.duration, existing.duration)),
			camera: cameraFromArgs(existing.camera),
			lights: lightsFromArgs(existing.lights),
			viewport: {
				...existing.viewport,
				position: {
					x: clamp01(args.x, existing.viewport.position.x),
					y: clamp01(args.y, existing.viewport.position.y),
				},
				scale: {
					x: Math.max(0.01, num(args.width, existing.viewport.scale.x)),
					y: Math.max(0.01, num(args.height, existing.viewport.scale.y)),
				},
				opacity: clamp01(args.opacity, existing.viewport.opacity),
			},
			...(background
				? {
						background:
							background === "transparent"
								? ("transparent" as const)
								: { color: background },
					}
				: {}),
		});
		if (!updated) throw new Error("update failed");
		return {
			ok: true,
			op,
			sceneId,
			camera: updated.camera,
			lights: updated.lights,
			viewport: updated.viewport,
		};
	}

	const trackId =
		str(args.trackId) || (await addTrackAndGet(store, "scene3d", 0));
	const start = Math.max(0, num(args.start, 0));
	const duration = Math.max(0.1, num(args.duration, 10));
	const background = str(args.background);

	const clip = s().createSceneClip(trackId, {
		startTime: start,
		duration,
		name: str(args.name) || undefined,
		camera: cameraFromArgs(DEFAULT_SCENE_CAMERA),
		lights: lightsFromArgs(DEFAULT_SCENE_LIGHTS),
		viewport: {
			...DEFAULT_SCENE_VIEWPORT,
			position: { x: clamp01(args.x, 0.5), y: clamp01(args.y, 0.5) },
			scale: {
				x: Math.max(0.01, num(args.width, 1)),
				y: Math.max(0.01, num(args.height, 1)),
			},
			opacity: clamp01(args.opacity, 1),
		},
		...(background && background !== "transparent"
			? { background: { color: background } }
			: {}),
	});
	if (!clip) throw new Error("Failed to create the 3D scene");

	bumpTimelineDuration(store, start + duration);
	return {
		ok: true,
		op,
		sceneId: clip.id,
		trackId,
		start,
		duration,
		camera: clip.camera,
		lights: clip.lights,
		viewport: clip.viewport,
		nextStep:
			"Add objects with editor_add_object3d, passing this sceneId. Positions are metres with the ground at y = 0; a person is about 1.7 m tall. To keep the camera on someone who moves, come back with op:'update' and followClipId once the object exists.",
	};
}

/**
 * A mesh inside a scene: a primitive, a GLB from the media library, or a rigged
 * avatar.
 *
 * Everything is metres. `boundsMeters` in the result is the object's measured
 * size once the asset has loaded, which is the only way to catch a model
 * authored in centimetres before it renders as a speck.
 */
export async function editorAddObject3d(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const { sceneEngine, SceneEngine } = await import("@actioneditor/core");
	const op = str(args.op) || "add";

	if (op === "list") {
		return {
			ok: true,
			op,
			objects: sceneEngine.getAllObjectClips().map((object) => ({
				clipId: object.id,
				trackId: object.trackId,
				sceneId: object.sceneId,
				name: object.name,
				start: object.startTime,
				duration: object.duration,
				source: object.source,
				transform: object.transform,
				boundsMeters: object.boundsMeters,
				rigging: object.rigging,
				lookAt: object.lookAt,
				attachTo: object.attachTo,
				actions: object.actions,
				materials: object.materials,
				nodes: object.nodes,
				meshNames: object.meshNames,
			})),
			nextStep:
				"rigging.actions lists the verbs each character can be asked for with op:'action', and nodes/meshNames list the parts of an imported model — pull one out with node:, hide one with hideNodes:, or paint one with targetMesh:. All three are filled in once the asset loads, so an empty list means render a preview frame and read it again.",
		};
	}

	if (op === "remove") {
		const clipId = requireStr(args.clipId, "clipId", "remove");
		if (!s().deleteObject3DClip(clipId)) {
			throw new Error(`No 3D object "${clipId}".`);
		}
		return { ok: true, op, clipId };
	}

	if (op === "speech") {
		const clipId = requireStr(args.clipId, "clipId", "speech");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);
		if (existing.source.kind !== "avatar") {
			throw new Error(
				`"${clipId}" was added as kind:"${existing.source.kind}" and has no mouth to drive. Re-add it with kind:"avatar".`,
			);
		}
		if (existing.rigging && existing.rigging.lipSync === "none") {
			throw new Error(
				`"${clipId}" loaded with no VRM expressions and no mappable morph targets, so it cannot lip-sync. Use a .vrm, or a GLB whose mesh has aa/ih/ou/ee/oh morphs.`,
			);
		}

		const mediaId = str(args.mediaId);
		const url = str(args.audioUrl);
		if (!mediaId && !url) {
			throw new Error(
				"speech needs mediaId (an audio item in the library) or audioUrl. To capture a real voice, mint a recording link with account_record_link first.",
			);
		}

		let bytes: ArrayBuffer;
		if (mediaId) {
			const item = s().getMediaItem(mediaId);
			if (!item) throw new Error(`No media "${mediaId}".`);
			if (item.type !== "audio" && item.type !== "video") {
				throw new Error(
					`"${mediaId}" is ${item.type}, which carries no speech.`,
				);
			}
			if (item.blob) {
				bytes = await item.blob.arrayBuffer();
			} else if (item.originalUrl) {
				const response = await withTimeout(
					fetch(item.originalUrl),
					60_000,
					`Timed out fetching ${item.originalUrl}`,
				);
				if (!response.ok) {
					throw new Error(`Fetch failed for "${mediaId}": ${response.status}`);
				}
				bytes = await response.arrayBuffer();
			} else {
				throw new Error(
					`"${mediaId}" has no local audio to analyse. Call editor_begin so the media is hydrated.`,
				);
			}
		} else {
			const response = await withTimeout(
				fetch(url),
				60_000,
				`Timed out fetching ${url}`,
			);
			if (!response.ok)
				throw new Error(`Fetch failed for ${url}: ${response.status}`);
			bytes = await response.arrayBuffer();
		}

		const audio = new AudioContext();
		let decoded: AudioBuffer;
		try {
			decoded = await audio.decodeAudioData(bytes.slice(0));
		} finally {
			void audio.close();
		}

		const start = Math.max(0, num(args.start, existing.startTime));
		const channels: Float32Array[] = [];
		for (let i = 0; i < decoded.numberOfChannels; i++) {
			channels.push(decoded.getChannelData(i));
		}
		const visemes = visemesFromAudio(toMono(channels), decoded.sampleRate, {
			offset: start,
			...(typeof args.intensity === "number"
				? { intensity: args.intensity }
				: {}),
		});

		const updated = sceneEngine.addSpeechTurn(clipId, {
			id: `speech-${Date.now().toString(36)}`,
			start,
			duration: decoded.duration,
			visemes,
		});
		if (!updated) throw new Error("Could not attach the speech turn");
		// The engine owns speech, so tell the store to pick the change up for
		// autosave and undo rather than leaving it only in memory.
		s().updateObject3DClip(clipId, { source: updated.source });

		bumpTimelineDuration(store, start + decoded.duration);
		return {
			ok: true,
			op,
			clipId,
			start,
			duration: Number(decoded.duration.toFixed(3)),
			visemes: visemes.length,
			nextStep:
				"The mouth now moves but nothing plays: add the same audio to an audio track starting at the same time with editor_add_media, or the character mimes. Shapes are inferred from the waveform, so they read as speech in a mid or wide shot but are approximate in a tight close-up.",
		};
	}

	if (op === "take") {
		const clipId = requireStr(args.clipId, "clipId", "take");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);

		const raw = Array.isArray(args.path) ? args.path : [];
		if (raw.length < 2) {
			throw new Error(
				'take needs path[] with at least 2 points, each { x, z, y?, t? } in metres. Give a "t" on the points that have to hit a beat and the gait will pace the rest.',
			);
		}
		const waypoints = raw.map((point, i) => {
			const record = point as Record<string, unknown>;
			if (typeof record.x !== "number" || typeof record.z !== "number") {
				throw new Error(`path[${i}] needs numeric x and z (metres).`);
			}
			return {
				x: record.x,
				z: record.z,
				...(typeof record.y === "number" ? { y: record.y } : {}),
				...(typeof record.t === "number" ? { t: record.t } : {}),
			};
		});

		const gait = str(args.gait) || "walk";
		const available = existing.rigging?.actions ?? [];
		if (available.length > 0 && !available.includes(gait)) {
			throw new Error(
				`"${gait}" is not a cycle this rig has. It has: ${available.join(", ")}.`,
			);
		}

		const samples = sampleAlongPath(waypoints, {
			gait,
			startTime: num(args.start, existing.startTime),
			faceTravel: args.faceTravel !== false,
			...(typeof args.rotationY === "number"
				? { rotationY: args.rotationY }
				: {}),
		});
		const take = takeToClipData(samples, {
			...(typeof args.tolerance === "number"
				? { positionTolerance: Math.max(0.001, args.tolerance) }
				: {}),
			idPrefix: `take-${Date.now().toString(36)}`,
		});

		// A route replaces the previous one by default. Merging two paths on the
		// same character would interleave their keys and send them somewhere
		// neither route went.
		const keep = args.replace === false;
		const updated = s().updateObject3DClip(clipId, {
			keyframes: (keep
				? [...existing.keyframes, ...take.keyframes]
				: take.keyframes) as never,
			actions: keep
				? [...(existing.actions ?? []), ...take.actions]
				: take.actions,
		});
		if (!updated) throw new Error("Could not write the take");

		const last = samples[samples.length - 1];
		bumpTimelineDuration(store, last.t);
		return {
			ok: true,
			op,
			clipId,
			keyframes: take.keyframes.length,
			actions: take.actions.map((action) => ({
				clipName: action.clipName,
				start: Number(action.start.toFixed(3)),
				duration: Number((action.duration ?? 0).toFixed(3)),
			})),
			sampled: take.sampleCount,
			start: samples[0].t,
			end: last.t,
			duration: Number((last.t - samples[0].t).toFixed(3)),
			nextStep:
				"The route is position keyframes plus matching leg cycles, so do not also give this character a walk action with toX/toZ — the two would drive it from different places. To keep the camera on it, pass followClipId to editor_add_scene3d.",
		};
	}

	if (op === "action") {
		const clipId = requireStr(args.clipId, "clipId", "action");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);

		const name = requireStr(args.action, "action", "action");
		const available = existing.rigging?.actions ?? [];
		const clipNames = existing.rigging?.clipNames ?? [];
		// Rigging is filled in once the asset has loaded, so an empty list means
		// "not measured yet", not "cannot move" — only reject a known miss.
		if (
			available.length + clipNames.length > 0 &&
			!available.includes(name) &&
			!clipNames.some((clip) => clip.toLowerCase() === name.toLowerCase())
		) {
			throw new Error(
				`"${name}" is not something this rig can do. It has: ${[...available, ...clipNames].join(", ")}.`,
			);
		}

		const from = existing.transform.position;
		const hasPath =
			typeof args.toX === "number" || typeof args.toZ === "number";
		const to = hasPath
			? { x: num(args.toX, from.x), z: num(args.toZ, from.z) }
			: undefined;
		const distance = to ? Math.hypot(to.x - from.x, to.z - from.z) : 0;
		// An in-place walk cycle covers no ground on its own, so when a
		// destination is given the duration follows from a plausible gait
		// rather than from a number the agent has to invent.
		const duration =
			typeof args.duration === "number"
				? Math.max(0.1, args.duration)
				: to && distance > 0
					? SceneEngine.gaitDuration(name, distance)
					: undefined;

		const updated = s().addObject3DAction(clipId, {
			id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
			clipName: name,
			start: Math.max(0, num(args.start, existing.startTime)),
			duration,
			// A locomotion cycle has to repeat to cover ground, and an
			// open-ended action has nothing to stop it; a timed one-shot like a
			// wave plays once and holds.
			loop:
				typeof args.loop === "boolean"
					? args.loop
					: to !== undefined || duration === undefined,
			...(to ? { from: { x: from.x, z: from.z }, to } : {}),
		});
		if (!updated) throw new Error("Could not queue the action");

		bumpTimelineDuration(store, updated.startTime + updated.duration);
		return {
			ok: true,
			op,
			clipId,
			action: name,
			duration,
			actions: updated.actions,
			nextStep: to
				? "The walk cycle is in place and the root slides along the path, so check the pace with editor_render_preview at a couple of times."
				: "Render a frame inside the action's window with editor_render_preview — a rig without a matching clip keeps standing rather than erroring.",
		};
	}

	const isUpdate = op === "update";
	if (!isUpdate && op !== "add") {
		throw new Error(`Unknown op "${op}" for editor_add_object3d`);
	}

	const transformFromArgs = (
		base: Object3DClip["transform"],
	): Object3DClip["transform"] => {
		const scale = num(args.scale, Number.NaN);
		const uniform = Number.isFinite(scale) ? scale : undefined;
		return {
			...base,
			position: {
				x: num(args.x, base.position.x),
				y: num(args.y, base.position.y),
				z: num(args.z, base.position.z),
			},
			rotation: {
				x: num(args.rotationX, base.rotation.x),
				y: num(args.rotationY, base.rotation.y),
				z: num(args.rotationZ, base.rotation.z),
			},
			scale: {
				x: num(args.scaleX, uniform ?? base.scale.x),
				y: num(args.scaleY, uniform ?? base.scale.y),
				z: num(args.scaleZ, uniform ?? base.scale.z),
			},
			opacity: clamp01(args.opacity, base.opacity),
		};
	};

	/**
	 * One surface edit per call, merged into the clip's list by which mesh it
	 * targets — so painting the water and then the trees leaves both, while
	 * painting the water twice replaces rather than stacks.
	 *
	 * `color` on a primitive stays a property of the shape itself; on a model
	 * it can only be an override, since the file supplies the material.
	 */
	const materialsFromArgs = (
		existing: Object3DClip,
	): Object3DClip["materials"] | undefined => {
		const textureUrl = str(args.textureUrl);
		const textureMediaId = str(args.textureMediaId);
		const target = str(args.targetMesh);
		const isPrimitive = existing.source.kind === "primitive";
		const color = str(args.color);

		const texture: ObjectTexture | undefined =
			textureUrl || textureMediaId
				? {
						...(textureMediaId ? { mediaId: textureMediaId } : {}),
						...(textureUrl ? { url: textureUrl } : {}),
						...(args.textureRepeat !== undefined
							? {
									repeat: {
										x: num(args.textureRepeat, 1),
										y: num(args.textureRepeat, 1),
									},
								}
							: {}),
						...(args.scrollX !== undefined || args.scrollY !== undefined
							? { scroll: { x: num(args.scrollX, 0), y: num(args.scrollY, 0) } }
							: {}),
						...(typeof args.textureLoop === "boolean"
							? { loop: args.textureLoop }
							: {}),
						...(args.textureOffset !== undefined
							? { offset: num(args.textureOffset, 0) }
							: {}),
					}
				: undefined;

		const override: MaterialOverride = {
			...(target ? { target } : {}),
			...(color && !isPrimitive ? { color } : {}),
			...(args.roughness !== undefined
				? { roughness: num(args.roughness, 0.6) }
				: {}),
			...(args.metalness !== undefined
				? { metalness: num(args.metalness, 0) }
				: {}),
			...(str(args.emissive) ? { emissive: str(args.emissive) } : {}),
			...(args.emissiveIntensity !== undefined
				? { emissiveIntensity: num(args.emissiveIntensity, 1) }
				: {}),
			...(texture ? { texture } : {}),
		};

		// `target` alone says which mesh, not what to do to it.
		const keys = Object.keys(override).filter((k) => k !== "target");
		if (keys.length === 0) return undefined;

		if (
			texture &&
			!target &&
			existing.meshNames &&
			existing.meshNames.length > 4
		) {
			throw new Error(
				`This model has ${existing.meshNames.length} meshes, so an untargeted texture would paint all of them. Pass targetMesh — it has: ${existing.meshNames.slice(0, 20).join(", ")}.`,
			);
		}

		const kept = (existing.materials ?? []).filter(
			(m) => (m.target ?? "") !== (override.target ?? ""),
		);
		return [...kept, override];
	};

	// "camera" / "none" / another object's clipId, so an agent can say who a
	// character is talking to without knowing the shape of the union.
	const lookAtFromArgs = (): Object3DClip["lookAt"] | undefined => {
		const raw = str(args.lookAt);
		if (!raw) return undefined;
		if (raw === "camera" || raw === "none") return raw;
		if (!sceneEngine.getObjectClip(raw)) {
			throw new Error(
				`lookAt "${raw}" is neither "camera", "none", nor the clipId of another 3D object.`,
			);
		}
		return { clipId: raw };
	};

	const attachToFromArgs = (
		existing?: Object3DClip["attachTo"],
	): Object3DClip["attachTo"] | null | undefined => {
		const raw = str(args.attachClipId);
		const boneArg = str(args.attachBone);
		if (!raw && !boneArg && args.attachClipId == null) return undefined;
		if (raw === "none" || raw === "") return null;
		const clipId = raw || existing?.clipId;
		if (!clipId) {
			throw new Error(
				'attachClipId is the clipId of the character whose hand should hold this object, or "none" to detach.',
			);
		}
		if (!sceneEngine.getObjectClip(clipId)) {
			throw new Error(
				`attachClipId "${clipId}" is not the clipId of another 3D object.`,
			);
		}
		if (str(args.clipId) && clipId === str(args.clipId)) {
			throw new Error("A 3D object cannot attach to itself.");
		}
		const bone = boneArg || existing?.bone;
		return { clipId, ...(bone ? { bone } : {}) };
	};

	/**
	 * Recolours a primitive, changes its shape, or swaps the model on an
	 * existing object. Doing that by remove-and-re-add would mint a new clipId
	 * and drop the speech turns, actions and keyframes hanging off the old one.
	 * Returns undefined when the args say nothing about the source.
	 */
	const sourceFromArgs = (
		existing: Object3DClip["source"],
	): Object3DClip["source"] | undefined => {
		const primitive = str(args.primitive);
		const color = str(args.color);
		const mediaId = str(args.mediaId);
		const modelUrl = str(args.modelUrl);
		const kind = str(args.kind) || existing.kind;

		if (kind === "primitive") {
			if (existing.kind === "primitive") {
				if (!primitive && !color) return undefined;
				return {
					kind: "primitive",
					primitive: (primitive || existing.primitive) as PrimitiveKind,
					color: color || existing.color,
				};
			}
			return {
				kind: "primitive",
				primitive: (primitive || "box") as PrimitiveKind,
				color: color || "#4f9cf9",
			};
		}

		// A model swap replaces the reference outright: inheriting the old url
		// alongside a new mediaId leaves two answers to "which file is this".
		const swapping = Boolean(mediaId || modelUrl);
		if (!swapping && kind === existing.kind) return undefined;
		const nextMediaId = swapping
			? mediaId
			: existing.kind === "primitive"
				? ""
				: (existing.mediaId ?? "");
		const nextUrl = swapping
			? modelUrl
			: existing.kind === "primitive"
				? ""
				: (existing.url ?? "");
		if (!nextMediaId && !nextUrl) {
			throw new Error(
				`kind:"${kind}" needs a model — pass mediaId (import a .glb/.gltf/.vrm first) or modelUrl.`,
			);
		}
		return {
			kind: kind === "avatar" ? "avatar" : "glb",
			...(nextMediaId ? { mediaId: nextMediaId } : {}),
			...(nextUrl ? { url: nextUrl } : {}),
			// Keep the lines this character has already been given, unless they
			// are being turned into something that cannot speak.
			...(kind === "avatar" && existing.kind === "avatar" && existing.speech
				? { speech: existing.speech }
				: {}),
		};
	};

	if (isUpdate) {
		const clipId = requireStr(args.clipId, "clipId", "update");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);

		const lookAt = lookAtFromArgs();
		const attachTo = attachToFromArgs(existing.attachTo);
		const source = sourceFromArgs(existing.source);
		const materials = materialsFromArgs(existing);
		const updated = s().updateObject3DClip(clipId, {
			sceneId: str(args.sceneId) || existing.sceneId,
			name: str(args.name) || existing.name,
			startTime: num(args.start, existing.startTime),
			duration: Math.max(0.1, num(args.duration, existing.duration)),
			transform: transformFromArgs(existing.transform),
			...(lookAt !== undefined ? { lookAt } : {}),
			...(attachTo === null
				? { attachTo: undefined }
				: attachTo
					? { attachTo }
					: {}),
			...(materials ? { materials } : {}),
			// The measurements describe the asset that was there before, so a
			// swap has to clear them rather than report the old model's size and
			// rig until the new one happens to load.
			...(source
				? { source, boundsMeters: undefined, rigging: undefined }
				: {}),
		});
		if (!updated) throw new Error("update failed");
		return {
			ok: true,
			op,
			clipId,
			sceneId: updated.sceneId,
			source: updated.source,
			transform: updated.transform,
			lookAt: updated.lookAt,
			attachTo: updated.attachTo,
			materials: updated.materials,
			boundsMeters: updated.boundsMeters,
			...(source
				? {
						nextStep:
							"The source changed, so boundsMeters and rigging are cleared until the new asset loads. Render a frame with editor_render_preview, then read them back with op:'list'.",
					}
				: {}),
		};
	}

	// Falling back to the only scene is the common case — one world, several
	// objects — and it keeps an agent from having to call editor_state first.
	const scenes = sceneEngine.getAllSceneClips();
	const sceneId =
		str(args.sceneId) || (scenes.length === 1 ? scenes[0].id : "");
	if (!sceneId) {
		throw new Error(
			scenes.length === 0
				? "There is no 3D scene to put this object in. Call editor_add_scene3d first."
				: `sceneId is required: this project has ${scenes.length} scenes (${scenes.map((sc) => sc.id).join(", ")}).`,
		);
	}
	const scene = sceneEngine.getSceneClip(sceneId);
	if (!scene) throw new Error(`No 3D scene "${sceneId}".`);

	const mediaId = str(args.mediaId);
	const url = str(args.modelUrl);
	const kind = str(args.kind) || (mediaId || url ? "glb" : "primitive");

	let source: Object3DClip["source"];
	if (kind === "primitive") {
		source = {
			kind: "primitive",
			primitive: (str(args.primitive) || "box") as PrimitiveKind,
			color: str(args.color) || "#4f9cf9",
		};
	} else {
		if (!mediaId && !url) {
			throw new Error(
				`kind:"${kind}" needs a model — pass mediaId (import a .glb/.gltf/.vrm first) or modelUrl.`,
			);
		}
		const node = str(args.node);
		const hideNodes = Array.isArray(args.hideNodes)
			? args.hideNodes.map((n) => String(n)).filter(Boolean)
			: [];
		if (kind === "avatar" && (node || hideNodes.length > 0)) {
			throw new Error(
				'node/hideNodes take apart a set, so they need kind:"glb". An avatar is instanced whole because its rig and mouth are the point of it.',
			);
		}
		source = {
			kind: kind === "avatar" ? "avatar" : "glb",
			...(mediaId ? { mediaId } : {}),
			...(url ? { url } : {}),
			...(node ? { node } : {}),
			...(hideNodes.length > 0 ? { hiddenNodes: hideNodes } : {}),
		};
	}

	const trackId =
		str(args.trackId) || (await addTrackAndGet(store, "object3d", 0));
	// Defaulting the span to the scene's is what makes "put a car in the shot"
	// one call: an object outside its scene's window renders nothing.
	const start = Math.max(0, num(args.start, scene.startTime));
	const duration = Math.max(0.1, num(args.duration, scene.duration));

	const lookAt = lookAtFromArgs();
	const attachTo = attachToFromArgs();
	const clip = s().createObject3DClip(trackId, sceneId, source, {
		startTime: start,
		duration,
		name: str(args.name) || undefined,
		transform: transformFromArgs(DEFAULT_OBJECT_TRANSFORM_3D),
		...(lookAt !== undefined ? { lookAt } : {}),
		...(attachTo ? { attachTo } : {}),
	});
	if (!clip) throw new Error("Failed to create the 3D object");

	// Surfaces are read off the finished clip, so the mesh-count guard sees the
	// object it is about to paint rather than the arguments that made it.
	const materials = materialsFromArgs(clip);
	if (materials) s().updateObject3DClip(clip.id, { materials });

	bumpTimelineDuration(store, start + duration);
	return {
		ok: true,
		op,
		clipId: clip.id,
		trackId,
		sceneId,
		start,
		duration,
		source: clip.source,
		transform: clip.transform,
		lookAt: clip.lookAt,
		attachTo: clip.attachTo,
		materials,
		nextStep:
			"Render a frame with editor_render_preview to see it, then read boundsMeters from editor_add_object3d op:list — a model authored in another unit will measure wrong and needs scale, not position. The same listing reports nodes/meshNames, which is how a set gets taken apart or one of its surfaces painted.",
	};
}

/** A partial ShapeStyle from `fill`/`stroke`/`strokeWidth`/`cornerRadius` args. */
function shapeStyleFromArgs(
	args: Record<string, unknown>,
	base?: ShapeStyle,
): Partial<ShapeStyle> {
	const style: Record<string, unknown> = {};
	const fill = str(args.fill);
	if (fill) {
		style.fill = {
			...(base?.fill ?? {}),
			type: "solid",
			color: fill,
			opacity: 1,
		};
	}
	const stroke = str(args.stroke);
	const hasStrokeWidth = typeof args.strokeWidth === "number";
	if (stroke || hasStrokeWidth) {
		style.stroke = {
			...(base?.stroke ?? {}),
			color: stroke || base?.stroke?.color || "transparent",
			width: hasStrokeWidth
				? Math.max(0, num(args.strokeWidth, 0))
				: (base?.stroke?.width ?? 0),
			opacity: 1,
		};
	}
	if (typeof args.cornerRadius === "number") {
		style.cornerRadius = Math.max(0, args.cornerRadius);
	}
	return style as Partial<ShapeStyle>;
}

/**
 * Import and export captions as SRT, and edit or restyle individual cues.
 *
 * Import replaces the whole cue list, which is one undo step. Export returns the
 * SRT text rather than writing a file, so an agent can hand it straight back to
 * the user.
 */
export async function editorCaptionsIo(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = requireStr(args.op, "op", "editor_captions_io");

	switch (op) {
		case "import": {
			const srt = requireStr(args.srt, "srt", "import");
			const result = await s().importSRT(srt);
			if (!result.success) {
				throw new Error(`SRT import failed: ${result.errors.join("; ")}`);
			}
			const subtitles = s().project.timeline.subtitles;
			return {
				ok: true,
				op,
				cueCount: subtitles.length,
				duration: subtitles.length
					? Math.max(...subtitles.map((c) => c.endTime))
					: 0,
			};
		}

		case "export": {
			const srt = await s().exportSRT();
			return {
				ok: true,
				op,
				srt,
				cueCount: s().project.timeline.subtitles.length,
			};
		}

		case "list":
			return {
				ok: true,
				op,
				cues: s().project.timeline.subtitles.map((c) => ({
					id: c.id,
					text: c.text,
					startTime: c.startTime,
					endTime: c.endTime,
					captionGroupId: c.captionGroupId,
					// Asked for by a tab whose captions were heard on its own Space (peer-captions.ts).
					...(args.words === true && c.words?.length
						? { words: c.words.map((w) => ({ text: w.text, start: w.startTime, end: w.endTime })) }
						: {}),
				})),
			};

		case "update":
		case "updateGroup": {
			const subtitleId = requireStr(args.subtitleId, "subtitleId", op);
			if (!s().getSubtitle(subtitleId)) {
				throw new Error(
					`No caption cue "${subtitleId}". Call editor_captions_io { op: "list" } for the current ids.`,
				);
			}
			const updates: Record<string, unknown> = {};
			if (typeof args.text === "string") updates.text = args.text;
			if (typeof args.startTime === "number")
				updates.startTime = args.startTime;
			if (typeof args.endTime === "number") updates.endTime = args.endTime;
			const style = captionStyleFromArgs(args);
			if (style) {
				const current = s().getSubtitle(subtitleId)?.style ?? {};
				updates.style = { ...current, ...style };
			}
			if (Object.keys(updates).length === 0) {
				throw new Error(
					`${op}: pass at least one of text, startTime, endTime, or a style property.`,
				);
			}
			if (op === "update") s().updateSubtitle(subtitleId, updates);
			else s().updateCaptionGroup(subtitleId, updates);
			return {
				ok: true,
				op,
				subtitleId,
				applied: Object.keys(updates),
				cue: s().getSubtitle(subtitleId),
			};
		}

		case "remove": {
			const subtitleId = requireStr(args.subtitleId, "subtitleId", "remove");
			if (!s().getSubtitle(subtitleId)) {
				throw new Error(`No caption cue "${subtitleId}".`);
			}
			s().removeSubtitle(subtitleId);
			return {
				ok: true,
				op,
				subtitleId,
				cueCount: s().project.timeline.subtitles.length,
			};
		}

		case "clear": {
			const cleared = await clearExistingCaptions(store);
			return { ok: true, op, cleared };
		}

		case "stylePreset": {
			const presets = await s().getSubtitleStylePresets();
			const preset = requireOneOf(
				args.preset,
				presets,
				"preset",
				"stylePreset",
			);
			if (!(await s().applySubtitleStylePreset(preset))) {
				throw new Error(`Failed to apply caption style preset "${preset}"`);
			}
			return {
				ok: true,
				op,
				preset,
				cueCount: s().project.timeline.subtitles.length,
			};
		}

		case "listStylePresets":
			return { ok: true, op, presets: await s().getSubtitleStylePresets() };

		default:
			throw new Error(`Unknown op "${op}" for editor_captions_io`);
	}
}

/** Caption style fields, or null when the args carry none. */
function captionStyleFromArgs(
	args: Record<string, unknown>,
): Record<string, unknown> | null {
	const style: Record<string, unknown> = {};
	if (typeof args.fontFamily === "string") style.fontFamily = args.fontFamily;
	if (typeof args.fontSize === "number") style.fontSize = args.fontSize;
	if (typeof args.color === "string") style.color = args.color;
	if (args.backgroundColor === null) style.backgroundColor = undefined;
	else if (typeof args.backgroundColor === "string") {
		style.backgroundColor = args.backgroundColor;
	}
	if (
		typeof args.fontWeight === "number" ||
		typeof args.fontWeight === "string"
	) {
		style.fontWeight = args.fontWeight;
	}
	if (typeof args.outlineColor === "string")
		style.outlineColor = args.outlineColor;
	if (typeof args.outlineWidth === "number")
		style.outlineWidth = args.outlineWidth;
	return Object.keys(style).length > 0 ? style : null;
}

/**
 * Timeline markers — the labelled points an agent can use to describe structure
 * back to the user, and to place later edits against.
 */
export async function editorAddMarker(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = str(args.op) || "add";

	switch (op) {
		case "add": {
			const time = Math.max(0, requireNum(args.time, "time", "add"));
			const marker = s().addMarker(
				time,
				str(args.label) || undefined,
				str(args.color) || undefined,
			);
			return {
				ok: true,
				op,
				markerId: marker.id,
				time: marker.time,
				label: marker.label,
				color: marker.color,
			};
		}

		case "update": {
			const markerId = requireStr(args.markerId, "markerId", "update");
			if (!s().getMarker(markerId)) {
				throw new Error(
					`No marker "${markerId}". Call editor_add_marker { op: "list" } for the current ids.`,
				);
			}
			const updates: Record<string, unknown> = {};
			if (typeof args.time === "number") updates.time = Math.max(0, args.time);
			if (typeof args.label === "string") updates.label = args.label;
			if (typeof args.color === "string") updates.color = args.color;
			if (Object.keys(updates).length === 0) {
				throw new Error("update: pass at least one of time, label, or color.");
			}
			s().updateMarker(markerId, updates);
			return { ok: true, op, markerId, marker: s().getMarker(markerId) };
		}

		case "remove": {
			const markerId = requireStr(args.markerId, "markerId", "remove");
			if (!s().getMarker(markerId)) throw new Error(`No marker "${markerId}".`);
			s().removeMarker(markerId);
			return { ok: true, op, markerId, markerCount: s().getMarkers().length };
		}

		case "list":
			return {
				ok: true,
				op,
				markers: [...s().getMarkers()].sort((a, b) => a.time - b.time),
			};

		default:
			throw new Error(`Unknown op "${op}" for editor_add_marker`);
	}
}

const HISTORY_OPS = [
	"list",
	"undo",
	"redo",
	"snapshot",
	"listSnapshots",
	"restore",
] as const;

/**
 * Walk the editor's edit history: undo, redo, list, and jump back to a named
 * snapshot or a listed position.
 *
 * The editor records edits on two stacks — timeline actions, and edits to things
 * that live in an engine (titles, shapes, SVGs, stickers, masks, speed ramps,
 * markers, captions). `list` merges them into the order the edits were actually
 * made, so an `index` here means the same position a person sees in the History
 * panel.
 *
 * `steps` on undo/redo is a count of history entries, not of tool calls: a grouped
 * edit ("Cut silence" across forty clips) is one entry.
 */
export async function editorHistory(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = requireOneOf(args.op, HISTORY_OPS, "op", "editor_history");

	// A property edit is debounced for 600ms before it lands on the stack. Without
	// this, an agent that edits and immediately undoes would revert the edit *before*
	// its own, and then the pending one would land on top of the undo.
	commitPendingClipHistory();

	const position = () => {
		const timeline = s().getHistoryTimeline();
		const current = timeline.find((entry) => entry.isCurrent);
		return {
			canUndo: s().canUndo(),
			canRedo: s().canRedo(),
			undoCount:
				s().actionHistory.getUndoStackSize() + s().clipUndoStack.length,
			redoCount:
				s().actionHistory.getRedoStackSize() + s().clipRedoStack.length,
			currentIndex: current ? current.index : -1,
			entryCount: timeline.length,
		};
	};

	switch (op) {
		case "list": {
			const timeline = s().getHistoryTimeline();
			const prefix = timeline.filter((e) => e.source === "lineage");
			const tail = timeline.filter((e) => e.source !== "lineage");
			// Newest last, matching the panel, and capped because a long agent run can
			// hold hundreds of entries and the whole list is rarely the question.
			// `limit` clips the tail only — the lineage prefix is never truncated.
			const limit = Math.min(200, Math.max(1, Math.round(num(args.limit, 50))));
			const shown = [...prefix, ...tail.slice(-limit)];
			return {
				ok: true,
				op,
				...position(),
				truncated: shown.length < timeline.length,
				entries: shown.map((entry) => ({
					index: entry.index,
					at: new Date(entry.timestamp).toISOString(),
					description: entry.groupLabel ?? entry.description,
					kind: entry.kind,
					// "clip" edits live in an engine rather than on the timeline; the
					// distinction matters when reading which tool made a change.
					source: entry.source,
					mergeKey: entry.mergeKey,
					parentTemplateId: entry.parentTemplateId,
					grouped: Boolean(entry.groupId),
					applied: entry.applied,
					current: entry.isCurrent,
				})),
			};
		}

		case "undo":
		case "redo": {
			const steps = Math.min(200, Math.max(1, Math.round(num(args.steps, 1))));
			const reverted: string[] = [];
			for (let i = 0; i < steps; i++) {
				const canGo = op === "undo" ? s().canUndo() : s().canRedo();
				if (!canGo) break;
				const before = s().getHistoryTimeline();
				const result = op === "undo" ? await s().undo() : await s().redo();
				if (!result.success) {
					// Partial progress is real and already applied, so report it rather
					// than throwing and leaving the agent guessing how far it got.
					return {
						ok: false,
						op,
						stepsApplied: reverted.length,
						stepsRequested: steps,
						...position(),
						applied: reverted,
						error: result.error?.message ?? `${op} failed`,
					};
				}
				const moved =
					op === "undo"
						? before.find((e) => e.isCurrent)
						: before.find((e) => !e.applied);
				reverted.push(moved?.groupLabel ?? moved?.description ?? op);
			}
			return {
				ok: true,
				op,
				stepsApplied: reverted.length,
				stepsRequested: steps,
				...position(),
				applied: reverted,
			};
		}

		case "snapshot": {
			const name = requireStr(args.name, "name", "snapshot");
			const snapshot = s().actionHistory.createSnapshot(name);
			return {
				ok: true,
				op,
				snapshotId: snapshot.id,
				name: snapshot.name,
				at: new Date(snapshot.timestamp).toISOString(),
				...position(),
				nextStep:
					"Keep editing; call editor_history { op: 'restore', snapshotId } to come back to this point.",
			};
		}

		case "listSnapshots":
			return {
				ok: true,
				op,
				...position(),
				snapshots: s()
					.actionHistory.getSnapshots()
					.map((snapshot) => ({
						snapshotId: snapshot.id,
						name: snapshot.name,
						at: new Date(snapshot.timestamp).toISOString(),
					})),
			};

		case "restore": {
			const snapshotId = str(args.snapshotId);
			const hasIndex = typeof args.index === "number";
			if (!snapshotId && !hasIndex) {
				throw new Error(
					"restore: pass snapshotId, or index from editor_history { op: 'list' }.",
				);
			}
			const index = Math.round(num(args.index, 0));
			if (!snapshotId) {
				const target = s().getHistoryTimeline()[index];
				if (target?.source === "lineage") {
					const {
						openParentTemplate,
						confirmUnforkRow,
						undoLineageMergeApply,
						redoLineageMergeApply,
					} = await import("@/packages/actioneditor-editor/editor/lineage-history");
					if (target.kind === "fork-origin") {
						const choice = str(args.choice);
						if (choice === "open-parent") {
							const opened = openParentTemplate();
							if (!opened.ok)
								throw new Error(opened.error ?? "Could not open parent");
							return {
								ok: true,
								op,
								restoredTo: { index, choice },
								...position(),
							};
						}
						if (choice === "unfork") {
							const unforked = await confirmUnforkRow();
							if (!unforked.ok)
								throw new Error(unforked.error ?? "Unfork cancelled");
							return {
								ok: true,
								op,
								restoredTo: { index, choice },
								...position(),
							};
						}
						return {
							ok: true,
							op,
							askUser:
								"Open the parent template, or unfork this row (fork stays in the gallery)?",
							choices: ["open-parent", "unfork"],
							nextStep: {
								tool: "editor_history",
								args: { op: "restore", index, choice: "open-parent" },
								remaining:
									"Pass choice: 'open-parent' or 'unfork'. Ctrl+Z never walks into the origin.",
							},
							...position(),
						};
					}
					if (target.kind === "merge-apply" && target.mergeKey) {
						const result = target.applied
							? undoLineageMergeApply(target.mergeKey)
							: redoLineageMergeApply(target.mergeKey);
						if (!result.ok)
							throw new Error(result.error ?? "merge-apply failed");
						return {
							ok: true,
							op,
							restoredTo: { index, key: target.mergeKey },
							...position(),
						};
					}
				}
			}
			const result = snapshotId
				? await s().restoreHistorySnapshot(snapshotId)
				: await s().jumpToHistoryIndex(index);
			unwrap(result, "restore");
			return {
				ok: true,
				op,
				restoredTo: snapshotId ? { snapshotId } : { index },
				...position(),
			};
		}
	}
}

/**
 * Project-level settings: the canvas, the project's name, merge-field bindings,
 * clip timing policies, and the media library.
 *
 * Merge-field binding is the one that matters for bulk generation: it binds a
 * clip to a `{{ KEY }}` and keeps the authored content as the fallback so each
 * Merge Data row can substitute its own media or copy.
 */
export async function editorSetProject(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = requireStr(args.op, "op", "editor_set_project");

	switch (op) {
		case "updateSettings": {
			const patch: Record<string, number> = {};
			const current = s().project.settings;
			const namedFormat =
				args.ratio != null ||
				args.orientation != null ||
				args.resolution != null;
			let format: ReturnType<typeof resolveVideoFormat> | undefined;

			if (namedFormat) {
				// Half a size instruction is the common case here — "make it
				// landscape" or "bump it to 4k" — so the unstated half comes from the
				// canvas we already have rather than from a global default.
				const currentShort = Math.min(current.width, current.height);
				format = resolveVideoFormat({
					ratio: args.ratio,
					orientation: args.orientation,
					resolution: args.resolution,
					...(typeof args.width === "number" && typeof args.height === "number"
						? { width: args.width, height: args.height }
						: {}),
				});
				patch.width = format.width;
				patch.height = format.height;
				if (args.resolution == null && currentShort >= 16) {
					const [rw, rh] = format.ratio.split(":").map(Number);
					if (Number.isFinite(rw) && Number.isFinite(rh)) {
						const kept = dimensionsFor(rw, rh, currentShort);
						patch.width = kept.width;
						patch.height = kept.height;
					}
				}
			} else {
				if (typeof args.width === "number") {
					patch.width = Math.round(Math.max(16, args.width));
				}
				if (typeof args.height === "number") {
					patch.height = Math.round(Math.max(16, args.height));
				}
			}
			if (typeof args.fps === "number") {
				patch.frameRate = Math.round(Math.min(120, Math.max(1, args.fps)));
			}
			if (typeof args.sampleRate === "number") {
				patch.sampleRate = Math.round(args.sampleRate);
			}
			if (Object.keys(patch).length === 0) {
				throw new Error(
					"updateSettings: pass at least one of ratio, orientation, resolution, width, height, fps, sampleRate.",
				);
			}
			// Resizing the canvas rescales text and graphics to keep the layout, so
			// this is not a free operation to retry with different numbers.
			unwrap(await s().updateSettings(patch), "updateSettings");
			const settings = s().project.settings;
			return {
				ok: true,
				op,
				settings,
				...(format
					? {
							format: {
								...formatSummary(format),
								resolution:
									resolutionIdFor(Math.min(settings.width, settings.height)) ??
									format.resolution,
							},
						}
					: {}),
			};
		}

		case "rename": {
			const name = requireStr(args.name, "name", "rename");
			unwrap(await s().renameProject(name), "rename");
			return { ok: true, op, name: s().project.name };
		}

		case "bindMergeField": {
			const clipId = requireStr(args.clipId, "clipId", "bindMergeField");
			const key = requireStr(
				args.key ?? args.mergeKey,
				"key",
				"bindMergeField",
			);
			if (!s().bindClipMergeField(clipId, key)) {
				throw new Error(
					`Could not bind "${clipId}" to a merge field — it must be a text clip, or a media clip (video, image or audio) backed by a library item.`,
				);
			}
			// The template's merge array is what the generator substitutes into, and
			// it lives in a separate store from the project.
			const { useShotstackMetadataStore } = await import(
				"../stores/shotstack-metadata-store"
			);
			const normalized = normalizeMergeKey(key);
			useShotstackMetadataStore.getState().addMergeEntry({
				find: normalized,
				replace: "",
				type: mergeEntryTypeForClip(store, clipId),
			});
			return { ok: true, op, clipId, key: normalized };
		}

		case "setTiming": {
			const clipId = requireStr(args.clipId, "clipId", "setTiming");
			const raw = {
				length: typeof args.length === "string" ? args.length : "fixed",
				anchor: typeof args.anchor === "string" ? args.anchor : "start",
				...(typeof args.fromEndSec === "number"
					? { fromEndSec: args.fromEndSec }
					: {}),
				...(typeof args.afterClipId === "string" && args.afterClipId
					? { afterClipId: args.afterClipId }
					: {}),
			};
			const timing = normalizeClipTiming(raw);
			const toWrite = timing && !isDefaultClipTiming(timing) ? timing : null;
			if (!s().updateClipTiming(clipId, toWrite)) {
				throw new Error(
					`Could not set timing on "${clipId}" — it must be a media or text clip.`,
				);
			}
			return {
				ok: true,
				op,
				clipId,
				timing: toWrite ?? { length: "fixed", anchor: "start" },
			};
		}

		case "listMedia":
			return {
				ok: true,
				op,
				media: s().project.mediaLibrary.items.map((m) => ({
					mediaId: m.id,
					name: m.name,
					type: m.type,
					duration: m.metadata?.duration,
					isPlaceholder: m.isPlaceholder === true,
					usedByClips: clipsUsingMedia(store, m.id),
				})),
			};

		case "deleteMedia": {
			const mediaId = requireStr(args.mediaId, "mediaId", "deleteMedia");
			if (!s().getMediaItem(mediaId)) throw new Error(`No media "${mediaId}".`);
			// Deleting a library item does not remove the clips that point at it, and
			// those clips then render as gaps. Refuse rather than break the timeline,
			// unless the caller says otherwise.
			const used = clipsUsingMedia(store, mediaId);
			if (used.length > 0 && args.force !== true) {
				throw new Error(
					`"${mediaId}" is used by ${used.length} clip(s): ${used.join(", ")}. Delete those clips first with editor_edit_clip, or pass force: true to leave them pointing at missing media.`,
				);
			}
			unwrap(await s().deleteMedia(mediaId), "deleteMedia");
			return { ok: true, op, mediaId, orphanedClips: used };
		}

		case "renameMedia": {
			const mediaId = requireStr(args.mediaId, "mediaId", "renameMedia");
			const name = requireStr(args.name, "name", "renameMedia");
			if (!s().getMediaItem(mediaId)) throw new Error(`No media "${mediaId}".`);
			unwrap(await s().renameMedia(mediaId, name), "renameMedia");
			return { ok: true, op, mediaId, name };
		}

		case "replaceMedia": {
			const mediaId = requireStr(args.mediaId, "mediaId", "replaceMedia");
			const asked = requireStr(args.url, "url", "replaceMedia");
			const item = s().getMediaItem(mediaId);
			if (!item) throw new Error(`No media "${mediaId}".`);
			const previousUrl = item.originalUrl ?? null;
			// The gate editor_add_media has: a player page or a folder is refused
			// before the fetch, a Drive/Dropbox share link becomes its direct
			// download, and that direct URL is the one the template saves.
			const { classifyMediaLink, contentTypeVerdict, mediaLinkRejection } =
				await import("@/lib/mcp/classify-media-link");
			const link = classifyMediaLink(asked);
			if (!link.ingestible) throw new Error(mediaLinkRejection(link));
			const url = link.fetchUrl;
			const res = await withTimeout(
				fetch(url),
				60_000,
				`Timed out fetching ${url}`,
			);
			if (!res.ok) throw new Error(`Fetch failed for ${url}: ${res.status}`);
			const blob = await res.blob();
			const verdict = contentTypeVerdict(blob.type || null);
			if (!verdict.ok) {
				throw new Error(
					mediaLinkRejection({
						...link,
						ingestible: false,
						reason: verdict.reason,
						guidance:
							"Use the direct URL to the file itself, or upload it: source_upload_url if you hold the bytes, account_upload_link for the user to do it.",
					}),
				);
			}
			const name =
				str(args.name) ||
				item.name ||
				`replacement.${extFromMime(blob.type || "")}`;
			const file = new File([blob], name, {
				type: blob.type || "application/octet-stream",
			});
			// Replacing keeps the media id, so every clip already on the timeline
			// picks the new content up in place. The URL goes with it: the item's
			// originalUrl is what a save writes as each clip's src, and without it
			// the save fell back to the src the clip was loaded with, so the
			// template kept pointing at the old file.
			unwrap(
				await s().replaceMediaAsset(mediaId, file, undefined, { originalUrl: url }),
				"replaceMedia",
			);
			return {
				ok: true,
				op,
				mediaId,
				name,
				bytes: blob.size,
				previousUrl,
				url,
				affectedClips: clipsUsingMedia(store, mediaId),
			};
		}

		default:
			throw new Error(`Unknown op "${op}" for editor_set_project`);
	}
}

/** Ids of timeline clips pointing at a library item. */
function clipsUsingMedia(store: ProjectStore, mediaId: string): string[] {
	const ids: string[] = [];
	for (const track of store.getState().project.timeline.tracks) {
		for (const clip of track.clips) {
			if (clip.mediaId === mediaId) ids.push(clip.id);
		}
	}
	return ids;
}

/** The merge entry kind matching a clip's media, for the template's merge array. */
function mergeEntryTypeForClip(
	store: ProjectStore,
	clipId: string,
): "text" | "image" | "video" {
	if (store.getState().getTextClip(clipId)) return "text";
	for (const track of store.getState().project.timeline.tracks) {
		const clip = track.clips.find((c) => c.id === clipId);
		if (!clip) continue;
		const item = store.getState().getMediaItem(clip.mediaId);
		if (item?.type === "image") return "image";
		if (item?.type === "audio") return "video";
		return "video";
	}
	return "video";
}

/** The easing curves a ramp keyframe can travel on. */
const SPEED_EASINGS = [
	"linear",
	"ease-in",
	"ease-out",
	"ease-in-out",
	"bounce",
	"elastic",
] as const;

/**
 * Read a speed ramp, sorted by time.
 *
 * Times are clamped into the clip and rates into the engine's own limits: a
 * keyframe past the clip's end is unreachable and one at speed 0 would divide by
 * zero while integrating the effective duration.
 */
function parseSpeedKeyframes(
	value: unknown,
	clip: Clip,
): Array<{ time: number; speed: number; easing: EasingType }> {
	if (value === null) return [];
	if (!Array.isArray(value)) {
		throw new Error(
			"keyframes must be an array of { time, speed, easing? }, or null to clear",
		);
	}

	const span = Math.max(0, clip.outPoint - clip.inPoint) || clip.duration;
	return value
		.map((raw, i) => {
			const point = (
				typeof raw === "object" && raw !== null ? raw : {}
			) as Record<string, unknown>;
			const time = requireNum(
				point.time,
				`keyframes[${i}].time`,
				"editor_set_speed",
			);
			const speed = requireNum(
				point.speed,
				`keyframes[${i}].speed`,
				"editor_set_speed",
			);
			return {
				time: Math.max(0, Math.min(span, time)),
				speed: Math.max(SPEED_MIN, Math.min(SPEED_MAX, speed)),
				easing:
					point.easing === undefined
						? ("ease-in-out" as EasingType)
						: (requireOneOf(
								point.easing,
								SPEED_EASINGS,
								`keyframes[${i}].easing`,
								"editor_set_speed",
							) as EasingType),
			};
		})
		.sort((a, b) => a.time - b.time);
}

/** Read freeze frames, sorted by time, each held for at least one frame. */
function parseFreezeFrames(
	value: unknown,
	clip: Clip,
): Array<{ time: number; duration: number }> {
	if (value === null) return [];
	if (!Array.isArray(value)) {
		throw new Error(
			"freezeFrames must be an array of { time, duration }, or null to clear",
		);
	}

	const span = Math.max(0, clip.outPoint - clip.inPoint) || clip.duration;
	return value
		.map((raw, i) => {
			const entry = (
				typeof raw === "object" && raw !== null ? raw : {}
			) as Record<string, unknown>;
			const time = requireNum(
				entry.time,
				`freezeFrames[${i}].time`,
				"editor_set_speed",
			);
			const duration = requireNum(
				entry.duration,
				`freezeFrames[${i}].duration`,
				"editor_set_speed",
			);
			return {
				time: Math.max(0, Math.min(span, time)),
				// A zero-length freeze is invisible and would read as a mistake rather
				// than an instruction; one frame at 30fps is the smallest that shows.
				duration: Math.max(1 / 30, duration),
			};
		})
		.sort((a, b) => a.time - b.time);
}

/** The clip, or an error naming what to call to find a real id. */
function findClipOrThrow(store: ProjectStore, clipId: string): Clip {
	const clip = store
		.getState()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) {
		throw new Error(
			`No clip "${clipId}" on the timeline. Call editor_state to list them.`,
		);
	}
	return clip;
}

/**
 * Fill an audio effect's parameters out to a complete, in-range set.
 *
 * Web Audio throws on an out-of-range AudioParam — a filter Q of 0 is fatal — and
 * an aborted graph build costs the whole render, so a caller's partial or wild
 * parameters are completed and clamped here rather than at the node.
 */
function normalizeAudioEffectParams(
	type: ChainedAudioEffectType,
	raw: unknown,
): Record<string, unknown> {
	const p = (typeof raw === "object" && raw !== null ? raw : {}) as Record<
		string,
		unknown
	>;
	const ranged = (key: string, lo: number, hi: number, fallback: number) =>
		Math.max(lo, Math.min(hi, num(p[key], fallback)));

	switch (type) {
		case "compressor":
			return {
				threshold: ranged("threshold", -60, 0, -24),
				ratio: ranged("ratio", 1, 20, 4),
				attack: ranged("attack", 0, 1, 0.003),
				release: ranged("release", 0, 1, 0.25),
				knee: ranged("knee", 0, 40, 30),
			};
		case "reverb":
			return {
				roomSize: ranged("roomSize", 0, 1, 0.5),
				damping: ranged("damping", 0, 1, 0.5),
				wetLevel: ranged("wetLevel", 0, 1, 0.3),
				dryLevel: ranged("dryLevel", 0, 1, 0.7),
			};
		case "delay":
			return {
				time: ranged("time", 0, 2, 0.3),
				// Held below 1: at or above it the feedback loop grows without bound
				// and the render clips into noise.
				feedback: ranged("feedback", 0, 0.95, 0.3),
				wetLevel: ranged("wetLevel", 0, 1, 0.3),
			};
		case "noiseReduction":
			// No attack/release: the render applies a fixed broadband curve rather
			// than a gate, so a time constant here would be a control that reads
			// back and changes nothing.
			return {
				threshold: ranged("threshold", -80, 0, -40),
				reduction: ranged("reduction", 0, 1, 0.5),
			};
		case "eq": {
			const bands = p.bands;
			if (!Array.isArray(bands) || bands.length === 0) {
				throw new Error(
					'An eq effect needs params.bands, e.g. { "bands": [{ "type": "peaking", "frequency": 2500, "gain": 3, "q": 1 }] }.',
				);
			}
			return {
				bands: bands.map((b, i) => {
					const band = (typeof b === "object" && b !== null ? b : {}) as Record<
						string,
						unknown
					>;
					const bandRanged = (
						key: string,
						lo: number,
						hi: number,
						fallback: number,
					) => Math.max(lo, Math.min(hi, num(band[key], fallback)));
					return {
						type: requireOneOf(
							band.type ?? "peaking",
							[
								"lowshelf",
								"highshelf",
								"peaking",
								"lowpass",
								"highpass",
								"notch",
							],
							`eq.bands[${i}].type`,
							"editor_set_audio",
						),
						frequency: bandRanged("frequency", 20, 20000, 1000),
						gain: bandRanged("gain", -24, 24, 0),
						// A Q of 0 throws on a real BiquadFilterNode.
						q: bandRanged("q", 0.1, 18, 1),
					};
				}),
			};
		}
	}
}

/**
 * Read a volume envelope: `{ time, value }` points, clip-relative.
 *
 * Sorted by time because the scheduler ramps between consecutive points and an
 * out-of-order pair would ramp backwards through the timeline.
 */
function parseAutomationPoints(
	value: unknown,
	clipDuration: number,
): Array<{ time: number; value: number }> {
	if (!Array.isArray(value)) {
		throw new Error(
			"volumeAutomation must be an array of { time, value }, or null to clear it",
		);
	}
	const points = value.map((p, i) => {
		const point = (typeof p === "object" && p !== null ? p : {}) as Record<
			string,
			unknown
		>;
		if (typeof point.time !== "number" || typeof point.value !== "number") {
			throw new Error(
				`volumeAutomation[${i}] must be { time, value } numbers — time in seconds from the clip's start, value a 0..1 multiplier of the clip's volume`,
			);
		}
		return {
			// Times are clip-relative, so a point past the clip's end never plays.
			time: Math.max(0, Math.min(clipDuration, point.time)),
			value: Math.max(0, Math.min(1, point.value)),
		};
	});
	return points.sort((a, b) => a.time - b.time);
}

/**
 * Apply or remove ducking on a clip.
 *
 * Decodes the whole trigger track to find speech, so it reports progress and is
 * the reason `editor_set_audio` is marked long-running.
 */
async function applyDuckingArg(
	store: ProjectStore,
	clipId: string,
	arg: unknown,
	report: Report,
): Promise<unknown> {
	const { applyDucking, removeDucking, readDuckingEffect } = await import(
		"../bridges/ducking-bridge"
	);

	if (arg === null || arg === false) {
		removeDucking(clipId);
		return { enabled: false };
	}
	if (typeof arg !== "object") {
		throw new Error(
			"ducking must be an object with a sourceTrackId, or null to remove it",
		);
	}

	const d = arg as Record<string, unknown>;
	if (d.enabled === false) {
		removeDucking(clipId);
		return { enabled: false };
	}

	// Reuse the settings already on the clip so a caller can adjust one number
	// without restating all five.
	const existing = readDuckingEffect(clipId);
	const sourceTrackId = str(d.sourceTrackId) || existing?.sourceTrackId || "";
	if (!sourceTrackId) {
		const audioTracks = store
			.getState()
			.project.timeline.tracks.filter((t) => t.type === "audio")
			.map((t) => `${t.id} (${t.name})`);
		throw new Error(
			`ducking needs a sourceTrackId — the track whose speech triggers the duck.${
				audioTracks.length > 0
					? ` Audio tracks: ${audioTracks.join(", ")}.`
					: ""
			}`,
		);
	}
	if (
		!store
			.getState()
			.project.timeline.tracks.some((t) => t.id === sourceTrackId)
	) {
		throw new Error(`No track "${sourceTrackId}" to trigger the ducking.`);
	}

	const base = existing?.settings;
	const settings = {
		// dBFS: a quiet room sits near -50, speech near -20, so the default detects
		// speech without triggering on room tone.
		threshold: Math.max(
			-80,
			Math.min(0, num(d.threshold, base?.threshold ?? -30)),
		),
		// Fraction of the level removed, so 0.7 ducks to 30%.
		reduction: clamp01(d.reduction, base?.reduction ?? 0.7),
		attack: Math.max(0, Math.min(2, num(d.attack, base?.attack ?? 0.1))),
		release: Math.max(0, Math.min(5, num(d.release, base?.release ?? 0.3))),
		// Bridges the gaps between words so the bed doesn't pump on every pause.
		holdTime: Math.max(0, Math.min(5, num(d.holdTime, base?.holdTime ?? 0.2))),
	};

	const result = await withSynthHeartbeat(
		report,
		{
			phase: "ducking",
			message: `Analysing ${sourceTrackId} for speech`,
			progress: 20,
		},
		() =>
			applyDucking({
				clipId,
				sourceTrackId,
				settings,
				onProgress: (message) =>
					report({ phase: "ducking", message, progress: 50 }),
			}),
	);

	return { enabled: true, sourceTrackId, settings, ...result };
}

// ── photo layers and retouching ─────────────────────────────────────────────

const PHOTO_OPS = [
	"list",
	"open",
	"create",
	"addLayer",
	"removeLayer",
	"reorderLayers",
	"setLayer",
	"duplicateLayer",
	"retouch",
	"addAdjustment",
	"updateAdjustment",
	"removeAdjustment",
	"flatten",
	"export",
] as const;

/**
 * The eight adjustments `applyAdjustments` has a branch for, with the range each
 * one reads. Offering a ninth would store a setting nothing renders.
 */
const ADJUSTMENT_RANGES: Record<AdjustmentType, [number, number]> = {
	brightness: [-1, 1],
	contrast: [0, 2],
	saturation: [0, 2],
	temperature: [-1, 1],
	exposure: [-2, 2],
	highlights: [-1, 1],
	shadows: [-1, 1],
	vibrance: [-1, 1],
};
/**
 * Read an adjustment's strength, held inside the range the filter reads.
 *
 * Out-of-range is clamped rather than refused: contrast 5 is a reasonable thing
 * to ask for and the shader saturates anyway, so the useful answer is the
 * strongest legal value plus a result that says what was applied.
 */
function clampAdjustment(type: AdjustmentType, value: unknown): number {
	const [min, max] = ADJUSTMENT_RANGES[type];
	const asked = requireNum(value, "value", `editor_photo ${type}`);
	return Math.min(max, Math.max(min, asked));
}

/**
 * editor_photo — layered photo editing, and the composite that leaves as media.
 *
 * A photo project is a stack of layers over one image, with adjustments and
 * retouch strokes. None of it reaches a rendered frame until `export`, which
 * renders the composite into the media library as an ordinary image — that is
 * the op to end on, and the one an agent should verify.
 */
export async function editorPhoto(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = requireOneOf(args.op, PHOTO_OPS, "op", "editor_photo");

	const describe = (projectId: string) => {
		const project = s().getPhotoProject(projectId);
		if (!project) return null;
		return {
			photoProjectId: project.id,
			name: project.name,
			width: project.width,
			height: project.height,
			sourceMediaId: project.sourceMediaId ?? null,
			selectedLayerId: project.layers[project.selectedLayerIndex]?.id ?? null,
			// Bottom of the stack first, which is the composite's draw order, so an
			// index here means the same thing `reorderLayers` takes.
			layers: project.layers.map((layer, index) => ({
				layerId: layer.id,
				index,
				name: layer.name,
				type: layer.type,
				visible: layer.visible,
				locked: layer.locked,
				opacity: layer.opacity,
				blendMode: layer.blendMode,
				// A layer whose pixels have not loaded yet renders as nothing, and
				// that is worth seeing before blaming an adjustment.
				hasPixels: Boolean(layer.content),
				adjustments: layer.adjustments.map((a) => ({
					adjustmentId: a.id,
					type: a.type,
					enabled: a.enabled,
					value: (a.params as { value?: number } | undefined)?.value,
				})),
			})),
		};
	};

	const requireProject = (): string => {
		const projectId = requireStr(
			args.photoProjectId,
			"photoProjectId",
			`editor_photo ${op}`,
		);
		if (!s().getPhotoProject(projectId)) {
			const open = [...s().photoProjects.values()].map(
				(p) => `${p.id} (${p.name})`,
			);
			throw new Error(
				`No open photo project "${projectId}".${
					open.length > 0
						? ` Open: ${open.join(", ")}.`
						: " Open one with op:'open' on a media item."
				}`,
			);
		}
		return projectId;
	};

	const requireLayer = (projectId: string): string => {
		const layerId = requireStr(args.layerId, "layerId", `editor_photo ${op}`);
		const project = s().getPhotoProject(projectId);
		if (!project?.layers.some((l) => l.id === layerId)) {
			throw new Error(
				`No layer "${layerId}" in that photo project. op:'list' shows the stack.`,
			);
		}
		return layerId;
	};

	switch (op) {
		case "list": {
			const projectId = str(args.photoProjectId);
			if (projectId) return { ok: true, op, ...describe(requireProject()) };
			return {
				ok: true,
				op,
				photoProjects: [...s().photoProjects.keys()]
					.map((id) => describe(id))
					.filter(Boolean),
			};
		}

		case "open": {
			const mediaRef = requireStr(args.image, "image", "editor_photo open");
			let mediaId = mediaRef;
			// A URL has to become a library item first: a photo project's layers are
			// stored against media ids, so an unimported image could not be reloaded.
			if (!s().getMediaItem(mediaRef)) {
				const { blob } = await resolveInitImage(store, mediaRef);
				const contentType = blob.type || "image/png";
				mediaId = await importAndGetMediaId(
					store,
					new File([blob], `photo-${Date.now()}.${extFromMime(contentType)}`, {
						type: contentType,
					}),
				);
			}
			const opened = await s().editMediaAsPhoto(mediaId);
			if (!opened) {
				throw new Error(
					`Could not open "${mediaId}" for photo editing — its pixels are not available in this tab.`,
				);
			}
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				...describe(opened.id),
				nextStep:
					"Edit with op:'addLayer' / 'retouch' / 'addAdjustment', then op:'export' to render the composite back into the media library.",
			};
		}

		case "create": {
			const created = s().createPhotoProject(
				Math.round(num(args.width, 1080)),
				Math.round(num(args.height, 1080)),
				str(args.name, "Photo Edit"),
			);
			if (!created) throw new Error("Could not create the photo project");
			markMcpOwnsStore();
			return { ok: true, op, ...describe(created.id) };
		}

		case "addLayer": {
			const projectId = requireProject();
			// From an image, always. A layer with no pixels draws nothing and nothing
			// in this tool can paint into one, so an empty layer would be a stack
			// entry that can never affect the composite.
			const imageRef = requireStr(args.image, "image", "editor_photo addLayer");
			const { blob } = await resolveInitImage(store, imageRef);
			const bitmap = await createImageBitmap(blob);
			const before = new Set(
				(s().getPhotoProject(projectId)?.layers ?? []).map((l) => l.id),
			);
			const updated = await s().addPhotoLayerFromImage(projectId, bitmap, {
				name: str(args.name) || undefined,
				opacity:
					args.opacity === undefined ? undefined : clamp01(args.opacity, 1),
				blendMode:
					args.blendMode === undefined
						? undefined
						: requireOneOf(args.blendMode, PHOTO_BLEND_MODES, "blendMode", op),
			});
			if (!updated) throw new Error("Could not add the layer");
			return {
				ok: true,
				op,
				layerId: updated.layers.find((l) => !before.has(l.id))?.id,
				...describe(projectId),
			};
		}

		case "removeLayer": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			if (!s().removePhotoLayer(projectId, layerId)) {
				throw new Error("Could not remove the layer");
			}
			return { ok: true, op, ...describe(projectId) };
		}

		case "reorderLayers": {
			const projectId = requireProject();
			const from = Math.round(requireNum(args.fromIndex, "fromIndex", op));
			const to = Math.round(requireNum(args.toIndex, "toIndex", op));
			if (!s().reorderPhotoLayers(projectId, from, to)) {
				throw new Error(
					`Could not move layer ${from} to ${to} — indices are 0-based from the bottom of the stack.`,
				);
			}
			return { ok: true, op, ...describe(projectId) };
		}

		case "setLayer": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const changed: string[] = [];
			if (args.visible !== undefined) {
				s().setPhotoLayerVisibility(projectId, layerId, args.visible === true);
				changed.push("visible");
			}
			if (args.opacity !== undefined) {
				s().setPhotoLayerOpacity(projectId, layerId, clamp01(args.opacity, 1));
				changed.push("opacity");
			}
			if (args.blendMode !== undefined) {
				s().setPhotoLayerBlendMode(
					projectId,
					layerId,
					requireOneOf(args.blendMode, PHOTO_BLEND_MODES, "blendMode", op),
				);
				changed.push("blendMode");
			}
			if (args.name !== undefined) {
				s().renamePhotoLayer(
					projectId,
					layerId,
					requireStr(args.name, "name", op),
				);
				changed.push("name");
			}
			if (args.locked !== undefined) {
				s().setPhotoLayerLocked(projectId, layerId, args.locked === true);
				changed.push("locked");
			}
			if (args.active === true) {
				s().selectPhotoLayer(projectId, layerId);
				changed.push("active");
			}
			if (changed.length === 0) {
				throw new Error(
					"setLayer needs at least one of visible, opacity, blendMode, name, locked, active.",
				);
			}
			return { ok: true, op, layerId, changed, ...describe(projectId) };
		}

		case "duplicateLayer": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const before = new Set(
				(s().getPhotoProject(projectId)?.layers ?? []).map((l) => l.id),
			);
			const updated = s().duplicatePhotoLayer(projectId, layerId);
			if (!updated) throw new Error("Could not duplicate the layer");
			return {
				ok: true,
				op,
				layerId: updated.layers.find((l) => !before.has(l.id))?.id,
				...describe(projectId),
			};
		}

		case "retouch": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const tool = requireOneOf(args.tool, RETOUCH_TOOLS, "tool", "retouch");
			const project = s().getPhotoProject(projectId);
			// Pixel coordinates on the layer, because that is what the brush works
			// in; a normalized point would silently land in the corner on a
			// non-square photo.
			const x = Math.round(requireNum(args.x, "x", "retouch"));
			const y = Math.round(requireNum(args.y, "y", "retouch"));
			if (
				project &&
				(x < 0 || y < 0 || x > project.width || y > project.height)
			) {
				throw new Error(
					`(${x}, ${y}) is outside the ${project.width}x${project.height} image. x and y are pixels from the top-left.`,
				);
			}
			if (tool === "cloneStamp") {
				// Clone stamp copies from somewhere else in the image, so without a
				// source there is nothing to paint with.
				const { getRetouchingEngine } = await import("@actioneditor/core");
				const engine = getRetouchingEngine();
				const sourceX = args.sourceX;
				const sourceY = args.sourceY;
				if (typeof sourceX === "number" && typeof sourceY === "number") {
					engine.setCloneSource(Math.round(sourceX), Math.round(sourceY));
				} else if (!engine.getCloneSource()) {
					throw new Error(
						"cloneStamp needs sourceX and sourceY — the point to copy pixels from.",
					);
				}
			}
			report({ phase: "retouch", message: `Running ${tool}…`, progress: 40 });
			const updated = await s().applyPhotoRetouch(
				projectId,
				layerId,
				tool,
				{ x, y },
				typeof args.radius === "number" ? Math.max(1, args.radius) : undefined,
			);
			if (!updated) throw new Error(`${tool} failed`);
			const layer = updated.layers.find((l) => l.id === layerId);
			return {
				ok: true,
				op,
				tool,
				layerId,
				at: { x, y },
				// A locked layer is skipped rather than failed, so say which happened.
				applied: layer?.locked !== true,
				...(layer?.locked === true
					? {
							warning: `Layer "${layer.name}" is locked, so nothing was painted.`,
						}
					: {}),
				...describe(projectId),
			};
		}

		case "addAdjustment": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const type = requireOneOf(
				args.type,
				ADJUSTMENT_TYPES,
				"type",
				"addAdjustment",
			);
			const value = clampAdjustment(type, args.value);
			const before = new Set(
				(
					s()
						.getPhotoProject(projectId)
						?.layers.find((l) => l.id === layerId)?.adjustments ?? []
				).map((a) => a.id),
			);
			const updated = s().addPhotoAdjustment(projectId, layerId, type, {
				value,
			});
			if (!updated) throw new Error(`Could not add a ${type} adjustment`);
			const added = updated.layers
				.find((l) => l.id === layerId)
				?.adjustments.find((a) => !before.has(a.id));
			return {
				ok: true,
				op,
				adjustmentId: added?.id,
				type,
				value,
				...describe(projectId),
				nextStep:
					"Adjustments render in the composite, so op:'export' is what makes them visible on the timeline.",
			};
		}

		case "updateAdjustment": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const adjustmentId = requireStr(args.adjustmentId, "adjustmentId", op);
			const existing = s()
				.getPhotoProject(projectId)
				?.layers.find((l) => l.id === layerId)
				?.adjustments.find((a) => a.id === adjustmentId);
			if (!existing) {
				throw new Error(
					`No adjustment "${adjustmentId}" on that layer. op:'list' shows their ids.`,
				);
			}
			const value = clampAdjustment(
				existing.type as AdjustmentType,
				args.value,
			);
			if (
				!s().updatePhotoAdjustment(projectId, layerId, adjustmentId, { value })
			) {
				throw new Error(`Could not update "${adjustmentId}"`);
			}
			return { ok: true, op, adjustmentId, value, ...describe(projectId) };
		}

		case "removeAdjustment": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const adjustmentId = requireStr(args.adjustmentId, "adjustmentId", op);
			if (!s().removePhotoAdjustment(projectId, layerId, adjustmentId)) {
				throw new Error(`No adjustment "${adjustmentId}" on that layer`);
			}
			return { ok: true, op, adjustmentId, ...describe(projectId) };
		}

		case "flatten": {
			const projectId = requireProject();
			report({ phase: "flatten", message: "Baking the layers…", progress: 40 });
			const flattened = await s().flattenPhotoProject(projectId);
			if (!flattened) throw new Error("Could not flatten the photo project");
			return {
				ok: true,
				op,
				...describe(projectId),
				nextStep: "op:'export' puts the flattened image in the media library.",
			};
		}

		case "export": {
			const projectId = requireProject();
			report({
				phase: "render",
				message: "Rendering the composite…",
				progress: 30,
			});
			const item = await s().exportPhotoToMediaLibrary(projectId);
			if (!item) throw new Error("Could not render the composite");

			// Uploaded like any other generated media, so a saved template can fetch
			// the pixels back in a tab that never had this photo project.
			let url: string | undefined;
			const blob = item.blob ?? undefined;
			if (blob) {
				report({ phase: "upload", message: "Uploading…", progress: 70 });
				const { uploadMediaBlob } = await import(
					"@/lib/editor/export-bridge"
				);
				const contentType = blob.type || "image/png";
				url = await uploadMediaBlob({
					blob,
					filename: `photo-${Date.now()}.${extFromMime(contentType)}`,
					contentType,
					templateId: "editor-photo",
					context,
				});
				setMediaOriginalUrl(store, item.id, url);
			}

			const replaceMediaId = str(args.replaceMediaId);
			const replacedClips: string[] = [];
			if (replaceMediaId) {
				// The round trip that makes photo editing useful on an existing edit:
				// swap the source under the clips already on the timeline rather than
				// asking the caller to re-place and re-position them.
				for (const clipId of clipsUsingMedia(store, replaceMediaId)) {
					if (s().swapClipMedia(clipId, item.id)) replacedClips.push(clipId);
				}
			}

			let clipId: string | undefined;
			let trackId: string | undefined;
			let start: number | undefined;
			let duration: number | undefined;
			if (args.add === true) {
				start = Math.max(0, num(args.start, 0));
				duration = Math.max(0.1, num(args.duration, 5));
				// The track, the clip and its length are one undo step.
				const history = s().actionHistory;
				history.beginGroup("Add photo");
				try {
					trackId =
						str(args.trackId) || (await addTrackAndGet(store, "image", 0));
					clipId = await addClipAndGet(store, trackId, item.id, start);
					setClipTiming(store, clipId, start, duration, 0);
				} finally {
					history.endGroup();
				}
				bumpTimelineDuration(store, start + duration);
			}

			markMcpOwnsStore();
			report({ phase: "done", message: "Composite exported", progress: 100 });
			return {
				ok: true,
				op,
				mediaId: item.id,
				name: item.name,
				...(url ? { url } : {}),
				added: args.add === true,
				...(clipId ? { clipId, trackId, start, duration } : {}),
				...(replaceMediaId ? { replaceMediaId, replacedClips } : {}),
				nextStep:
					"Confirm it with editor_render_preview — the rendered frame is the only proof the retouch and adjustments landed.",
			};
		}
	}
}

// ── AI Scenes & AI Images ────────────────────────────────────────────────────

const AI_SCENE_OPS = [
	"get",
	"create",
	"set",
	"add_hop",
	"remove_hop",
	"reorder_hops",
	"import",
	"composeStill",
	"generate",
	"regenerate",
	"delete",
] as const;

/**
 * `localMotion` off the args, or undefined when the caller said nothing about it.
 *
 * Undefined has to stay distinguishable from an empty object: patching in `{}`
 * would look like a deliberate reset of a scene's drift to the defaults.
 */
function localMotionArg(
	args: Record<string, unknown>,
): LocalMotionSettings | undefined {
	const raw = args.localMotion;
	if (!raw || typeof raw !== "object") return undefined;
	const source = raw as Record<string, unknown>;
	const settings: LocalMotionSettings = {};
	if (typeof source.strengthX === "number")
		settings.strengthX = source.strengthX;
	if (typeof source.strengthY === "number")
		settings.strengthY = source.strengthY;
	if (typeof source.fps === "number") settings.fps = source.fps;
	return Object.keys(settings).length > 0 ? settings : undefined;
}

/**
 * Author a timeline AI Scene: the same recipe the Inspector edits.
 *
 * Every op here goes through `ai-scene-actions` / `ai-scene-generate`, which is
 * what keeps an agent and a person editing the same scene under one set of
 * rules — "add a hop" packs the group the same way in both, and a duration typed
 * by either one lands on both the clip and the recipe.
 */
export async function editorAiScene(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	await getStoreForMutation();
	const { applyOpenPipelineBrandToPrompt } = await import(
		"../stores/pipeline-brand-guide-store"
	);
	const brandedMotion = (raw: unknown) => {
		const t = str(raw);
		return t ? applyOpenPipelineBrandToPrompt(t) : undefined;
	};
	const op = requireOneOf(args.op, AI_SCENE_OPS, "op", "editor_ai_scene");
	const actions = await import("./ai-scene-actions");
	const generate = await import("./ai-scene-generate");
	const ext = await import("../editor/ai-scene-ext");
	const { findSceneForClip } = await import("@/lib/ai-scene/group");

	/** Resolve the scene from either `sceneId` or any of its `clipId`s. */
	const resolve = () => {
		const recipes = ext.readAiRecipes();
		const sceneId = str(args.sceneId);
		if (sceneId) {
			const scene = recipes.aiScenes[sceneId];
			if (!scene) throw new Error(`No AI Scene ${sceneId}`);
			return { sceneId, scene };
		}
		const clipId = str(args.clipId);
		if (clipId) {
			const owner = findSceneForClip(recipes.aiScenes, clipId);
			if (owner) return owner;
			throw new Error(
				`Clip ${clipId} is not part of an AI Scene. Use op:"create" to start one, or editor_ai_scene op:"import" to place existing hops.`,
			);
		}
		throw new Error("sceneId or clipId is required");
	};

	/** The hop addressed by `clipId` or `hopIndex`, defaulting to the last one. */
	const hopOf = (scene: { segments: Array<{ clipId: string }> }) => {
		const clipId = str(args.clipId);
		if (clipId && scene.segments.some((s) => s.clipId === clipId))
			return clipId;
		if (typeof args.hopIndex === "number") {
			const hop = scene.segments[Math.round(args.hopIndex)];
			if (!hop) throw new Error(`No hop at index ${args.hopIndex}`);
			return hop.clipId;
		}
		const last = scene.segments[scene.segments.length - 1];
		if (!last) throw new Error("This scene has no segments");
		return last.clipId;
	};

	const describe = (sceneId: string) => {
		const scene = ext.readAiRecipes().aiScenes[sceneId];
		if (!scene) return { sceneId, deleted: true as const };
		return {
			sceneId,
			mode: scene.mode,
			...(scene.localMotion ? { localMotion: scene.localMotion } : {}),
			clipIds: scene.clipIds,
			segments: scene.segments,
			...(scene.selectedAvatars
				? { selectedAvatars: scene.selectedAvatars }
				: {}),
			...(scene.selectedObjects
				? { selectedObjects: scene.selectedObjects }
				: {}),
			...(scene.layout ? { layout: scene.layout } : {}),
			...(scene.voiceId ? { voiceId: scene.voiceId } : {}),
			...(scene.sourceGenerationId
				? { sourceGenerationId: scene.sourceGenerationId }
				: {}),
		};
	};

	switch (op) {
		case "get": {
			const { sceneId } = resolve();
			return { ok: true, op, ...describe(sceneId) };
		}

		case "create": {
			const mode =
				args.mode === "i2v" || args.mode === "local" ? args.mode : "t2v";
			const created = await actions.createAiScene({
				trackId: str(args.trackId) || undefined,
				startTime: num(args.start, 0),
				mode,
				localMotion: localMotionArg(args),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				motionPrompt: brandedMotion(args.motionPrompt),
				script: str(args.script) || undefined,
				voiceId: str(args.voiceId) || undefined,
				speakerAvatarId: str(args.speakerAvatarId) || undefined,
				startFrameUrl: str(args.startFrameUrl) || undefined,
				endFrameUrl: str(args.endFrameUrl) || undefined,
				selectedAvatars: recordOfStrings(args.selectedAvatars),
				selectedObjects: recordOfStrings(args.selectedObjects),
				layout:
					args.layout === "alternate" || args.layout === "shared_scene"
						? args.layout
						: undefined,
			});
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				...describe(created.sceneId),
				clipId: created.clipId,
				trackId: created.trackId,
				nextStep:
					'Fill in the recipe with op:"set" if anything is missing, then op:"generate". Missing avatars/objects/voices are created with avatar_create / object_create / ai_create_cloned_voice.',
			};
		}

		case "set": {
			const { sceneId, scene } = resolve();
			const sceneePatch: Record<string, unknown> = {};
			if (args.mode === "t2v" || args.mode === "i2v" || args.mode === "local") {
				sceneePatch.mode = args.mode;
			}
			const localMotion = localMotionArg(args);
			if (localMotion) sceneePatch.localMotion = localMotion;
			if (args.layout === "alternate" || args.layout === "shared_scene") {
				sceneePatch.layout = args.layout;
			}
			if (typeof args.voiceId === "string") sceneePatch.voiceId = args.voiceId;
			if (typeof args.avatarId === "string")
				sceneePatch.avatarId = args.avatarId;
			const avatarsMap = recordOfStrings(args.selectedAvatars);
			if (avatarsMap) sceneePatch.selectedAvatars = avatarsMap;
			const objectsMap = recordOfStrings(args.selectedObjects);
			if (objectsMap) sceneePatch.selectedObjects = objectsMap;
			if (Object.keys(sceneePatch).length > 0) {
				actions.patchAiSceneMeta(sceneId, sceneePatch);
			}

			// Hop-level fields only apply when the caller named a hop, so a
			// scene-wide `set` cannot silently rewrite segment 1's prompt.
			const hopFields = [
				"motionPrompt",
				"script",
				"speakerAvatarId",
				"startFrameUrl",
				"endFrameUrl",
			] as const;
			const touchesHop =
				hopFields.some((k) => typeof args[k] === "string") ||
				typeof args.durationSec === "number" ||
				(typeof args.hopVoiceId === "string" && args.hopVoiceId.length > 0);
			if (touchesHop) {
				const clipId = hopOf(scene);
				const patch: Record<string, unknown> = {};
				for (const key of hopFields) {
					if (typeof args[key] === "string") {
						const v =
							key === "motionPrompt" ? brandedMotion(args[key]) : args[key];
						patch[key] = v || undefined;
					}
				}
				if (typeof args.hopVoiceId === "string")
					patch.voiceId = args.hopVoiceId;
				if (Object.keys(patch).length > 0) {
					actions.patchAiSceneSegment(sceneId, clipId, patch);
				}
				if (typeof args.durationSec === "number") {
					actions.setAiSceneHopDuration(sceneId, clipId, args.durationSec);
				}
			}
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				...describe(sceneId),
				nextStep:
					'Recipe only — nothing renders until op:"generate" (or op:"regenerate" for a hop that already has video).',
			};
		}

		case "add_hop": {
			const { sceneId } = resolve();
			const added = await actions.addAiSceneHop(sceneId, {
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				motionPrompt: brandedMotion(args.motionPrompt),
				script: str(args.script) || undefined,
				voiceId: str(args.voiceId) || undefined,
				speakerAvatarId: str(args.speakerAvatarId) || undefined,
				startFrameUrl: str(args.startFrameUrl) || undefined,
				endFrameUrl: str(args.endFrameUrl) || undefined,
				index:
					typeof args.sortOrder === "number"
						? Math.round(args.sortOrder)
						: undefined,
			});
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				clipId: added.clipId,
				...describe(sceneId),
				nextStep:
					'The hop is a placeholder until op:"generate" runs it. Its start still defaults to the previous hop\'s last frame so the cut is invisible.',
			};
		}

		case "remove_hop": {
			const { sceneId, scene } = resolve();
			const clipId = hopOf(scene);
			await actions.removeAiSceneHop(sceneId, clipId);
			markMcpOwnsStore();
			return { ok: true, op, removedClipId: clipId, ...describe(sceneId) };
		}

		case "reorder_hops": {
			const { sceneId, scene } = resolve();
			const order = Array.isArray(args.clipIds)
				? (args.clipIds as unknown[]).map((v) => String(v))
				: Array.isArray(args.order)
					? (args.order as unknown[])
							.map((v) => scene.segments[Math.round(Number(v))]?.clipId)
							.filter((v): v is string => Boolean(v))
					: [];
			if (order.length === 0) {
				throw new Error("clipIds[] (or order[] of hop indexes) is required");
			}
			actions.reorderAiSceneHops(sceneId, order);
			markMcpOwnsStore();
			return { ok: true, op, ...describe(sceneId) };
		}

		case "import": {
			const hops = Array.isArray(args.hops)
				? (args.hops as Array<Record<string, unknown>>)
						.map((hop) => ({
							url: str(hop.url),
							durationSec:
								typeof hop.durationSec === "number" ? hop.durationSec : null,
							motionPrompt: str(hop.motionPrompt) || null,
							script: str(hop.script) || null,
							startFrameUrl: str(hop.startFrameUrl) || null,
							endFrameUrl: str(hop.endFrameUrl) || null,
							lastFrameUrl: str(hop.lastFrameUrl) || null,
						}))
						.filter((hop) => hop.url)
				: [];
			if (hops.length === 0) {
				throw new Error(
					"hops[] with at least one { url } is required. Read past hops from the generations API, or pass a joined output's clipUrls.",
				);
			}
			const imported = await actions.importAiSceneFromHops({
				hops,
				trackId: str(args.trackId) || undefined,
				startTime: num(args.start, 0),
				sourceGenerationId: str(args.generationId) || undefined,
				sourceOutputId: str(args.outputId) || undefined,
			});
			markMcpOwnsStore();
			return { ok: true, op, ...describe(imported.sceneId) };
		}

		case "composeStill": {
			const { sceneId, scene } = resolve();
			const clipId = hopOf(scene);
			const images = Array.isArray(args.images)
				? (args.images as unknown[]).map((v) => String(v)).filter(Boolean)
				: [
						...Object.values(scene.selectedAvatars ?? {}),
						...Object.values(scene.selectedObjects ?? {}),
					];
			const prompt = applyOpenPipelineBrandToPrompt(
				requireStr(args.prompt, "prompt", "editor_ai_scene"),
			);
			if (images.length === 0) {
				throw new Error(
					'Nothing to compose from. Pass images[], or choose avatar/object stills first with op:"set" selectedAvatars / selectedObjects.',
				);
			}
			// A guest has no account for the compose API: say so before any request.
			if (!getEditorHost().compute.cloud) {
				const { guestNeedsAccountMessage } = await import("@/lib/mcp/account-asks");
				throw new Error(guestNeedsAccountMessage('Composing a still (editor_ai_scene op "composeStill")'));
			}
			report({ phase: "compose", message: "Composing still…", progress: 10 });
			const res = await fetch("/api/ai-content/compose", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
				body: JSON.stringify({
					prompt,
					images,
					width: num(args.width, 768),
					height: num(args.height, 1024),
					keepScene: args.keepScene !== false,
					...(args.removeBackground === true ? { removeBackground: true } : {}),
				}),
			});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || "Compose failed");
			if (json.status === "running" && json.jobId) {
				return {
					ok: true,
					op,
					status: "running",
					jobId: json.jobId,
					sceneId,
					clipId,
					nextStep:
						'Poll mcp_job_status, then write the returned url onto the hop with op:"set" startFrameUrl (or endFrameUrl).',
				};
			}
			if (!json.url) throw new Error("Compose finished without an image.");
			const slot = args.slot === "end" ? "endFrameUrl" : "startFrameUrl";
			actions.patchAiSceneSegment(sceneId, clipId, { [slot]: json.url });
			markMcpOwnsStore();
			return { ok: true, op, url: json.url, slot, ...describe(sceneId) };
		}

		case "generate":
		case "regenerate": {
			const { sceneId, scene } = resolve();
			// No hop named and nothing rendered yet means "run the whole scene",
			// which is what an agent that just built one actually wants.
			const targets =
				str(args.clipId) || typeof args.hopIndex === "number"
					? [hopOf(scene)]
					: scene.segments
							.filter((s) => op === "regenerate" || !s.outputUrl)
							.map((s) => s.clipId);
			if (targets.length === 0) {
				return {
					ok: true,
					op,
					...describe(sceneId),
					nextStep:
						'Every segment already has video. Use op:"regenerate" with clipId or hopIndex to re-render one.',
				};
			}
			// draft | standard | final, the editor_animate_scene tiers; the old
			// fast | full still arrive and fold into draft | standard. Omitted
			// leaves the tier to the worker.
			const quality = aiSceneQuality(args.quality);
			const jobs: Array<{ clipId: string; jobId: string | null }> = [];
			for (const clipId of targets) {
				const result = await generate.generateAiSceneHop({
					sceneId,
					clipId,
					regenerate: op === "regenerate",
					...(quality ? { quality } : {}),
				});
				jobs.push({ clipId, jobId: result.jobId });
			}
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				status: "running",
				sceneId,
				jobs,
				jobId: jobs[0]?.jobId ?? null,
				...(quality ? { quality } : {}),
				nextStep:
					'Poll mcp_job_status for each jobId. When they finish, call editor_ai_scene op:"get" — the finished MP4s land on the timeline automatically and lastFrameUrl is stamped for chaining.',
			};
		}

		case "delete": {
			const { sceneId } = resolve();
			await actions.deleteAiScene(sceneId);
			markMcpOwnsStore();
			return { ok: true, op, sceneId, deleted: true };
		}
	}
}

const AI_IMAGE_OPS = ["get", "create", "set", "generate", "delete"] as const;

/**
 * Author a timeline AI Image: a still with a recipe behind it.
 *
 * `compose` is the mode that justifies keeping a recipe at all — one avatar,
 * some objects, a background and a sentence tying them together is a request
 * nobody wants to retype to change one word of.
 */
export async function editorAiImage(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	await getStoreForMutation();
	const op = requireOneOf(args.op, AI_IMAGE_OPS, "op", "editor_ai_image");
	const actions = await import("./ai-scene-actions");
	const ext = await import("../editor/ai-scene-ext");

	const clipIdOf = () => requireStr(args.clipId, "clipId", "editor_ai_image");
	const recipeOf = (clipId: string) => {
		const recipe = ext.readAiRecipes().aiImages[clipId];
		if (!recipe) throw new Error(`Clip ${clipId} has no AI Image recipe`);
		return recipe;
	};

	switch (op) {
		case "get": {
			const clipId = clipIdOf();
			return { ok: true, op, clipId, recipe: recipeOf(clipId) };
		}

		case "create": {
			const mode =
				args.mode === "i2i" || args.mode === "compose" ? args.mode : "t2i";
			const created = await actions.createAiImage({
				trackId: str(args.trackId) || undefined,
				startTime: num(args.start, 0),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				recipe: {
					mode,
					prompt: str(args.prompt),
					...(str(args.avatarId) ? { avatarId: str(args.avatarId) } : {}),
					...(str(args.avatarImageUrl)
						? { avatarImageUrl: str(args.avatarImageUrl) }
						: {}),
					...(Array.isArray(args.objectIds)
						? { objectIds: (args.objectIds as unknown[]).map((v) => String(v)) }
						: {}),
					...(Array.isArray(args.objectImageUrls)
						? {
								objectImageUrls: (args.objectImageUrls as unknown[]).map((v) =>
									String(v),
								),
							}
						: {}),
					...(Array.isArray(args.extraImageUrls)
						? {
								extraImageUrls: (args.extraImageUrls as unknown[]).map((v) =>
									String(v),
								),
							}
						: {}),
					...(str(args.initImageUrl)
						? { initImageUrl: str(args.initImageUrl) }
						: {}),
					width: num(args.width, 768),
					height: num(args.height, 1024),
					status: "idle",
				},
			});
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				clipId: created.clipId,
				trackId: created.trackId,
				recipe: recipeOf(created.clipId),
				nextStep:
					'The clip is a placeholder until op:"generate" runs it. Compose mode needs at least one reference image.',
			};
		}

		case "set": {
			const clipId = clipIdOf();
			recipeOf(clipId);
			const patch: Record<string, unknown> = {};
			if (
				args.mode === "t2i" ||
				args.mode === "i2i" ||
				args.mode === "compose"
			) {
				patch.mode = args.mode;
			}
			for (const key of [
				"prompt",
				"avatarId",
				"avatarImageUrl",
				"initImageUrl",
			] as const) {
				if (typeof args[key] === "string") patch[key] = args[key];
			}
			for (const key of [
				"objectIds",
				"objectImageUrls",
				"extraImageUrls",
			] as const) {
				if (Array.isArray(args[key])) {
					patch[key] = (args[key] as unknown[]).map((v) => String(v));
				}
			}
			for (const key of ["width", "height", "strength"] as const) {
				if (typeof args[key] === "number") patch[key] = args[key];
			}
			actions.patchAiImage(clipId, patch);
			if (typeof args.durationSec === "number") {
				actions.setAiImageDuration(clipId, args.durationSec);
			}
			markMcpOwnsStore();
			return { ok: true, op, clipId, recipe: recipeOf(clipId) };
		}

		case "generate": {
			const clipId = clipIdOf();
			const recipe = recipeOf(clipId);
			if (!recipe.prompt.trim()) throw new Error("The recipe has no prompt");
			const references =
				recipe.mode === "i2i"
					? [recipe.initImageUrl].filter((v): v is string => Boolean(v))
					: [
							...(recipe.avatarImageUrl ? [recipe.avatarImageUrl] : []),
							...(recipe.objectImageUrls ?? []),
							...(recipe.extraImageUrls ?? []),
						];
			if (recipe.mode !== "t2i" && references.length === 0) {
				throw new Error(
					'This mode needs reference images. Set avatarImageUrl / objectImageUrls / extraImageUrls with op:"set", or switch mode to "t2i".',
				);
			}
			report({ phase: "generate", message: "Generating image…", progress: 10 });
			const res =
				recipe.mode === "t2i"
					? await fetch("/api/ai-content/generate-image", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								prompt: recipe.prompt,
								shape:
									(recipe.width ?? 1024) > (recipe.height ?? 1024)
										? "landscape"
										: (recipe.width ?? 1024) < (recipe.height ?? 1024)
											? "portrait"
											: "square",
								count: 1,
							}),
						})
					: await fetch("/api/ai-content/compose", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
							body: JSON.stringify({
								prompt: recipe.prompt,
								images: references,
								width: recipe.width ?? 768,
								height: recipe.height ?? 1024,
							}),
						});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				kept?: Array<{ url: string }>;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || "Generate failed");
			if (json.status === "running" && json.jobId) {
				actions.patchAiImage(clipId, { status: "pending", jobId: json.jobId });
				return {
					ok: true,
					op,
					status: "running",
					jobId: json.jobId,
					clipId,
					nextStep:
						'Poll mcp_job_status, then call editor_ai_image op:"generate" again is NOT needed — instead pass the finished url to editor_add_media, or re-open the editor so the still lands on its clip.',
				};
			}
			const url = json.url ?? json.kept?.[0]?.url;
			if (!url) throw new Error("Generate finished without an image.");
			await actions.landAiImageMedia({ clipId, url });
			markMcpOwnsStore();
			return { ok: true, op, clipId, url, recipe: recipeOf(clipId) };
		}

		case "delete": {
			const clipId = clipIdOf();
			await actions.deleteAiImage(clipId);
			markMcpOwnsStore();
			return { ok: true, op, clipId, deleted: true };
		}
	}
}

/** `{ id: url }` maps arrive from MCP as loose JSON; keep only string pairs. */
function recordOfStrings(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (typeof raw === "string" && raw.trim()) out[key] = raw.trim();
	}
	return out;
}

const SET_TOUR_NAME_PREFIX = "Set tour";

/** Listing video from a Set: one Scene3D, room GLBs swapped at portal times. */
export async function setBuildTour(
	args: Record<string, unknown>,
	context: MediaEditorContext,
) {
	const setId = requireStr(args.setId, "setId", "set_build_tour");
	// A set kept in this browser (a guest's, or "Keep on this computer") is read here.
	const { libraryFetch } = await import("./local-library");
	const res = await libraryFetch(`/api/sets/${encodeURIComponent(setId)}`, {
		credentials: "include",
	});
	const json = (await res.json()) as {
		error?: string;
		set?: {
			name: string;
			rooms: Array<{
				id: string;
				name: string;
				glbUrl: string | null;
				originMeters: { x: number; y: number; z: number };
			}>;
			placements: Array<{
				id: string;
				kind: string;
				refId: string;
				roomId: string;
				x: number;
				y: number;
				z: number;
				rotationY: number;
				scale: number;
			}>;
			walkerAvatarId: string | null;
			startRoomId: string | null;
		};
	};
	if (!res.ok || !json.set) throw new Error(json.error || "Set not found");
	const set = json.set;
	const { buildTourPath, tourDurationSec } = await import(
		"@/lib/sets/tour-path"
	);
	const path = buildTourPath(
		{ rooms: set.rooms as never, placements: set.placements as never },
		set.startRoomId,
	);
	if (path.length === 0) {
		throw new Error("Add and bake at least one room before set_build_tour.");
	}
	const duration = Math.max(2, tourDurationSec(path));

	const store = await getStoreForMutation();
	const { sceneEngine } = await import("@actioneditor/core");
	for (const scene of sceneEngine.getAllSceneClips()) {
		if ((scene.name ?? "").startsWith(SET_TOUR_NAME_PREFIX)) {
			store.getState().deleteSceneClip(scene.id);
		}
	}

	const first = path[0];
	const scene = await editorAddScene3d({
		op: "add",
		name: `${SET_TOUR_NAME_PREFIX} ${set.name}`,
		start: 0,
		duration,
		width: 1,
		height: 1,
		x: 0.5,
		y: 0.5,
		cameraX: first.position.x,
		cameraY: first.position.y,
		cameraZ: first.position.z,
		lookAtX: first.lookAt.x,
		lookAtY: first.lookAt.y,
		lookAtZ: first.lookAt.z,
		ambient: 0.5,
	});

	let cursor = 0;
	for (const waypoint of path) {
		const room = set.rooms.find((r) => r.id === waypoint.roomId);
		if (room?.glbUrl) {
			await editorAddObject3d({
				sceneId: scene.sceneId,
				name: `${SET_TOUR_NAME_PREFIX} room ${room.name}`,
				kind: "glb",
				modelUrl: room.glbUrl,
				start: cursor,
				duration: Math.max(0.1, waypoint.durationSec),
				x: room.originMeters.x,
				y: room.originMeters.y,
				z: room.originMeters.z,
			});
		}
		cursor += waypoint.durationSec;
	}

	cursor = 0;
	const keyframes: Array<{ time: number; property: string; value: number }> =
		[];
	for (const waypoint of path) {
		keyframes.push(
			{
				time: cursor,
				property: "camera.position.x",
				value: waypoint.position.x,
			},
			{
				time: cursor,
				property: "camera.position.y",
				value: waypoint.position.y,
			},
			{
				time: cursor,
				property: "camera.position.z",
				value: waypoint.position.z,
			},
			{
				time: cursor,
				property: "camera.pointOfInterest.x",
				value: waypoint.lookAt.x,
			},
			{
				time: cursor,
				property: "camera.pointOfInterest.y",
				value: waypoint.lookAt.y,
			},
			{
				time: cursor,
				property: "camera.pointOfInterest.z",
				value: waypoint.lookAt.z,
			},
		);
		cursor += waypoint.durationSec;
	}
	await editorSetKeyframes({
		clipId: scene.sceneId,
		keyframes,
		replace: true,
	});

	if (set.walkerAvatarId) {
		const avatarRes = await fetch(
			`/api/avatars/${encodeURIComponent(set.walkerAvatarId)}`,
			{
				credentials: "include",
			},
		);
		const avatarJson = (await avatarRes.json()) as {
			avatar?: { modelUrl?: string | null };
		};
		const modelUrl = avatarJson.avatar?.modelUrl;
		if (modelUrl) {
			const walker = await editorAddObject3d({
				sceneId: scene.sceneId,
				name: `${SET_TOUR_NAME_PREFIX} walker`,
				kind: "avatar",
				modelUrl,
				start: 0,
				duration,
				x: first.position.x,
				y: first.position.y - 1.6,
				z: first.position.z,
			});
			await editorAddObject3d({
				op: "take",
				clipId: walker.clipId,
				gait: "walk",
				start: 0,
				path: path.map((w, i) => ({
					x: w.position.x,
					y: w.position.y - 1.6,
					z: w.position.z,
					t: path.slice(0, i).reduce((s, p) => s + p.durationSec, 0),
				})),
			});
		}
	}

	bumpTimelineDuration(store, duration);

	let ambientSoundId: string | null = null;
	let ambientWarning: string | undefined;
	try {
		const { SET_TOUR_AMBIENT_SOUND_ID } = await import("@/lib/sets/types");
		// Through the handler's context (the guest editor's for a guest).
		await editorAddSound(context, {
			op: "add",
			soundId: SET_TOUR_AMBIENT_SOUND_ID,
			start: 0,
			duration,
			volume: 0.28,
		});
		ambientSoundId = SET_TOUR_AMBIENT_SOUND_ID;
	} catch (e) {
		ambientWarning =
			e instanceof Error ? e.message : "Could not add interior ambient";
	}

	return {
		ok: true,
		sceneId: scene.sceneId,
		durationSec: duration,
		waypoints: path.length,
		ambientSoundId,
		...(ambientWarning ? { ambientWarning } : {}),
		nextStep: {
			tool: "editor_render_preview",
			label: "Preview the listing walkthrough",
		},
	};
}

// ─── The person's own GPU machine (Settings → My GPU) ───────────────────────

/** The tools a connected GPU machine runs from this tab, and the machine job each becomes. */
export const MACHINE_TOOL_KINDS: Readonly<Record<string, string>> = {
	editor_generate_image: "txt2img",
	editor_compose_image: "image_edit",
	editor_animate_image: "i2v",
	// Wan 2.2 S2V in Local AI (desktop app): the tab speaks the script, the computer moves the still with it.
	// A silent backend "t2v" scene is Text to video instead (machineKindFor).
	editor_animate_scene: "talking_scene",
	// The box's street interview, run whole by the desktop's job host (stage 7). Only this computer's
	// Local AI, only once D19 is met (lib/desktop/comfy/fleet-job.ts tabRunsInterviewLocally).
	editor_interview: "interview",
};

/** `videoModel: "wan-5b"`: Wan 2.2 TI2V 5B instead of the 14B (silent clips only). */
function wantsWan5bModel(args: Record<string, unknown>): boolean {
	return str(args.videoModel).trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

/** A silent scene invented from its prompt (backend t2v, no script, cast or clip): Local AI's Text to video. */
function localTextToVideo(args: Record<string, unknown>): boolean {
	if (str(args.backend).trim().toLowerCase() !== "t2v") return false;
	if (!str(args.motionPrompt).trim() || str(args.script).trim()) return false;
	return !(args.videoUrl || args.continueFrom || args.endImage || (Array.isArray(args.cast) && args.cast.length));
}

/**
 * A silent Storyline scene from its start still (no script, cast, clip to carry on from or to
 * re-voice): the machine's Animate image, with the scene's end still when it has one.
 */
function silentSceneClip(args: Record<string, unknown>): boolean {
	if (str(args.script).trim() || !str(args.image).trim()) return false;
	if (str(args.backend).trim().toLowerCase() === "t2v") return false;
	return !(args.videoUrl || args.continueFrom || (Array.isArray(args.cast) && args.cast.length));
}

/** The machine job a tool call becomes, by its arguments where one tool has two. */
function machineKindFor(tool: string, args: Record<string, unknown>): string | undefined {
	if (tool === "editor_animate_scene" && localTextToVideo(args)) return "t2v";
	if (tool === "editor_animate_scene" && silentSceneClip(args)) return "i2v";
	return MACHINE_TOOL_KINDS[tool];
}

/**
 * A scene the desktop's Talking scene can take as it stands: one still, a
 * script, Wan S2V (no backend, auto or s2v), no clip to carry on from and none
 * to lip-sync. A cast, an end still or a chained hop stays with the cloud.
 */
function localTalkingScene(args: Record<string, unknown>): boolean {
	const backend = str(args.backend).trim().toLowerCase();
	if (backend && backend !== "auto" && backend !== "s2v") return false;
	if (!str(args.image).trim() || !str(args.script).trim()) return false;
	return !(args.videoUrl || args.continueFrom || args.endImage || (Array.isArray(args.cast) && args.cast.length));
}

/**
 * A silent clip's length on a machine: 1..5 s, or on the person's Hugging Face (our studio Space)
 * 5..60 s in whole 5 s pieces, which is what the Space makes (hf-studio.ts studioClipSeconds).
 */
function machineClipSeconds(args: Record<string, unknown>, onHf: boolean): number {
	const asked = num(args.durationSec, 3);
	if (onHf) return studioClipSeconds(asked);
	return Math.min(5, Math.max(1, Math.round(asked)));
}

/** Sizes the editor's shapes name (the machine picks its nearest frame). */
const MACHINE_SHAPE_SIZE: Record<string, { width: number; height: number }> = {
	portrait: { width: 768, height: 1344 },
	landscape: { width: 1344, height: 768 },
	square: { width: 1024, height: 1024 },
};

/**
 * Whether this call goes to the person's own machine: one is connected in this
 * browser with "use it for AI images and video" on, the tool is one it runs, and
 * the call did not name another place (an animation asked for as a camera move
 * in the tab, provider "chrome").
 */
export async function machineTakesTool(tool: string, rawArgs: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> {
	if (!MACHINE_TOOL_KINDS[tool]) return false;
	const { workRoutePreference } = await import("./gpu-machine");
	const pref = await workRoutePreference();
	const args = withRowModel(tool, rawArgs, pref);
	if (tool === "editor_animate_image" && str(args.provider).toLowerCase() === "chrome") return false;
	// A HighLevel workflow's step: the agency's Hugging Face or nothing (runToolOnMachine says why),
	// never the site's cloud generation.
	if (args[WORKFLOW_MACHINE_ARG] !== undefined) return true;
	// "Run on…" for just this job (lib/compute/next-job-pick.ts): used up now and carried on the call
	// as `__runOn`, so runToolOnMachine routes it the same way. A call's own `runOn` (an MCP call,
	// lib/mcp/run-on-arg.ts) arrives as `__runOn` already.
	const gen = generationKindForTool(tool, args);
	if (gen && rawArgs[RUN_ON_ARG] === undefined) {
		const next = takeNextJobPick(gen);
		if (next) {
			rawArgs[RUN_ON_ARG] = runOnValueForRunner(next);
			args[RUN_ON_ARG] = rawArgs[RUN_ON_ARG];
		}
	}
	const pick = runnerForRunOn(args[RUN_ON_ARG]);
	if (pick === "site") return false;
	if (tool === "editor_animate_scene" && localTextToVideo(args)) {
		// Only this computer's Local AI: a GPU panel machine has no t2v kind.
		const { localMachineFor } = await import("./gpu-machine");
		if (pick && pick !== "desktop" && pick !== "machine") {
			throw new Error(`A silent scene made from text runs only on this computer's Local AI or this site, not where this job was set to run (${String(args[RUN_ON_ARG])}). Nothing was run.`);
		}
		// A silent scene is the video row: only when that row puts this computer ahead of the site.
		if (!pick && gen && !ownMachinesBeforeSite(runOrderFor(gen, pref)).includes("desktop")) return false;
		const local = await localMachineFor(machineKindFor(tool, args) as string);
		if (!local && pick) throw new Error("This job was set to run on this computer's Local AI, and it cannot take it now. Nothing was run.");
		return Boolean(local);
	}
	// A talking scene or a street interview: this computer's Local AI or the person's Hugging Face, in
	// the row's order (My GPU has neither kind: work-routes.ts ROW_RUNNERS).
	if (tool === "editor_animate_scene" && !localTalkingScene(args) && !silentSceneClip(args)) return false;
	return (await machineForTool(tool, args, pref, signal)) !== null;
}

/** This call's machine in its row's order ("Where work runs"), or null for the site. */
async function machineForTool(tool: string, args: Record<string, unknown>, pref?: WorkRoutePreference | null, signal?: AbortSignal) {
	const { routedMachine } = await import("./gpu-machine");
	const studioTakes = async () => {
		const kind = machineKindFor(tool, args);
		if (!kind || kind === "t2v") return false;
		const { hfStudioTakes } = await import("./hf-studio-runner");
		if (tool === "editor_interview") {
			const { hfStudioTakesInterview } = await import("@/lib/compute/hf-studio");
			return hfStudioTakesInterview(args);
		}
		return hfStudioTakes(kind, { endImage: Boolean(str(args.endImage).trim()) });
	};
	// A HighLevel workflow's step (signed for it, checked by our server on each call): our studio
	// Space with the agency's or location's Hugging Face, whatever this page's own settings say.
	const workflow = args[WORKFLOW_MACHINE_ARG];
	if (workflow !== undefined && workflow !== null) {
		// Only a Hugging Face Space's job goes to the studio. A Clore or SaladCloud pool's AI media is a ComfyUI
		// job its own boxes claim (lib/mcp/relay.ts stamps it), never a tab's: say so, never the site.
		const target = (workflow as { instance?: unknown }).instance;
		if (typeof target !== "string" || !target.startsWith("wf-hfspace-")) {
			throw new Error(`${tool} from a HighLevel workflow runs on that workflow's own ComfyUI machines, not in a tab. Nothing was run.`);
		}
		if (!(await studioTakes())) {
			throw new Error(
				`${tool} with these settings cannot run on your Hugging Face from a HighLevel workflow (a silent scene from text, or an end frame, needs a GPU machine). Nothing was run.`,
			);
		}
		const { HF_STUDIO_CONFIG } = await import("./hf-studio-runner");
		return { config: { ...HF_STUDIO_CONFIG, workflow }, local: false };
	}
	return routedMachine(generationKindForTool(tool, args), () => localMachineForTool(tool, args), pref, studioTakes, {
		signal,
		pick: runnerForRunOn(args[RUN_ON_ARG]),
		siteGpu: await (await import("./site-gpu-offer")).siteGpuForMe(),
	});
}

/**
 * This computer's Local AI for this call, or null. An Animate image with an end
 * frame needs the Wan 14B: a small Mac on the 5B (wan-5b.ts) passes it on to the
 * connected GPU machine or the cloud.
 */
async function localMachineForTool(tool: string, args: Record<string, unknown>) {
	const { localMachineFor } = await import("./gpu-machine");
	const kind = machineKindFor(tool, args);
	if (!kind) return null;
	if (tool === "editor_interview") {
		// Local AI's interview, only once D19 is met.
		const { tabRunsInterviewLocally } = await import("@/lib/desktop/comfy/fleet-job");
		if (!tabRunsInterviewLocally(args)) return null;
	}
	if (tool === "editor_animate_image" && str(args.endImage).trim() && !wantsWan5bModel(args)) {
		const { WAN_5B_KIND } = await import("@/lib/desktop/comfy/wan-5b");
		if (await localMachineFor(WAN_5B_KIND)) return null;
	}
	// The models a call may choose (2026-12-07): this computer only when that model's files are in.
	if (kind === "image_edit" && /2511/.test(str(args.editModel))) {
		const { EDIT_2511_KIND } = await import("@/lib/desktop/comfy/kinds");
		return localMachineFor(EDIT_2511_KIND);
	}
	if ((kind === "i2v" || kind === "t2v") && wantsWan5bModel(args)) {
		const { VIDEO_5B_KIND, WAN_5B_KIND } = await import("@/lib/desktop/comfy/wan-5b");
		if (!(await localMachineFor(VIDEO_5B_KIND)) && !(await localMachineFor(WAN_5B_KIND))) return null;
	}
	return localMachineFor(kind);
}

function imageFile(blob: Blob, name: string): File {
	const type = blob.type || "image/png";
	return new File([blob], `${name}.${extFromMime(type)}`, { type });
}

/**
 * editor_open_saved_job: the jobs the studio Space kept in the person's Hugging Face bucket ("Keep a
 * copy"), for a guest too (services/hf-saved-jobs.ts). op list: newest first, or the one with `id`.
 * op open (`folder` or `id`): its finished pictures and clips into the media library (every output
 * with all: true; a clip on the timeline only with add: true), with what it was asked, so it can be
 * made again.
 */
export async function editorOpenSavedJob(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report,
): Promise<Record<string, unknown>> {
	const { listHfSavedJobs, openHfSavedJob } = await import("./hf-saved-jobs");
	const { savedJobResults } = await import("@/lib/compute/hf-saved-jobs");
	const op = str(args.op, "list").trim().toLowerCase();
	const id = str(args.id).trim();
	if (op === "list") {
		report({ phase: "listing", message: "Reading your Hugging Face bucket…", progress: 20 });
		const { bucket, jobs } = await listHfSavedJobs(id || null);
		const limit = Math.min(200, Math.max(1, Math.round(num(args.limit, 20))));
		return {
			ok: true,
			bucket,
			total: jobs.length,
			jobs: jobs.slice(0, limit).map((j) => ({ folder: j.folder, id: j.id, kind: j.kind, startedAt: j.startedAt, results: savedJobResults(j).length, files: j.outputs.length })),
		};
	}
	if (op !== "open") throw new Error("op is list or open.");
	let folder = str(args.folder).trim();
	if (!folder) {
		if (!id) throw new Error("open needs folder or id (from op list).");
		const { jobs } = await listHfSavedJobs(id);
		if (jobs.length === 0) throw new Error(`No saved job ${id} in your Hugging Face bucket.`);
		folder = jobs[0].folder;
	}
	report({ phase: "download", message: "Bringing the job back from your Hugging Face bucket…", progress: 15 });
	const { bucket, job, details, files } = await openHfSavedJob(folder, { all: args.all === true });
	const store = await getStoreForMutation();
	await waitForEditorReady();
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const { videoSeconds } = await import("./hf-studio-runner");
	const media: Array<Record<string, unknown>> = [];
	for (const [index, file] of files.entries()) {
		report({ phase: "saving", message: `Adding ${file.name} to the media library…`, progress: 30 + Math.round((index / Math.max(1, files.length)) * 60) });
		if (file.type.startsWith("video/")) {
			const durationSec = (await videoSeconds(file)) || 5;
			const kind = job.kind === "talk" ? "animate-scene" : job.kind === "interview" ? "interview" : "animate-image";
			const placed = await addGeneratedVideo(context, store, { ...args, add: args.add === true }, { blob: file, kind, durationSec, report });
			media.push({ name: file.name, ...placed });
		} else if (file.type.startsWith("image/")) {
			const url = await uploadMediaBlob({ blob: file, filename: file.name, contentType: file.type, templateId: "editor-saved-job", context });
			const mediaId = await importAndGetMediaId(store, file);
			setMediaOriginalUrl(store, mediaId, url);
			media.push({ name: file.name, mediaId, url });
		}
	}
	markMcpOwnsStore();
	report({ phase: "done", message: "In the media library", progress: 100 });
	return {
		ok: true,
		bucket,
		folder: job.folder,
		id: job.id,
		kind: job.kind,
		startedAt: job.startedAt,
		title: details.title,
		state: details.state,
		...(details.gpuSeconds !== null ? { gpuSeconds: details.gpuSeconds } : {}),
		settings: details.settings,
		media,
		note:
			media.length > 0
				? "In the media library. To make it again, call the tool for its kind with these settings (the pictures it used are in the bucket's inputs/ folder)."
				: "This job kept no pictures or clips.",
	};
}

/**
 * editor_generate_image, editor_compose_image or editor_animate_image on the
 * person's own GPU machine, sent from this tab with its key: no plan or credit
 * is involved. Pictures land in the media library; a clip goes on the timeline
 * as editor_animate_image always places it (add: false keeps it in the library).
 */
export async function runToolOnMachine(
	context: MediaEditorContext,
	tool: string,
	rawArgs: Record<string, unknown>,
	report: Report = noop,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const { runMachineJob, workRoutePreference } = await import("./gpu-machine");
	const args = withRowModel(tool, rawArgs, await workRoutePreference());
	const kind = machineKindFor(tool, args);
	if (!kind) throw new Error(`${tool} does not run on a GPU machine.`);
	// The row's order (Settings → AI Models → "Where work runs"): this computer's ComfyUI (Local AI)
	// and the connected machine, as the person put them.
	const picked = await machineForTool(tool, args, undefined, signal);
	if (!picked) throw new Error("No GPU machine is connected in this browser (Settings → My GPU).");
	const { config, local } = picked;
	const onHf = config.runner === "huggingface";
	const where = local ? "ComfyUI on this computer" : onHf ? "your Hugging Face" : "your GPU machine";
	const store = await getStoreForMutation();
	await waitForEditorReady();

	const values: Record<string, string | number | boolean | File | File[] | undefined> & { width?: number; height?: number } = {};
	if (tool === "editor_generate_image") {
		const prompt = requireStr(args.prompt, "prompt", tool);
		const style = str(args.style).trim();
		values.prompt = style ? `${prompt}, ${style}` : prompt;
		values.count = Math.min(16, Math.max(1, Math.round(num(args.count, 1))));
		const size = MACHINE_SHAPE_SIZE[str(args.shape, "square").toLowerCase()] ?? MACHINE_SHAPE_SIZE.square;
		values.width = num(args.width, size.width);
		values.height = num(args.height, size.height);
	} else if (tool === "editor_compose_image") {
		values.prompt = requireStr(args.prompt, "prompt", tool);
		const refs = [str(args.backgroundImage), ...(Array.isArray(args.images) ? args.images.map((v) => str(v)) : [])].filter(Boolean);
		if (refs.length === 0) throw new Error("editor_compose_image needs images.");
		report({ phase: "prepare", message: "Reading the pictures…", progress: 5 });
		const files: File[] = [];
		for (const [index, ref] of refs.slice(0, 3).entries()) {
			files.push(imageFile((await resolveInitImage(store, ref)).blob, `compose-${index + 1}`));
		}
		values.image = files[0];
		if (files.length > 1) values.images = files.slice(1);
		// Qwen Image Edit 2511 when asked (2026-12-07); the machine's default is klein.
		if (/2511/.test(str(args.editModel))) values.model = "qwen-edit-2511";
		if (args.width && args.height) {
			values.width = num(args.width, 1024);
			values.height = num(args.height, 1024);
		}
	} else if (kind === "interview") {
		// The whole call: the desktop runs the box's own job with it (desktop/src/comfy.ts submitInterview).
		values.args = JSON.stringify(args);
	} else if (kind === "t2v") {
		values.motionPrompt = requireStr(args.motionPrompt, "motionPrompt", tool);
		values.durationSec = machineClipSeconds(args, onHf);
		if (onHf && str(args.resolution) === "720p") values.resolution = "720p";
		if (wantsWan5bModel(args)) values.model = "wan-5b";
		for (const key of ["ratio", "orientation"] as const) if (str(args[key]).trim()) values[key] = str(args[key]).trim();
		if (args.width && args.height) {
			values.width = num(args.width, 832);
			values.height = num(args.height, 480);
		}
	} else if (tool === "editor_animate_scene" && kind === "talking_scene") {
		const ref = requireStr(args.image, "image", tool);
		const script = requireStr(args.script, "script", tool);
		report({ phase: "prepare", message: "Reading the still…", progress: 3 });
		values.image = imageFile((await resolveInitImage(store, ref)).blob, "scene");
		report({ phase: "tts", message: "Speaking the script…", progress: 5 });
		const { ensureTTSLoaded, generateTTS } = await import("@/lib/editor/service-bridge");
		await ensureTTSLoaded();
		const speech = await generateTTS(script, { voiceId: str(args.voiceId) || undefined, speed: num(args.speed, 1), signal });
		const type = speech.blob.type || "audio/wav";
		values.audio = new File([speech.blob], `speech.${extFromMime(type) || "wav"}`, { type });
		values.durationSec = speech.duration;
		const motion = str(args.motionPrompt || args.prompt).trim();
		if (motion) values.motionPrompt = motion;
	} else {
		const ref = requireStr(args.image, "image", tool);
		report({ phase: "prepare", message: "Reading the source image…", progress: 5 });
		values.image = imageFile((await resolveInitImage(store, ref)).blob, "animate");
		// Wan 2.2 TI2V 5B when asked (2026-12-07): it has no end frame.
		const fiveB = wantsWan5bModel(args);
		if (fiveB) values.model = "wan-5b";
		// The frame the clip ends on: Local AI's first-last graph (14B) and the GPU panel both take it.
		const end = fiveB ? "" : str(args.endImage).trim();
		if (end) values.endImage = imageFile((await resolveInitImage(store, end)).blob, "animate-end");
		const motion = str(args.motionPrompt).trim();
		if (motion) values.motionPrompt = motion;
		values.durationSec = machineClipSeconds(args, onHf);
		if (onHf && str(args.resolution) === "720p") values.resolution = "720p";
	}

	const seed = seedFrom(args.seed);
	if (seed) values.seed = seed;
	report({ phase: "generating", message: `Sending to ${where}…`, progress: 10 });
	const { job, files } = await runMachineJob(config, kind, values, {
		signal,
		onlyHere: runnerForRunOn(args[RUN_ON_ARG]) !== null,
		onUpdate: (next) => {
			const pct = next.progress?.max ? Math.round((next.progress.value / next.progress.max) * 100) : null;
			report({
				phase: "generating",
				message:
					next.status === "running"
						? `Running on ${where}${pct !== null ? ` ${pct}%` : ""}…`
						: next.status === "waking"
							? "Your Hugging Face studio is waking up. It takes a few minutes after a quiet spell…"
							: `Waiting for ${where}…`,
				progress: pct !== null ? 10 + Math.round(pct * 0.6) : 15,
			});
		},
	});
	if (files.length === 0) throw new Error(`${local ? "ComfyUI on this computer" : onHf ? "Your Hugging Face" : "Your GPU machine"} finished without a file.`);
	// No nudity check on the person's own computer (the desktop ComfyUI plan, D3).
	const ranOn = local
		? { ranOn: "this computer", machineJobId: job.id, ...(seed ? { seed } : {}) }
		: onHf
			? {
					ranOn: "your Hugging Face (ZeroGPU minutes on your account)",
					machine: config.url,
					machineJobId: job.id,
					// What it drew with: pass `seed` back for the same result, or a new one for another.
					...(Number(job.result?.seed) > 0 ? { seed: Number(job.result?.seed) } : {}),
					...(Array.isArray(job.result?.seeds) && job.result.seeds.length > 1 ? { seeds: job.result.seeds } : {}),
					...(job.result?.stoppedBecause ? { asked: job.result.asked, stoppedBecause: job.result.stoppedBecause } : {}),
					...(typeof job.result?.savedTo === "string" ? { keptInHuggingFaceBucket: `https://huggingface.co/buckets/${job.result.savedTo}` } : {}),
				}
			: { ranOn: "your own GPU machine", machine: config.url, machineJobId: job.id, ...(seed ? { seed } : {}) };

	if (kind === "interview") {
		// In the media library, as a cloud interview lands in My Files; on the timeline only with add: true.
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const result = job.result ?? {};
		const durationSec = Number(result.durationSec) || 0;
		const placed = await addGeneratedVideo(context, store, { ...args, add: args.add === true }, {
			blob: video,
			kind: "interview",
			durationSec: durationSec || 30,
			report,
		});
		const srt = files.find((file) => /\.srt$/i.test(file.name) || file.type.includes("subrip"));
		return {
			ok: true,
			mode: "interview",
			...ranOn,
			...placed,
			...(durationSec ? { durationSec } : {}),
			...(Number(result.width) > 0 ? { width: result.width, height: result.height } : {}),
			...(Number(result.fps) > 0 ? { fps: result.fps } : {}),
			...(Array.isArray(result.lines) ? { lines: result.lines } : {}),
			...(srt ? { captionsSrt: await srt.text() } : {}),
			note: `Made by ${onHf ? "the studio on your Hugging Face" : "Local AI on this computer"} and kept in the media library (not in My Files' saved interviews). Put it on the timeline with editor_add_media.`,
		};
	}
	// The video window's Prompts list keeps a clip made here with its prompt and seed (cloud clips are
	// read from their jobs). Never holds the clip up.
	const noteVideoPrompt = (videoKind: "scene" | "i2v" | "t2v" | "talking", placed: Record<string, unknown>) => {
		const prompt = str(args.motionPrompt || args.prompt).trim();
		if (!prompt) return;
		void import("./machine-prompt-history").then(({ recordMachineVideoPrompt }) =>
			recordMachineVideoPrompt({
				prompt,
				kind: videoKind,
				seed: Number(job.result?.seed) || seed || null,
				ratio: str(args.ratio).trim() || undefined,
				durationSec: Number(values.durationSec) || undefined,
				outputUrl: typeof placed.url === "string" ? placed.url : null,
				ranOn: local ? "local" : onHf ? "huggingface" : "machine",
			}),
		);
	};
	if (kind === "t2v") {
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const placed = await addGeneratedVideo(context, store, args, {
			blob: video,
			kind: "animate-scene",
			durationSec: Number(values.durationSec) || 3,
			report,
		});
		noteVideoPrompt(tool === "editor_animate_scene" ? "scene" : "t2v", placed);
		return { ok: true, mode: "t2v", backend: "t2v", ...ranOn, ...placed };
	}
	if (tool === "editor_animate_scene") {
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const talking = kind === "talking_scene";
		const placed = await addGeneratedVideo(context, store, args, {
			blob: video,
			kind: "animate-scene",
			durationSec: Number(job.result?.durationSec) || (Number(values.durationSec) || (talking ? 4 : 3)) + (talking ? 0.3 : 0),
			report,
		});
		noteVideoPrompt(talking ? "talking" : "scene", placed);
		// A Storyline scene's next one starts from this one's last frame, as a cloud scene's does.
		const lastFrameUrl = await uploadLastFrame(context, video).catch(() => null);
		return {
			ok: true,
			mode: talking ? "talking_scene" : "i2v",
			backend: talking ? "s2v" : "auto",
			...ranOn,
			...placed,
			...(lastFrameUrl ? { lastFrameUrl } : {}),
		};
	}
	if (tool === "editor_animate_image") {
		const video = files.find((file) => file.type.startsWith("video/")) ?? files[0];
		const placed = await addGeneratedVideo(context, store, args, {
			blob: video,
			kind: "animate-image",
			durationSec: Number(values.durationSec) || 3,
			report,
		});
		noteVideoPrompt("i2v", placed);
		return { ok: true, mode: "machine", ...ranOn, ...placed };
	}

	report({ phase: "saving", message: "Adding to the media library…", progress: 80 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const stills: { mediaId: string; url: string }[] = [];
	for (const file of files) {
		if (!file.type.startsWith("image/")) continue;
		const url = await uploadMediaBlob({ blob: file, filename: file.name, contentType: file.type, templateId: "editor-machine", context });
		const mediaId = await importAndGetMediaId(store, file);
		setMediaOriginalUrl(store, mediaId, url);
		stills.push({ mediaId, url });
	}
	if (stills.length === 0) throw new Error("Your GPU machine finished without a picture.");
	markMcpOwnsStore();
	report({ phase: "done", message: "In the media library", progress: 100 });
	return {
		ok: true,
		...ranOn,
		mediaId: stills[0].mediaId,
		url: stills[0].url,
		kept: stills,
		note: "Made on the person's own GPU machine and added to the media library. Put one on the timeline with editor_add_media.",
	};
}
