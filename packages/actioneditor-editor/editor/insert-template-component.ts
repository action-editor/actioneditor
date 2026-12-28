/**
 * Insert a compiled template component onto the open editor timeline.
 * One track per simultaneous piece; each add is its own undo step.
 */

import type { TextAnimationId, Track } from "@actioneditor/core";
import type { EmphasisAnimation } from "@actioneditor/core";
import { getTextAnimation, sceneEngine } from "@actioneditor/core";
import { getKind } from "@/lib/template/components/catalog";
import { flattenScenes } from "@/lib/template/components/expand-slideshow";
import { compileScene } from "@/lib/template/components/recipes";
import type {
	CompiledClip,
	ComponentRatio,
	ComposeScene,
	KindDef,
} from "@/lib/template/components/types";
import { COMPONENT_RATIOS } from "@/lib/template/components/types";
import { useEngineStore } from "@/packages/actioneditor-editor/stores/engine-store";
import { shapeBaseSize } from "@/packages/actioneditor-editor/stores/graphics-sideband";
import { useProjectStore } from "@/packages/actioneditor-editor/stores/project-store";
import { useTimelineStore } from "@/packages/actioneditor-editor/stores/timeline-store";

/**
 * How a compiled text sits in its zone: the width it wraps at, which its size was worked out for, and
 * the point it is drawn from, its box's aligned edge (lib/editor/text-clip-position.ts).
 */
export function textBox(piece: CompiledClip, align: "left" | "center" | "right", canvasWidth: number) {
	const across = { left: 0, center: 0.5, right: 1 }[align];
	return {
		maxWidth: Math.round(piece.zone.w * canvasWidth),
		position: { x: piece.zone.x + piece.zone.w * across, y: piece.zone.y + piece.zone.h / 2 },
	};
}

export function canvasRatioFromProject(): ComponentRatio {
	const { width, height } = useProjectStore.getState().project.settings;
	const a = width / height;
	let best: ComponentRatio = "9:16";
	let bestD = Infinity;
	for (const id of COMPONENT_RATIOS) {
		const [w, h] = id.split(":").map(Number);
		const d = Math.abs(a - w / h);
		if (d < bestD) {
			bestD = d;
			best = id;
		}
	}
	return best;
}

export function placeholderValues(
	kind: KindDef,
): Record<string, string | string[]> {
	const values: Record<string, string | string[]> = {};
	for (const slot of kind.slots) {
		if (slot.type === "text") {
			if (slot.key === "BODY" && slot.multi) {
				values[slot.key] =
					"First point\nSecond point\nThird point\nFourth point";
			} else if (slot.key === "SOURCE") {
				values[slot.key] =
					"A short deck about the topic. First idea. Second idea. Third idea.";
			} else if (slot.key === "TITLE") {
				values[slot.key] = "Headline";
			} else if (slot.key === "QUOTE") {
				values[slot.key] = "A memorable line from the source.";
			} else if (slot.key === "STAT") {
				values[slot.key] = "42%";
			} else if (slot.key.startsWith("ITEM_")) {
				values[slot.key] = `Card ${slot.key.slice(-1)}`;
			} else if (slot.key === "CTA") {
				values[slot.key] = "Learn more";
			} else {
				values[slot.key] =
					slot.hint ?? slot.key.replace(/_/g, " ").toLowerCase();
			}
		} else if (slot.type === "captions") {
			values[slot.key] = "Karaoke captions sit in this bar.";
		}
	}
	return values;
}

function clipOverlaps(
	start: number,
	duration: number,
	otherStart: number,
	otherDuration: number,
): boolean {
	return otherStart < start + duration && otherStart + otherDuration > start;
}

function trackBusyAt(track: Track, start: number, duration: number): boolean {
	const overlaps = (c: { startTime: number; duration: number }) =>
		clipOverlaps(start, duration, c.startTime, c.duration);
	if (track.clips.some(overlaps)) return true;
	if (track.type === "text") {
		const titles =
			useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? [];
		return titles.some((c) => c.trackId === track.id && overlaps(c));
	}
	if (track.type === "graphics") {
		// Shapes, SVGs, stickers and Lottie live in the graphics engine, not in
		// track.clips, so without this a graphics row read as free under them.
		const graphics = useEngineStore.getState().getGraphicsEngine();
		if (!graphics) return false;
		return [
			...graphics.getAllShapeClips(),
			...graphics.getAllSVGClips(),
			...graphics.getAllStickerClips(),
			...graphics.getAllLottieClips(),
			...graphics.getAllPluginClips(),
		].some((c) => c.trackId === track.id && overlaps(c));
	}
	// 3D scenes and objects live in the scene engine. A busy 3D row covers the
	// rows behind it, so a piece must not reuse a free row there.
	if (track.type === "scene3d") {
		return sceneEngine.getSceneClipsForTrack(track.id).some(overlaps);
	}
	if (track.type === "object3d") {
		return sceneEngine.getObjectClipsForTrack(track.id).some(overlaps);
	}
	return false;
}

