/**
 * Store access and the helpers the editor operations share: finding tracks and clips, progress
 * reports, timing, media import.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type {
	Action,
	LottieClip,
	MediaItem,
	PluginClip,
	ShapeClip,
	StickerClip,
	SVGClip,
	TextClip,
} from "@actioneditor/core";
import { planMediaDrop, whatTrackHolds } from "@/lib/media/drop-plan";
import { assertActiveJobSession } from "../editor-session-realm";
import { requireStr, str } from "../mcp-arg-coercion";
import type { TrackTypeId } from "@/packages/actioneditor-core/src/types/track-types";
export type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";

export type ProjectStore = typeof import("../../stores/project-store")["useProjectStore"];

export type TrackType = TrackTypeId;

export interface OpProgress {
	phase: string;
	message: string;
	progress: number;
	chunksDone?: number;
	chunksTotal?: number;
}

export type Report = (p: OpProgress) => void;

export const noop: Report = () => {};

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
export async function withSynthHeartbeat<T>(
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
export async function withTimeout<T>(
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

// ── store access + generic helpers ──────────────────────────────────────────

/** Mark that MCP editor tools own the shared project store so the editor host
 * does not clobber in-flight authoring with a late page-template loadProject. */
export function markMcpOwnsStore(): void {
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
export async function startSessionAutoSave(store: ProjectStore): Promise<void> {
	try {
		await store.getState().initializeAutoSave();
	} catch (error) {
		console.warn("[mcp-editor] auto-save unavailable:", error);
	}
}

export async function getStore(): Promise<ProjectStore> {
	const mod = await import("../../stores/project-store");
	return mod.useProjectStore;
}

/** Waits for an editor on screen that is still opening its template: the store holds an empty project until then. */
export async function editorHasOpened(store: ProjectStore): Promise<void> {
	const started = Date.now();
	while (store.getState().editorInitializing && Date.now() - started < 15_000) {
		await new Promise((r) => setTimeout(r, 50));
	}
}

/** Store access for mutations — waits for host init and refuses during generate. */
export async function getStoreForMutation(): Promise<ProjectStore> {
	// Before anything else: is this call even about the project loaded here? One
	// realm holds one template, so a mismatch means the edit would land on another
	// agent's work. See editor-session-realm.ts.
	assertActiveJobSession();
	const store = await getStore();
	await editorHasOpened(store);
	if (store.getState().generationInProgress) {
		throw new Error(
			"A generate/reframe run currently owns the editor store. Wait for it to finish (or cancel it), then retry editor_* tools.",
		);
	}
	markMcpOwnsStore();
	return store;
}

export function countClipsOnTracksOfType(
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
export async function resolveVideoTrackId(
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

/** Where a new clip went, and why not on the row that was named for it. */
export interface NewClipRow {
	trackId: string;
	trackNote?: string;
}

/**
 * The row named for a new clip of this type, when the project has that row and
 * it is of the clip's type. Otherwise no `trackId`, and `note` says why, once
 * the clip is on another row (nothing when no row was named).
 *
 * Small models make a name up ("text_track_1") where they could leave the
 * field out, and the add failed on it with "Failed to create text clip"
 * (2026-12-30). A row of another type took the clip and hid it: titles are
 * drawn from text rows only, shapes and SVGs from graphics rows only
 * (video-engine.ts renderFrame), so a title on the footage row was in no
 * picture and in no export.
 */
export function rowNamedFor(
	store: ProjectStore,
	named: unknown,
	type: TrackType,
): { trackId?: string; note: (used: string) => { trackNote?: string } } {
	const id = str(named).trim();
	const rows = () => store.getState().project.timeline.tracks;
	const row = rows().find((t) => t.id === id);
	if (row?.type === type) return { trackId: row.id, note: () => ({}) };
	const why = row ? `${row.name} holds ${whatTrackHolds(row.type)} only` : "no row in the open project has that id";
	return {
		note: (used) =>
			id
				? {
						trackNote: `trackId ${id} was not used: ${why}. The clip is on the ${type} row "${rows().find((t) => t.id === used)?.name ?? used}" (${used}).`,
					}
				: {},
	};
}

/** The row a new clip goes on: the one named for it (rowNamedFor), else the tool's own default (`make`). */
export async function rowForNewClip(
	store: ProjectStore,
	named: unknown,
	type: TrackType,
	make: () => Promise<string>,
): Promise<NewClipRow> {
	const asked = rowNamedFor(store, named, type);
	if (asked.trackId) return { trackId: asked.trackId };
	const trackId = await make();
	return { trackId, ...asked.note(trackId) };
}

/**
 * The row editor_add_media uses for a `trackId` it was given. One that cannot
 * hold this kind (a title or graphics row, captions, audio for a picture) is
 * not used: the clip goes where a drop on that row puts it (the nearest row of
 * its kind that is free there, else a new one next to it), and `trackNote`
 * says so. It used to be added to the named row, and an image on a title row
 * was saved as a title reading "Text". A trackId that names no row is not
 * used either: the clip goes on a row that is free there, else on a new one.
 */
export async function rowForNamedTrack(
	store: ProjectStore,
	trackId: string,
	kind: "image" | "video" | "audio",
	start: number,
	duration: number,
): Promise<NewClipRow> {
	const tracks = store.getState().project.timeline.tracks;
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
	const why = tracks.some((t) => t.id === trackId) ? plan.reason : "no row in the open project has that id";
	return {
		trackId: target,
		trackNote: `trackId ${trackId} was not used: ${why}. The ${kind} is on ${plan.action === "new" ? "a new" : "the"} ${kind} row "${row?.name ?? target}" (${target}).`,
	};
}

export async function addTrackAndGet(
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

export async function importAndGetMediaId(
	store: ProjectStore,
	file: File,
): Promise<string> {
	const res = await store.getState().importMedia(file);
	if (!res.success)
		throw new Error(
			`Failed to import media: ${res.error?.message ?? "unknown"}`,
		);
	// By its own id: another file can arrive while this one is read.
	const created = store
		.getState()
		.project.mediaLibrary.items.find((m) => m.id === res.actionId);
	if (!created) throw new Error("Media item not found after import");
	return created.id;
}

export async function addClipAndGet(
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

export function setClipTiming(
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

export function setMediaOriginalUrl(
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

export function bumpTimelineDuration(store: ProjectStore, end: number): void {
	const project = store.getState().project;
	const duration = Math.max(project.timeline.duration ?? 0, end);
	store.setState({
		project: { ...project, timeline: { ...project.timeline, duration } },
	});
	store.getState().syncBackgroundTrack();
}

export function extFromMime(mime: string): string {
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
export type ClipKind = "text" | "svg" | "shape" | "sticker" | "lottie" | "plugin" | "media" | "unknown";

/**
 * Only MEDIA (regular timeline) clips store position in canvas PIXELS (center
 * origin). Text and every graphic use NORMALIZED 0..1 (0.5 = center).
 * Getting this wrong sends a clip far off-canvas.
 */
export function isPixelSpace(kind: ClipKind): boolean {
	return kind === "media";
}

export function classifyClip(store: ProjectStore, clipId: string): ClipKind {
	const s = store.getState();
	if (s.getTextClip(clipId)) return "text";
	if (s.getSVGClip(clipId)) return "svg";
	if (s.getShapeClip(clipId)) return "shape";
	if (s.getStickerClip(clipId)) return "sticker";
	if (s.getLottieClip(clipId)) return "lottie";
	// A clip an installed clip kind draws, such as a countdown.
	if (s.getPluginClip(clipId)) return "plugin";
	const regular = s.project.timeline.tracks
		.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (regular) return "media";
	return "unknown";
}

/** Resolve a dot/bracket path against an object → { found, value }. */
export function getByPath(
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

export function findClipTiming(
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

export type EngineClip = TextClip | ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip;

/** A text or graphics clip by id, from whichever engine holds it. */
export function findEngineClip(store: ProjectStore, clipId: string): EngineClip | undefined {
	const s = store.getState();
	return (
		s.getTextClip(clipId) ??
		s.getShapeClip(clipId) ??
		s.getSVGClip(clipId) ??
		s.getStickerClip(clipId) ??
		s.getLottieClip(clipId) ??
		s.getPluginClip(clipId)
	);
}
