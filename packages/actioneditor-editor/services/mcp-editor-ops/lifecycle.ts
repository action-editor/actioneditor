/**
 * editor_begin, editor_open, editor_add_track, editor_state and editor_get_clip: opening a session
 * and reading it.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import { runsForText } from "@actioneditor/core/text/styled-runs";
import type { ClipTimingPolicy } from "@/lib/clip/timing";
import { canvasSummary } from "@/lib/mcp/quality-defaults";
import {
	RESOLUTION_SHORT_SIDE,
	resolveVideoFormat,
} from "@/lib/mcp/video-format";
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import { waitForEditorReady } from "@/lib/editor/automation";
import {
	activeJobSessionId,
	adoptEditorSession,
	heldTemplateVersion,
	noteSessionMatchesTemplate,
	noteSessionProjectReady,
	sessionHasEdits,
} from "../editor-session-realm";
import { editorOnScreen } from "../../editor/host-open-template";
import { svgScaleShare } from "./graphics";
import { str } from "../mcp-arg-coercion";
import { clipLineageDetail } from "../mcp-export-ops";
import { MCP_ADDABLE_TRACK_TYPE_IDS } from "@/packages/actioneditor-core/src/types/track-types";
import {
	type MediaEditorContext,
	type Report,
	type TrackType,
	addTrackAndGet,
	classifyClip,
	getByPath,
	getStore,
	getStoreForMutation,
	markMcpOwnsStore,
	noop,
	startSessionAutoSave,
} from "./shared";

// ── lifecycle ────────────────────────────────────────────────────────────────

/**
 * Remember which pipeline this editor session should save onto. A headless
 * worker has no Generate tab, so Save only auto-attaches when this is set
 * (from editor_begin / editor_save_template pipelineId).
 */