/**
 * Rows that take part in the stack. A backdrop is drawn behind everything and
 * captions over everything whatever their row, and audio is not drawn.
 */
function stacks(type: Track["type"]): boolean {
	return type !== "background" && type !== "captions" && type !== "audio";
}

/**
 * The row one piece goes on. `placed` holds the rows this scene's earlier
 * pieces went on; pieces arrive back to front (zOrder: backdrop, media, text).
 */
async function allocateTrack(
	hint: CompiledClip["trackHint"] | "graphics",
	start: number,
	duration: number,
	placed: ReadonlySet<string> = new Set(),
): Promise<string | undefined> {
	const type: Track["type"] =
		hint === "background"
			? "background"
			: hint === "captions"
				? "captions"
				: hint === "video"
					? "video"
					: hint === "image"
						? "image"
						: hint === "graphics"
							? "graphics"
							: "text";
	const tracks = useProjectStore.getState().project.timeline.tracks;
	// A free row is reused only in front of what the piece has to cover: rows
	// on screen at this time and rows this scene placed before it. Taken
	// further back, the piece was hidden: a Text row added from the timeline
	// menu goes in at the bottom, so a headline reusing it landed behind the
	// footage and behind its own picture. Of the rows that qualify, the one
	// furthest back is taken, which leaves the rows in front for later pieces.
	const covered = tracks.findIndex(
		(t) =>
			stacks(t.type) && (placed.has(t.id) || trackBusyAt(t, start, duration)),
	);
	let free: Track | undefined;
	for (let index = 0; index < tracks.length; index++) {
		const t = tracks[index];
		if (
			t.type === type &&
			!trackBusyAt(t, start, duration) &&
			(!stacks(type) || covered < 0 || index < covered)
		) {
			free = t;
		}
	}
	if (free) return free.id;
	const before = new Set(tracks.map((t) => t.id));
	// Index 0 is the front. Pieces arrive back to front (zOrder: backdrop,
	// media, text), so putting each new visual track at 0 leaves the text in
	// front of the media, as compose's own edit has it. Appending instead, as
	// this did, stacked them the other way round: the headline went behind the
	// media, and behind any footage already in the project. The backdrop is
	// behind everything wherever it sits; captions do not stack.
	const atFront = stacks(type);
	const res = await useProjectStore
		.getState()
		.addTrack(type, atFront ? 0 : undefined);
	if (!res.success) return undefined;
	return useProjectStore
		.getState()
		.project.timeline.tracks.find((t) => !before.has(t.id))?.id;
}

function setClipTiming(
	clipId: string,
	startTime: number,
	duration: number,
): void {
	const project = useProjectStore.getState().project;
	const tracks = project.timeline.tracks.map((t) => ({
		...t,
		clips: t.clips.map((c) =>
			c.id === clipId
				? { ...c, startTime, duration, inPoint: 0, outPoint: duration }
				: c,
		),
	}));
	useProjectStore.setState({
		project: {
			...project,
			timeline: { ...project.timeline, tracks },
			modifiedAt: Date.now(),
		},
	});
}

function setMediaOriginalUrl(mediaId: string, url: string): void {
	const project = useProjectStore.getState().project;
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, originalUrl: url } : m,
	);
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items },
			modifiedAt: Date.now(),
		},
	});
}

async function importUrlAsMedia(
	src: string,
	asVideo: boolean,
): Promise<string | null> {
	try {
		const res = await fetch(src, { credentials: "omit" });
		if (!res.ok) return null;
		const blob = await res.blob();
		const mime = blob.type || (asVideo ? "video/mp4" : "image/jpeg");
		const file = new File(
			[blob],
			asVideo ? "component-clip.mp4" : "component-still.jpg",
			{ type: mime },
		);
		const before = new Set(
			useProjectStore.getState().project.mediaLibrary.items.map((i) => i.id),
		);
		const imported = await useProjectStore.getState().importMedia(file);
		if (!imported.success) return null;
		const created = useProjectStore
			.getState()
			.project.mediaLibrary.items.find((i) => !before.has(i.id));
		if (!created) return null;
		setMediaOriginalUrl(created.id, src);
		return created.id;
	} catch {
		return null;
	}
}

