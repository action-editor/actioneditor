/**
 * editor_edit_clip and editor_edit_track: timeline surgery.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type {
	ActionResult,
	BlendMode,
	Effect,
	LottieClip,
	PluginClip,
	ShapeClip,
	StickerClip,
	SVGClip,
	TextClip,
} from "@actioneditor/core";
import { commitPendingClipHistory } from "../../stores/project-store";
import { planClipExtendTrim, runClipExtendTrim } from "../extend-trim";
import { moveExitKeyframesWithEnd, TRIM_CLIP_LABEL } from "../trim-history";
import { clamp01, num, requireNum, requireStr, str } from "../mcp-arg-coercion";
import {
	type ClipKind,
	type ProjectStore,
	bumpTimelineDuration,
	classifyClip,
	type EngineClip,
	findEngineClip,
	getStoreForMutation,
} from "./shared";

// ── timeline surgery ─────────────────────────────────────────────────────────

/**
 * Resolve a clip id to its track, across media, text and graphics clips.
 *
 * The engine-owned kinds are looked up too, and named in the error when the id is
 * unknown: listing only the media ids read as "your text clip does not exist"
 * when the truth was "this tool could not see it".
 */
export async function requireClipTrack(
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
export async function graphicsEngine() {
	try {
		const { useEngineStore } = await import("../../stores/engine-store");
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
export function unwrap(result: ActionResult, op: string): void {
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
 * behind it: a text or a graphic.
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

/** Refuse an op a text or a graphic has no meaning for, saying why and what it does take. */
function requireEngineClipOp(kind: ClipKind, op: string): void {
	if ((ENGINE_CLIP_OPS as readonly string[]).includes(op)) return;
	throw new Error(
		`editor_edit_clip "${op}" does not apply to a ${kind} clip. ${
			ENGINE_CLIP_REFUSALS[op] ?? ""
		} A ${kind} clip supports: ${ENGINE_CLIP_OPS.join(", ")}.`.replace(
			/\s+/g,
			" ",
		),
	);
}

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
	clip: EngineClip,
	clipId: string,
	op: string,
	args: Record<string, unknown>,
) {
	const s = () => store.getState();
	const kind = classifyClip(store, clipId);
	const trackId = clip.trackId;

	requireEngineClipOp(kind, op);

	if (op === "delete") {
		const deleted =
			kind === "text"
				? s().deleteTextClip(clipId)
				: kind === "shape"
					? s().deleteShapeClip(clipId)
					: kind === "svg"
						? s().deleteSVGClip(clipId)
						: kind === "lottie"
							? s().deleteLottieClip(clipId)
							: kind === "plugin"
								? s().deletePluginClip(clipId)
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
	clip: EngineClip,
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
				"../../stores/graphics-sideband"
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

	if (kind === "lottie") {
		const src = clip as LottieClip;
		const copy = await s().createLottieClip({ ...src, startTime: start });
		if (!copy) throw notReady("lottie");
		engine.restoreLottieClip({ ...src, id: copy.id, trackId: copy.trackId, startTime: start });
		return copy.id;
	}

	if (kind === "plugin") {
		const src = clip as PluginClip<Record<string, unknown>>;
		const copy = await s().createPluginClip({ ...src, startTime: start });
		if (!copy) throw new Error(`Could not duplicate "${clip.id}": the clip kind "${src.kind}" is not installed here.`);
		engine.restorePluginClip({ ...src, id: copy.id, trackId: copy.trackId, startTime: start });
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
	// Every op is an undo step of its own: a moved title or a volume left to the
	// debounce joined whatever changed that clip next.
	commitPendingClipHistory();
	return result;
}

/**
 * The clips a call names, each once. `clipId` and `clipIds` say the same thing:
 * models use either, and a call that named two clips and reached one of them
 * reported success.
 */
function namedClipIds(args: Record<string, unknown>): string[] {
	const listed = Array.isArray(args.clipIds) ? args.clipIds : [args.clipIds];
	return [
		...new Set(
			[args.clipId, ...listed].map((id) => str(id).trim()).filter(Boolean),
		),
	];
}

/** The ops one call can do to several clips: they mean the same for each of them. */
const SEVERAL_CLIP_OPS = ["delete", "rippleDelete", "setVolume", "setPan"] as const;

/**
 * One op over several clips, as one undo step. Every clip is checked before the
 * first is touched, so a refusal leaves the timeline as it was.
 */
async function editSeveralClips(
	store: ProjectStore,
	op: string,
	clipIds: string[],
	args: Record<string, unknown>,
) {
	if (!(SEVERAL_CLIP_OPS as readonly string[]).includes(op)) {
		throw new Error(
			`editor_edit_clip "${op}" works on one clip at a time: call it once for each, with clipId. In one call for several clips: ${SEVERAL_CLIP_OPS.join(", ")}.`,
		);
	}
	const s = () => store.getState();
	if (op === "setVolume") requireNum(args.volume, "volume", op);
	if (op === "setPan") requireNum(args.pan, "pan", op);
	const deletes = op === "delete" || op === "rippleDelete";
	for (const clipId of clipIds) {
		const trackId = await requireClipTrack(store, clipId);
		if (findEngineClip(store, clipId)) {
			requireEngineClipOp(classifyClip(store, clipId), op);
		} else if (deletes && s().getTrack(trackId)?.locked) {
			throw new Error(
				`Clip "${clipId}" is on a locked track, so none of these clips was deleted. Unlock it with editor_edit_track { op: "lock", trackId: "${trackId}", enabled: false }, or leave that clip out.`,
			);
		}
	}

	// What changed before this call is not part of its step.
	commitPendingClipHistory();
	const history = s().actionHistory;
	history.beginGroup(
		`${deletes ? "Delete" : op === "setVolume" ? "Set the volume of" : "Pan"} ${clipIds.length} clips`,
	);
	try {
		for (const clipId of clipIds) await editOneClip(store, op, clipId, args);
	} finally {
		history.endGroup();
	}
	return {
		ok: true,
		op,
		clipIds,
		...(op === "setVolume" ? { volume: s().getClip(clipIds[0])?.volume } : {}),
		...(op === "setPan" ? { pan: args.pan } : {}),
	};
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
		const { rippleDeleteRangeAndFollow } = await import("../ripple-range");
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
		const ids = namedClipIds(args);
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

	const named = namedClipIds(args);
	if (named.length > 1) return editSeveralClips(store, op, named, args);
	return editOneClip(store, op, requireStr(named[0], "clipId", op), args);
}

/** One op on one clip: media on the timeline, or a text or graphic its engine owns. */
async function editOneClip(
	store: ProjectStore,
	op: string,
	clipId: string,
	args: Record<string, unknown>,
) {
	const s = () => store.getState();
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
			const here = () => s().project.timeline.tracks.find((t) => t.id === trackId)?.clips.map((c) => c.id) ?? [];
			const before = new Set(here());
			unwrap(await s().splitClip(clipId, time), "split");
			// The part before the cut keeps the id; the one after it is new.
			return { ok: true, op, clipId, trackId, time, clipIds: [clipId, ...here().filter((id) => !before.has(id))] };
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
