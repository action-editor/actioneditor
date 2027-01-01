/**
 * Text styling, effects, masks and crop (with auto reframe).
 * Re-exported by ../mcp-editor-ops.ts.
 */
import {
	type RunSpec,
	runsFromSpecs,
} from "@actioneditor/core/text/styled-runs";
import type {
	AspectRatioPreset,
	LUTData,
	Mask,
	MaskEngine,
	TextStyle,
	Transform,
} from "@actioneditor/core";
import {
	initializeBackgroundRemovalEngine,
	parseLutText,
	RENDERED_EFFECT_TYPES,
} from "@actioneditor/core";
import type { VideoEffectType } from "../../bridges/effects-bridge";
import { adoptClipEffectChain } from "../effect-chain-adopt";
import { commitPendingClipHistory } from "../../stores/project-store";
import {
	clamp01,
	normalizeColorWheels,
	normalizeCurves,
	normalizeHsl,
	num,
	parseKeyColor,
	parseMaskPoints,
	requireOneOf,
	requireStr,
	str,
} from "../mcp-arg-coercion";
import {
	type ProjectStore,
	type Report,
	classifyClip,
	getStoreForMutation,
	noop,
	withTimeout,
} from "./shared";
import { requireClipTrack } from "./timeline";

/**
 * How long to wait for a `<video>` to report its first frame.
 *
 * Generous, because this covers a cold CDN fetch of a large source file on a slow
 * connection, not just the decode.
 */
const VIDEO_LOAD_TIMEOUT_MS = 60_000;

// ── styling: text, effects, masks, crop ──────────────────────────────────────

/** Effects, masks and a crop are not drawn on a Lottie or a clip-kind clip (a countdown). */
async function requireStyledClip(store: ProjectStore, clipId: string): Promise<void> {
	await requireClipTrack(store, clipId);
	const kind = classifyClip(store, clipId);
	if (kind === "lottie" || kind === "plugin")
		throw new Error(`"${clipId}" is a ${kind} clip: effects, masks and crop are not drawn on it.`);
}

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
	for (const field of ["backgroundColor", "shadowColor", "strokeColor"]) {
		if (args[field] !== null) continue;
		style[field] = undefined;
		applied.push(field);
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
export function textRuns(text: string, value: unknown, tool: string) {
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
	const { getEffectsBridgeAsync } = await import("../../bridges/effects-bridge");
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
	await requireStyledClip(store, clipId);
	await warmEffectsBridge(store);

	const s = () => store.getState();
	const applied: string[] = [];

	// A chain loaded from the saved template sits on the clip but not in the
	// bridge, so the replace below would remove nothing and the save would carry
	// the old chain and the new one. See adoptClipEffectChain.
	{
		const { getEffectsBridge } = await import("../../bridges/effects-bridge");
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

		// Before anything is taken off: one unknown name used to leave the clip with none of its effects.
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
			const params = (entry.params as Record<string, unknown>) ?? {};
			const type = entry.type as VideoEffectType;
			const effect = s().addVideoEffect(
				clipId,
				type,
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

	const { useEngineStore } = await import("../../stores/engine-store");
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
			await requireStyledClip(store, clipId);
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
	await requireStyledClip(store, clipId);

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

	// An edge the call does not name stays where it is; a clip with no crop shows its whole frame.
	const clip = store
		.getState()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	const now = clip?.transform.crop;
	const edges = [args.x, args.y, args.width, args.height].some((edge) => edge !== undefined);
	// A shape alone was dropped, and the whole frame came back as the crop that was asked for.
	const crop =
		args.ratio !== undefined && !edges
			? middleOf(
					requireOneOf(args.ratio, CROP_RATIOS, "ratio", "editor_set_crop"),
					store.getState().project.mediaLibrary.items.find((m) => m.id === clip?.mediaId)?.metadata,
				)
			: {
					x: clamp01(args.x, now?.x ?? 0),
					y: clamp01(args.y, now?.y ?? 0),
					width: clamp01(args.width, now?.width ?? 1),
					height: clamp01(args.height, now?.height ?? 1),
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

const CROP_RATIOS = ["9:16", "1:1", "16:9", "4:5", "4:3"] as const;

/** The largest part of the source in this shape, cut from its middle. */
function middleOf(ratio: (typeof CROP_RATIOS)[number], source: { width?: number; height?: number } | undefined) {
	if (!source?.width || !source.height) {
		throw new Error("The size of this clip's source is not known. Pass x, y, width and height, or autoReframe: true.");
	}
	const [w, h] = ratio.split(":").map(Number);
	const wider = source.width / source.height / (w / h);
	const width = Math.min(1, 1 / wider);
	const height = Math.min(1, wider);
	return { x: (1 - width) / 2, y: (1 - height) / 2, width, height };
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

	// The file before its address: one kept in the browser is addressed `local://`,
	// which a video element cannot load. Unlike the Inspector, there's no "just
	// resize the canvas" fallback here — silently resizing the project instead of
	// reframing would look like success to the caller.
	const blobUrl = media.blob ? URL.createObjectURL(media.blob) : null;
	const url = blobUrl ?? media.originalUrl;
	if (!url) {
		throw new Error(
			`Media ${media.id} has neither a URL nor a loaded blob to analyse. Hydrate the project's media first, or pass explicit x/y/width/height.`,
		);
	}

	const video = document.createElement("video");
	video.crossOrigin = "anonymous";
	video.preload = "auto";
	video.muted = true;
	video.src = url;

	const ratio: AspectRatioPreset =
		args.ratio === undefined
			? "9:16"
			: requireOneOf(args.ratio, CROP_RATIOS, "ratio", "editor_set_crop");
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
				targetAspectRatio: ratio,
				// Clamped, not just defaulted: these feed a smoothing filter, and a
				// smoothing of 50 doesn't mean "very smooth", it means a broken track.
				trackingSpeed: clamp01(args.trackingSpeed, 0.5),
				smoothing: clamp01(args.smoothing, 0.7),
				padding: clamp01(args.padding, 0.1),
				centerBias: clamp01(args.centerBias, 0.3),
				followSubject: args.followSubject !== false,
				outputQuality: resolveAutoQuality(video.videoWidth, video.videoHeight),
			},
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
			targetRatio: ratio,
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
		if (blobUrl) URL.revokeObjectURL(blobUrl);
		video.src = "";
		video.remove();
	}
}