async function insertMediaPiece(
	piece: CompiledClip,
	trackId: string,
	start: number,
): Promise<boolean> {
	const { width, height } = useProjectStore.getState().project.settings;
	const cx = piece.zone.x + piece.zone.w / 2;
	const cy = piece.zone.y + piece.zone.h / 2;
	const scale = Math.max(
		0.1,
		Math.min(1, Math.max(piece.zone.w, piece.zone.h)),
	);

	if (piece.src) {
		const mediaId = await importUrlAsMedia(piece.src, piece.kind === "video");
		if (mediaId) {
			const track = useProjectStore
				.getState()
				.project.timeline.tracks.find((t) => t.id === trackId);
			const before = new Set((track?.clips ?? []).map((c) => c.id));
			const added = await useProjectStore
				.getState()
				.addClip(trackId, mediaId, start);
			if (added.success) {
				const created = useProjectStore
					.getState()
					.project.timeline.tracks.find((t) => t.id === trackId)
					?.clips.find((c) => !before.has(c.id));
				if (created) {
					setClipTiming(created.id, start, piece.duration);
					useProjectStore.getState().updateClipTransform(created.id, {
						position: { x: (cx - 0.5) * width, y: (cy - 0.5) * height },
						scale: { x: scale, y: scale },
						fitMode: piece.mediaFit === "contain" ? "contain" : "cover",
						opacity: 1,
					});
					if (piece.kenBurns) {
						const emphasis: EmphasisAnimation = {
							type: "ken-burns",
							speed: 1,
							intensity: 0.35,
							loop: true,
						};
						useProjectStore
							.getState()
							.updateClipEmphasisAnimation(created.id, emphasis);
					}
					return true;
				}
			}
		}
	}

	const plate = useProjectStore
		.getState()
		.createShapeClip(trackId, start, "rectangle", piece.duration, {
			fill: { type: "solid", color: "#2a2a2a", opacity: 1 },
			stroke: { color: "#2a2a2a", width: 0, opacity: 1 },
		});
	if (!plate) return false;
	// A shape's place is 0–1 of the canvas, its size a multiple of its own base square.
	const base = shapeBaseSize(width, height);
	useProjectStore.getState().updateShapeTransform(plate.id, {
		position: { x: cx, y: cy },
		scale: { x: (piece.zone.w * width) / base, y: (piece.zone.h * height) / base },
		opacity: 1,
	});
	return true;
}

function zOrder(kind: CompiledClip["kind"]): number {
	if (kind === "background") return 0;
	if (kind === "media" || kind === "video") return 1;
	if (kind === "text") return 2;
	return 3;
}

