/**
 * Text, SVG, Lottie and plugin clips, and the graphics sideband that saves them.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type { TextStyle, Transform } from "@actioneditor/core";
import { svgAnimationPresetRegistry } from "@actioneditor/core";
import { DEFAULT_GRAPHIC_TRANSFORM } from "@actioneditor/core";
import {
	type LiveShapeLike,
	syncShapeGeometry,
} from "@/lib/editor/sideband/shape-clip";
import {
	type LiveSvgLike,
	syncSvgGeometry,
} from "@/lib/editor/sideband/svg-clip";
import { clamp01, num, requireStr, str } from "../mcp-arg-coercion";
import {
	requireSvgAnimation,
	requireTextAnimation,
} from "../mcp-registered-ids";
import {
	type ClipKind,
	type ProjectStore,
	addTrackAndGet,
	bumpTimelineDuration,
	getStore,
	getStoreForMutation,
	rowForNewClip,
	rowNamedFor,
} from "./shared";
import { textRuns } from "./styling";

// ── text ─────────────────────────────────────────────────────────────────────

export async function editorAddText(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const text = str(args.text);
	if (!text.trim()) throw new Error("text is required");
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;

	const start = Math.max(0, num(args.start, 0));
	const duration = num(args.duration, 5);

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
	const { trackId, trackNote } = await rowForNewClip(store, args.trackId, "text", () =>
		addTrackAndGet(store, "text", 0),
	);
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
				// "Also animate out": not unless it is asked for.
				(args.animationOut ?? typeof args.animationOutDuration === "number") ? num(args.animationOutDuration, 0.6) : 0,
			);
	}

	bumpTimelineDuration(store, start + duration);
	return { ok: true, clipId: clip.id, trackId, start, duration, ...(trackNote ? { trackNote } : {}) };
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
export function getSvgViewBox(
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

/** The size of an SVG clip as editor_set_props takes it: a share of the canvas's width, not a multiple of its viewBox. */
export function svgScaleShare(store: ProjectStore, clipId: string, { scale }: Pick<Transform, "scale">): { x: number; y: number } {
	const share = (by: number) => Math.round((1000 * by * getSvgViewBox(store, clipId).w) / store.getState().project.settings.width) / 1000;
	return { x: share(scale.x), y: share(scale.y) };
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
	const { registerBuiltinClipKinds } = await import("../../plugins/builtin");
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
		const { ensureTrack } = await import("../../editor/motion/editor-clips");
		const { trackId, trackNote } = await rowForNewClip(store, args.trackId, "graphics", async () => {
			const made = await ensureTrack("graphics", start, duration);
			if (!made) throw new Error("Failed to add a graphics row for the clip.");
			return made;
		});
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
			...(trackNote ? { trackNote } : {}),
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

	// Without a row the store takes the graphics row that is there, else adds one, once the file has been read.
	const named = rowNamedFor(store, args.trackId, "graphics");
	const clip = await s().createLottieClip({
		animationJson,
		url: url || undefined,
		mediaId: mediaId || undefined,
		startTime: Math.max(0, num(args.start, 0)),
		duration: typeof args.duration === "number" ? args.duration : undefined,
		trackId: named.trackId,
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
		...(clip.trackId ? named.note(clip.trackId) : {}),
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
	const { trackId, trackNote } = await rowForNewClip(store, args.trackId, "graphics", () =>
		addTrackAndGet(store, "graphics", 0),
	);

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
		...(trackNote ? { trackNote } : {}),
	};
}