export async function rememberDestinationPipeline(
	args: Record<string, unknown>,
): Promise<string | null> {
	const { getMcpRelayPipelineId, setMcpRelayPipelineId } = await import(
		"../mcp-relay-client"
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

	// With an editor on screen this takes the place of what somebody has open there,
	// and of a table row shown on it.
	const { leaveRowPreview } = await import("../../editor/generate/row-preview");
	const onScreen = editorOnScreen();
	await onScreen?.saveBeforeLeaving();
	leaveRowPreview();
	store.getState().createNewProject(name, {
		width,
		height,
		frameRate: 30,
		sampleRate: 48000,
		channels: 2,
	});
	markMcpOwnsStore();

	if (typeof args.background === "string" && args.background.trim()) {
		await insertBackground(args.background.trim());
	}

	// Snapshot from here on, not from whenever a human happens to mount the editor.
	await startSessionAutoSave(store);
	// The editor on screen gives it a template of its own with the first change. Nothing is in it yet.
	if (onScreen) (await import("../auto-save")).autoSaveManager.markProjectLoaded();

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
	await editorOnScreen()?.saveBeforeLeaving();
	await loadTemplateIntoStore({ templateId, context, hydrateMedia: true });
	// The undo steps saved with the template come back, so this session's save
	// keeps them instead of replacing them with only its own.
	await (await import("../editor-session-load")).restoreSavedEditHistory();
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
		const { autoSaveManager } = await import("../auto-save");
		autoSaveManager.markProjectSaved();
	}
	await (await import("../editor-session-load")).landRecipesOfOpenedProject();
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
export function formatSummary(format: ReturnType<typeof resolveVideoFormat>) {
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
export function resolutionIdFor(shortSide: number): string | undefined {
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
			import("../background-track-ops"),
			import("../background-generator"),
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
		const { useEngineStore } = await import("../../stores/engine-store");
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
	// Those of an imported file name no track: they are on the first captions row, as in the timeline (CaptionsLane).
	const firstCaptions = p.timeline.tracks.find((t) => t.type === "captions")?.id;
	for (const s of p.timeline.subtitles ?? []) {
		const sub = s as {
			id?: string;
			trackId?: string;
			startTime?: number;
			endTime?: number;
			text?: string;
		};
		const start = sub.startTime ?? 0;
		add(sub.trackId || firstCaptions, {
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
			"No media clips on any video or image track. Unless this video is made of graphics alone, its footage is missing — call editor_add_media (kind:video or kind:image) and re-check editor_state before save/generate.",
		);
	}
	// Music, or a colour set behind the rest, is in the library too, and where it belongs.
	const placed = new Set(p.timeline.tracks.flatMap((t) => (t.clips ?? []).map((c) => c.mediaId)));
	const notPlaced = (p.mediaLibrary?.items ?? []).filter((item) => !placed.has(item.id)).length;
	if (notPlaced > 0 && visualClipCount === 0) {
		warnings.push(
			`${notPlaced} media library item(s) exist but are not on the timeline (import without timeline placement, or project was wiped after add).`,
		);
	}

	// AI Scenes look like ordinary video clips in `tracks`, so without this an
	// agent has no way to tell that three clips are one regenerable scene.
	const { readAiRecipes } = await import("../../editor/ai-scene-ext");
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
	const { boundTemplateFor } = await import("../project-template-binding");
	const { autoSaveManager } = await import("../auto-save");
	const { savedStateFields, syncedTemplate } = await import("@/lib/template/sync");
	const savedTemplateId = boundTemplateFor(p.id);
	const { shownMergeRow } = await import("../../editor/merge-row-actions");
	const shownRow = shownMergeRow();

	return {
		name: p.name,
		...(shownRow ? { shownRow } : {}),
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
	const { readAiRecipes } = await import("../../editor/ai-scene-ext");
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
	if (kind === "unknown") throw new Error("clip not found");
	const pluginClip = kind === "plugin" ? s.getPluginClip(clipId) : undefined;
	const lottieClip = kind === "lottie" ? s.getLottieClip(clipId) : undefined;

	const trackId =
		s.project.timeline.tracks.find((t) =>
			(t.clips ?? []).some((c) => c.id === clipId),
		)?.id ?? null;

	let detail: Record<string, unknown> = {
		clipId,
		kind,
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
				...(kind === "svg" ? { scale: svgScaleShare(store, clipId, c.transform) } : {}),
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
		const toNext = s.project.timeline.tracks
			.flatMap((t) => t.transitions ?? [])
			.find((one) => one.clipAId === clipId);
		if (c) {
			const t = c.transform;
			detail = {
				...detail,
				// As editor_set_transition takes it.
				...(toNext ? { transitionToNext: { nextClipId: toNext.clipBId, type: toNext.type, duration: toNext.duration } } : {}),
				startTime: c.startTime,
				duration: c.duration,
				mergeKey: (c as { mergeKey?: string }).mergeKey ?? null,
				timing: (c as { timing?: ClipTimingPolicy }).timing ?? {
					length: "fixed",
					anchor: "start",
				},
				inPoint: (c as { inPoint?: number }).inPoint ?? 0,
				outPoint: (c as { outPoint?: number }).outPoint ?? c.duration,
				// As editor_set_audio and editor_set_speed take them: "quieter" starts from here.
				volume: c.volume ?? 1,
				speed: c.speed ?? 1,
				...(c.fade ? { fadeIn: c.fade.fadeIn, fadeOut: c.fade.fadeOut } : {}),
				...(c.reversed ? { reversed: true } : {}),
				mediaId: (c as { mediaId?: string }).mediaId ?? null,
				// A picture is trimmed to seconds of the timeline, footage and sound to seconds of the source.
				mediaType: s.project.mediaLibrary.items.find((m) => m.id === c.mediaId)?.type ?? null,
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
					// As editor_set_crop takes it. Without one the whole frame is shown.
					...(t?.crop ? { crop: t.crop } : {}),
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