export async function insertTemplateComponent(opts: {
	kind: string;
	values?: Record<string, string | string[]>;
	motion?: ComposeScene["motion"];
	atTime?: number;
	/**
	 * Expander settings, for a `slideshow`-style kind. Compose has taken these
	 * since it shipped; insert hardcoded three heuristic slides, so the two
	 * produced different decks from the same request.
	 */
	expand?: ComposeScene["expand"];
}): Promise<{
	ok: boolean;
	clipCount: number;
	trackCount: number;
	kind: string;
	error?: string;
}> {
	const kind = getKind(opts.kind);
	if (!kind) {
		return { ok: false, clipCount: 0, trackCount: 0, kind: opts.kind, error: `Unknown kind "${opts.kind}". template_component_list names the kinds there are.` };
	}

	const playhead =
		opts.atTime ?? useTimelineStore.getState().playheadPosition ?? 0;
	const ratio = canvasRatioFromProject();
	const values =
		opts.values && Object.keys(opts.values).length > 0
			? opts.values
			: placeholderValues(kind);
	const scenes = await flattenScenes(
		[
			{
				kind: opts.kind,
				values,
				motion: opts.motion,
				expand:
					kind.role === "expander"
						? (opts.expand ?? {
								slideCount: 3,
								includeTitleSlide: false,
								includeOutroSlide: false,
								heuristicOnly: true,
							})
						: undefined,
			},
		],
		ratio,
	);

	const history = useProjectStore.getState().actionHistory;
	const prevWindow = history.getAutoGroupWindow();
	history.setAutoGroupWindow(0);

	let clipCount = 0;
	let trackCount = 0;
	let cursor = playhead;
	const tracksBefore = new Set(
		useProjectStore.getState().project.timeline.tracks.map((t) => t.id),
	);

	try {
		for (const atomic of scenes) {
			const { width, height } = useProjectStore.getState().project.settings;
			const compiled = compileScene(atomic, ratio, { canvasWidth: width, canvasHeight: height });
			const ordered = [...compiled.clips].sort(
				(a, b) => zOrder(a.kind) - zOrder(b.kind),
			);
			const shareLanes = new Map<string, string>();
			// Rows this scene's pieces are on, so each later piece stays in front.
			const placed = new Set<string>();

			for (const piece of ordered) {
				const start = cursor + piece.start;
				const mediaHint: CompiledClip["trackHint"] | "graphics" =
					(piece.kind === "media" || piece.kind === "video") && !piece.src
						? "graphics"
						: piece.trackHint;

				let trackId = piece.shareTrack
					? shareLanes.get(piece.shareTrack)
					: undefined;
				if (!trackId) {
					trackId = await allocateTrack(
						mediaHint,
						start,
						piece.duration,
						placed,
					);
					if (piece.shareTrack && trackId) {
						shareLanes.set(piece.shareTrack, trackId);
					}
				}
				if (!trackId) continue;
				placed.add(trackId);
				if (!tracksBefore.has(trackId)) {
					trackCount += 1;
					tracksBefore.add(trackId);
				}

				if (piece.kind === "background") {
					// Compose expresses this as the edit's `timeline.background` — a
					// full-canvas plate. Inserting it as a text clip with a background
					// colour produced an 8px transparent box instead of a backdrop, so
					// the same component looked completely different composed vs
					// inserted. `applyBackgroundPreset` is the path the Inspector uses.
					const [{ applyBackgroundPreset }, { solidBackgroundPreset }] =
						await Promise.all([
							import("../services/background-track-ops"),
							import("../services/background-generator"),
						]);
					const applied = await applyBackgroundPreset(
						solidBackgroundPreset(piece.color ?? "#000000"),
					);
					if (applied) clipCount += 1;
					continue;
				}

				if (piece.kind === "captions") {
					// The compiled piece carries the bar zone the component puts its
					// captions in. `addSubtitle` alone ignores placement and centres
					// them, which is why an inserted `fitted_media_*_captions` did not
					// match the composed one.
					const centreY = piece.zone.y + piece.zone.h / 2;
					await useProjectStore.getState().addSubtitle({
						id: `cap_${Date.now()}_${clipCount}`,
						text: piece.text || "Captions",
						startTime: start,
						endTime: start + piece.duration,
						animationStyle: "karaoke",
						captionStyle: {
							align: {
								vertical:
									centreY < 0.4 ? "top" : centreY > 0.6 ? "bottom" : "middle",
							},
						},
					});
					clipCount += 1;
					continue;
				}

				if (piece.kind === "media" || piece.kind === "video") {
					const placed = await insertMediaPiece(piece, trackId, start);
					if (placed) clipCount += 1;
					continue;
				}

				const box = textBox(piece, piece.textAlign ?? "left", width);
				const clip = useProjectStore
					.getState()
					.createTextClip(
						trackId,
						start,
						piece.text || piece.slotKey,
						piece.duration,
						{
							fontFamily: piece.fontFamily ?? "Inter",
							fontSize: piece.fontSize ?? 48,
							color: piece.textColor ?? "#ffffff",
							textAlign: piece.textAlign ?? "left",
							maxWidth: box.maxWidth,
						},
					);
				if (!clip) continue;
				clipCount += 1;
				useProjectStore.getState().updateClipTransform(clip.id, { position: box.position });
				if (piece.kind === "text") {
					// The registry is asked, so a registered animation is kept; a
					// name nothing here draws fades in.
					const preset: TextAnimationId =
						piece.enter && getTextAnimation(piece.enter) ? piece.enter : "fade";
					useProjectStore
						.getState()
						.applyTextAnimationPreset(
							clip.id,
							preset,
							piece.inDuration ?? 0.5,
							0.3,
						);
					if (piece.unit || piece.stagger != null) {
						const titleEngine = useEngineStore.getState().getTitleEngine();
						const existing = titleEngine?.getTextClip(clip.id);
						if (titleEngine && existing?.animation) {
							titleEngine.updateTextClip(clip.id, {
								animation: {
									...existing.animation,
									unit: piece.unit ?? existing.animation.unit,
									stagger: piece.stagger ?? existing.animation.stagger,
								},
							});
						}
					}
				}
			}
			cursor += compiled.duration;
		}

		const proj = useProjectStore.getState().project;
		if (cursor > (proj.timeline.duration ?? 0)) {
			useProjectStore.setState({
				project: {
					...proj,
					timeline: { ...proj.timeline, duration: cursor },
					modifiedAt: Date.now(),
				},
			});
		}
	} finally {
		history.setAutoGroupWindow(prevWindow);
	}

	return { ok: true, clipCount, trackCount, kind: opts.kind };
}
