/**
 * Shapes, caption files, markers, history and project settings.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type {
	ChainedAudioEffectType,
	Clip,
	EasingType,
	ShapeStyle,
	ShapeType,
	Subtitle,
} from "@actioneditor/core";
import { DEFAULT_SHAPE_STYLE, SPEED_MAX, SPEED_MIN } from "@actioneditor/core";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import { isDefaultClipTiming, normalizeClipTiming } from "@/lib/clip/timing";
import { dimensionsFor, resolveVideoFormat } from "@/lib/mcp/video-format";
import { type CaptionPart, captionsAtParts, editedCaptionWords } from "../../editor/caption-retime";
import { commitPendingClipHistory } from "../../stores/project-store";
import {
	clamp01,
	num,
	requireNum,
	requireOneOf,
	requireStr,
	str,
} from "../mcp-arg-coercion";
import {
	type ProjectStore,
	type Report,
	addTrackAndGet,
	bumpTimelineDuration,
	extFromMime,
	getStoreForMutation,
	rowForNewClip,
	withSynthHeartbeat,
	withTimeout,
} from "./shared";
import { formatSummary, resolutionIdFor } from "./lifecycle";
import { editorAddSvg, syncGraphicsSideband } from "./graphics";
import { clearExistingCaptions } from "./presenter";
import { unwrap } from "./timeline";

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
		const style = shapeStyleFromArgs(args, existing.shapeType, existing.style);
		const updated = s().updateShapeStyle(clipId, style);
		if (!updated) throw new Error("restyle failed");
		return {
			ok: true,
			op,
			clipId,
			shape: updated.shapeType,
			style: {
				fill: updated.style.fill?.type === "none" ? "none" : updated.style.fill?.color,
				stroke: updated.style.stroke?.color,
				strokeWidth: updated.style.stroke?.width,
				cornerRadius: updated.style.cornerRadius,
			},
		};
	}

	if (op !== "add") throw new Error(`Unknown op "${op}" for editor_add_shape`);

	const start = Math.max(0, num(args.start, 0));
	const duration = Math.max(0.1, num(args.duration, 5));
	const { trackId, trackNote } = await rowForNewClip(store, args.trackId, "graphics", () =>
		addTrackAndGet(store, "graphics", 0),
	);
	const x = clamp01(args.x, 0.5);
	const y = clamp01(args.y, 0.5);
	const opacity = clamp01(args.opacity, 1);
	const rotation = num(args.rotation, 0);

	const emoji = str(args.emoji);
	if (emoji) {
		// Sized as a fraction of canvas width, matching editor_add_svg's `scale`.
		const { stickerLibrary } = await import("@actioneditor/core");
		const { stickerAsSvg } = await import("../../stores/graphics-sideband");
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
		return { ...svgResult, op, emoji, ...(trackNote ? { trackNote } : {}) };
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
		shapeStyleFromArgs(args, shape),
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
		...(trackNote ? { trackNote } : {}),
	};
}

/**
 * A partial ShapeStyle from `fill`/`stroke`/`strokeWidth`/`cornerRadius` args, for a new shape or, over
 * `base`, for one that is there.
 *
 * A new shape that names no outline says so: the engine would draw the thin blue one a person's new shape
 * has. A line, and a shape without a fill, keep one, since there is nothing else to see of them.
 */
function shapeStyleFromArgs(
	args: Record<string, unknown>,
	shape: ShapeType,
	base?: ShapeStyle,
): Partial<ShapeStyle> {
	const style: Record<string, unknown> = {};
	const fill = str(args.fill);
	const noFill = fill === "none" || fill === "transparent";
	if (noFill) {
		style.fill = { type: "none", opacity: 1 };
	} else if (fill) {
		style.fill = {
			...(base?.fill ?? {}),
			type: "solid",
			color: fill,
			opacity: 1,
		};
	}
	// A fill has no area to show in a line, so its colour is the line's.
	const stroke = str(args.stroke) || (shape === "line" && !noFill ? fill : "");
	const hasStrokeWidth = typeof args.strokeWidth === "number";
	const now = base?.stroke;
	const lastSeen = noFill && !now?.width;
	if (stroke || hasStrokeWidth || lastSeen) {
		// "transparent" is how a shape saved without an outline is opened again.
		const own = lastSeen ? base?.fill.color : now?.color === "transparent" ? undefined : now?.color;
		style.stroke = {
			...now,
			color: stroke || own || DEFAULT_SHAPE_STYLE.stroke.color,
			width: hasStrokeWidth
				? Math.max(0, num(args.strokeWidth, 0))
				: now?.width || DEFAULT_SHAPE_STYLE.stroke.width,
			opacity: 1,
		};
	} else if (!base && shape !== "line") {
		style.stroke = { width: 0 };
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
			const all = op === "updateGroup" && !str(args.subtitleId);
			const subtitleId = all ? (s().project.timeline.subtitles[0]?.id ?? "") : requireStr(args.subtitleId, "subtitleId", op);
			if (!subtitleId) throw new Error("There are no captions in this video yet. editor_captions_from_audio writes what is said.");
			const cue = s().getSubtitle(subtitleId);
			if (!cue) {
				throw new Error(
					`No caption cue "${subtitleId}". Call editor_captions_io { op: "list" } for the current ids.`,
				);
			}
			const edit = {
				...(typeof args.text === "string" ? { text: args.text } : {}),
				...(typeof args.startTime === "number" ? { startTime: args.startTime } : {}),
				...(typeof args.endTime === "number" ? { endTime: args.endTime } : {}),
			};
			if (op === "updateGroup" && Object.keys(edit).length > 0) {
				throw new Error(
					`updateGroup restyles every cue of a caption block, so one ${Object.keys(edit).join(" or ")} would go to all of them. Use op "update" for each cue.`,
				);
			}
			const updates: Partial<Subtitle> = { ...edit, ...restyledCaption(cue, args) };
			const applied = Object.keys(updates);
			if (applied.length === 0) {
				throw new Error(
					op === "update"
						? "update: pass at least one of text, startTime, endTime, or a style property."
						: "updateGroup: pass at least one style property.",
				);
			}
			// A word-timed (karaoke) caption is drawn and exported from its words, not its text.
			const words = editedCaptionWords(cue, edit);
			const before = s().project.timeline.subtitles;
			// Each keeps the rest of its own look: two rows of captions may look different.
			const others = new Map(all ? before.map((one) => [one.id, restyledCaption(one, args) ?? {}] as const) : [[subtitleId, updates] as const]);
			const changed = before.some((one) => JSON.stringify({ ...one, ...others.get(one.id) }) !== JSON.stringify(one));
			// Yellow already: no step to take back.
			if (changed || !all) {
				if (op === "update") s().updateSubtitle(subtitleId, { ...updates, ...(words ? { words } : {}) } as Partial<Subtitle>);
				else if (all) s().updateSubtitles(others);
				else s().updateCaptionGroup(subtitleId, updates);
			}
			return {
				ok: true,
				op,
				subtitleId,
				applied,
				...(changed ? {} : { changed }),
				...(all ? { cueCount: s().project.timeline.subtitles.length } : {}),
				cue: s().getSubtitle(subtitleId),
			};
		}

		case "retime": {
			const parts = captionPartsOf(args.parts);
			const before = s().project.timeline.subtitles;
			const now = captionsAtParts(before, parts, () => `caption-${crypto.randomUUID()}`);
			const changed = JSON.stringify(now) !== JSON.stringify(captionsAtParts(before, [], () => ""));
			if (changed) s().replaceSubtitles(now);
			return { ok: true, op, cueCount: now.length, changed };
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

/** `parts` of retime, or what is wrong with them. */
function captionPartsOf(given: unknown): CaptionPart[] {
	const parts = (Array.isArray(given) ? given : []) as CaptionPart[];
	const isSpan = (from: unknown, to: unknown) => typeof from === "number" && typeof to === "number" && to > from;
	if (!parts.length || !parts.every((part) => isSpan(part?.from, part?.to) && ((part.start === undefined && part.end === undefined) || isSpan(part.start, part.end)))) {
		throw new Error('retime needs parts: [{ from, to, start, end }], in seconds: what was heard from "from" to "to" is heard from "start" to "end" now. Without start and end it is gone.');
	}
	return parts;
}

const NO_BOX = "rgba(0, 0, 0, 0)";
const CAPTION_PLACES = ["top", "center", "bottom"] as const;
/** "bold", "700", 700. */
const weightOf = (weight: unknown): number => Number(weight) || (/bold|black|heavy/i.test(String(weight)) ? 700 : 400);

/**
 * What the look in `args` makes of one caption, or null when they carry none.
 *
 * A caption keeps its look in two places, and what is drawn is read from `captionStyle` where that has it, else from
 * `style` (caption-draw.ts). Written into `style` alone, the captions of the captions panel stayed as they were while
 * the answer said that they were changed; a weight, an outline and "no box" were drawn for no caption at all
 * (2026-12-31).
 */
export function restyledCaption(cue: Pick<Subtitle, "style" | "captionStyle">, args: Record<string, unknown>): Partial<Subtitle> | null {
	const rich = cue.captionStyle;
	const { fontFamily, color, fontWeight, backgroundColor, outlineColor, outlineWidth } = args;
	const size = rich?.font?.size || cue.style?.fontSize || 24;
	const fontSize = typeof args.scale === "number" && args.scale > 0 ? Math.max(8, Math.round(size * args.scale)) : args.fontSize;
	const height = typeof args.y === "number" ? Math.min(1, Math.max(0, args.y)) : null;
	const place = args.position === undefined ? null : requireOneOf(args.position, CAPTION_PLACES, "position", "editor_captions_io");
	const font = {
		...(typeof fontFamily === "string" ? { family: fontFamily } : {}),
		...(typeof fontSize === "number" ? { size: fontSize } : {}),
		...(typeof color === "string" ? { color } : {}),
		...(typeof fontWeight === "number" || typeof fontWeight === "string" ? { weight: weightOf(fontWeight) } : {}),
	};
	const box = backgroundColor === null ? NO_BOX : typeof backgroundColor === "string" ? backgroundColor : "";
	const outlined = typeof outlineColor === "string" || typeof outlineWidth === "number";
	const stroke = {
		...rich?.stroke,
		...(typeof outlineColor === "string" ? { color: outlineColor } : {}),
		// A colour alone shows no outline on a caption that has none.
		width: typeof outlineWidth === "number" ? outlineWidth : rich?.stroke?.width || Math.max(2, Math.round((Number(fontSize) || size) / 16)),
		opacity: 1,
	};
	const style = {
		...(font.family ? { fontFamily: font.family } : {}),
		...(font.size ? { fontSize: font.size } : {}),
		...(font.color ? { color: font.color } : {}),
		...(box ? { backgroundColor: box } : {}),
		...(place ? { position: place } : {}),
	};
	if (!Object.keys(style).length && !Object.keys(font).length && !outlined && height === null) return null;
	return {
		style: { ...cue.style, ...style } as Subtitle["style"],
		// One without it is drawn from `style`, which has no weight and no outline.
		...(rich || font.weight || outlined || height !== null
			? {
					captionStyle: {
						...rich,
						...(Object.keys(font).length ? { font: { ...rich?.font, ...font } } : {}),
						...(box ? { background: { ...rich?.background, color: box, opacity: box === NO_BOX ? 0 : /^(?:rgba|hsla)\(/i.test(box) ? 1 : rich?.background?.opacity || 1 } } : {}),
						...(outlined ? { stroke, active: { ...rich?.active, stroke: { color: stroke.color, width: stroke.width } } } : {}),
						...(place ? { align: { ...rich?.align, vertical: place === "center" ? "middle" : place, offsetX: undefined, offsetY: undefined } } : {}),
						...(height !== null ? { align: { ...rich?.align, offsetX: rich?.align?.offsetX ?? 0.5, offsetY: height } } : {}),
					},
				}
			: {}),
	};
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

		case "list": {
			// The beat pass keeps its own markers, hundreds for a song: times only.
			const { beatMarkers, beatAnalysis } = s().project.timeline;
			const times = (beats: NonNullable<typeof beatMarkers>) => beats.map((beat) => Math.round(beat.time * 1000) / 1000);
			return {
				ok: true,
				op,
				markers: [...s().getMarkers()].sort((a, b) => a.time - b.time),
				...(beatMarkers?.length
					? {
							beats: {
								bpm: beatAnalysis?.bpm,
								confidence: beatAnalysis?.confidence,
								times: times(beatMarkers),
								downbeats: times(beatMarkers.filter((beat) => beat.isDownbeat)),
							},
						}
					: {}),
			};
		}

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
				"../../stores/shotstack-metadata-store"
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
export function clipsUsingMedia(store: ProjectStore, mediaId: string): string[] {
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
export function parseSpeedKeyframes(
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
export function parseFreezeFrames(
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
export function findClipOrThrow(store: ProjectStore, clipId: string): Clip {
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
export function normalizeAudioEffectParams(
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
export function parseAutomationPoints(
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
 * the reason `editor_set_audio` is marked long-running. Nothing is changed until
 * what it returns is called, so a track without speech leaves the clip as it was.
 */
export async function prepareDuckingArg(
	store: ProjectStore,
	clipId: string,
	arg: unknown,
	report: Report,
): Promise<() => unknown> {
	const { prepareDucking, removeDucking, readDuckingEffect } = await import(
		"../../bridges/ducking-bridge"
	);
	const remove = () => {
		removeDucking(clipId);
		return { enabled: false };
	};

	if (arg === null || arg === false) return remove;
	if (typeof arg !== "object") {
		throw new Error(
			"ducking must be an object with a sourceTrackId, or null to remove it",
		);
	}

	const d = arg as Record<string, unknown>;
	if (d.enabled === false) return remove;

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

	const write = await withSynthHeartbeat(
		report,
		{
			phase: "ducking",
			message: `Analysing ${sourceTrackId} for speech`,
			progress: 20,
		},
		() =>
			prepareDucking({
				clipId,
				sourceTrackId,
				settings,
				onProgress: (message) =>
					report({ phase: "ducking", message, progress: 50 }),
			}),
	);

	return () => ({ enabled: true, sourceTrackId, settings, ...write() });
}
