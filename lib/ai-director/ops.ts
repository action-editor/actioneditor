/**
 * ai-director/ops.ts — Typed EditOp union + an undo-safe executor for the AI
 * video chat director.
 *
 * The interpreter ([interpreter.ts](./interpreter.ts)) turns a chat message into
 * an ordered list of {@link EditOp}s; this module applies them to the LIVE editor
 * session (the global `project-store` the editor preview is bound to) and keeps
 * the durable `deckSpec` index ([openreel-extensions.ts](../openreel-extensions.ts))
 * in sync so subsequent turns can target "slide N".
 *
 * Each chat turn is wrapped in ONE undo group via `actionHistory.beginGroup` so a
 * single Ctrl+Z (or the chat's "Undo" button → `useProjectStore().undo()`)
 * reverts the whole instruction. Text/style edits also push to the property-level
 * `clipUndoStack` automatically inside the store.
 *
 * Nothing here throws on a bad op — invalid ops are skipped and reported in the
 * returned summary so the chat can degrade gracefully.
 */

import {
	useProjectStore,
	commitPendingClipHistory,
} from "@/packages/actioneditor-editor/stores/project-store";
import { deleteEngineClip } from "@/packages/actioneditor-editor/services/engine-clip-delete";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { DeckSpecExt, DeckSlideSpec } from "../editor/extensions";
import { readExtensionsFromProject, mergeExtensionBlocksIntoProject } from "../editor/ext-sync";
import { THEME_PRESETS, DEFAULT_THEME } from "../video-template/themes";
import { buildThemeBackgroundSvg } from "../video-template/background-image";
import { cleanLlmText } from "../video-template/text-clean";
import type { ResolvedTheme, VideoTemplateSettings } from "../video-template/types";
import { DEFAULT_VIDEO_TEMPLATE_SETTINGS } from "../video-template/types";
import { runDirectorMcpTool } from "./run-mcp-tool";
import { slideOrder } from "./storyboard-schema";

// ─── EditOp schema ────────────────────────────────────────────────────────────

export type CharacterKind = "avatar" | "talking-object";

export type EditOp =
	| { op: "create_from_source"; topic?: string }
	| { op: "edit_slide_text"; index: number; heading?: string; body?: string }
	| {
			op: "set_text_style";
			index: number;
			target?: "heading" | "body" | "both";
			color?: string;
			font?: string;
			size?: number;
	  }
	| { op: "reorder_slides"; order: number[] }
	| { op: "move_slide"; index: number; to: number }
	| { op: "add_slide"; at?: number; heading?: string; body?: string; narration?: string }
	| { op: "remove_slide"; index: number }
	| { op: "set_theme"; themeId: string }
	| { op: "set_background"; color?: string; gradient?: [string, string] }
	| { op: "generate_svg"; index: number; concept: string }
	| {
			op: "add_character";
			kind: CharacterKind;
			subject?: string;
			position?: "corner" | "side" | "center" | "full";
			voiceId?: string;
	  }
	/** Non-mutating: the user asked a question or wants feedback (see answer.ts). */
	| { op: "answer"; query: string }
	/**
	 * Confirmation-gated: change a pipeline-wide generation setting that affects
	 * FUTURE clips. Not applied by `executeOps` (the session surfaces it for
	 * Apply/Cancel and the inline surface persists it to pipeline_configs).
	 */
	| { op: "set_pipeline_setting"; path: string; value: unknown }
	/**
	 * Invoke a shared MCP registry tool (lib/mcp/registry.ts) so the in-app chat
	 * takes the SAME page/pipeline actions as the remote MCP server. Server-tools
	 * run via the cookie-authed /api/mcp/invoke bridge; browser-tools run locally
	 * through the relay handler map (no relay round-trip).
	 */
	| { op: "mcp_tool"; tool: string; args?: Record<string, unknown> }
	| { op: "clarify"; message: string };

export type EditOpName = EditOp["op"];

export const EDIT_OP_NAMES: EditOpName[] = [
	"create_from_source",
	"edit_slide_text",
	"set_text_style",
	"reorder_slides",
	"move_slide",
	"add_slide",
	"remove_slide",
	"set_theme",
	"set_background",
	"generate_svg",
	"add_character",
	"answer",
	"set_pipeline_setting",
	"mcp_tool",
	"clarify",
];

// ─── Compact deck state (interpreter input) ───────────────────────────────────

export interface CompactSlide {
	i: number;
	kind: string;
	heading: string;
	body: string;
}

export interface CompactDeck {
	topic: string;
	themeId: string;
	background: string;
	slideCount: number;
	slides: CompactSlide[];
}

const HEX_RE = /^#([0-9a-fA-F]{6})$/;

export function isHexColor(s: unknown): s is string {
	return typeof s === "string" && HEX_RE.test(s.trim());
}

/** Read the durable deck spec from the live project (or null when none built). */
export function readDeckSpec(): DeckSpecExt | null {
	try {
		const project = useProjectStore.getState().project as never;
		const ext = readExtensionsFromProject(project);
		return ext?.deckSpec ?? null;
	} catch {
		return null;
	}
}

/** A compact, token-cheap view of the deck for the interpreter prompt. */
export function readCompactDeck(maxFieldChars = 90): CompactDeck | null {
	const spec = readDeckSpec();
	if (!spec) return null;
	const clamp = (s: string | undefined) => {
		const t = (s ?? "").replace(/\s+/g, " ").trim();
		return t.length > maxFieldChars ? `${t.slice(0, maxFieldChars)}…` : t;
	};
	return {
		topic: spec.topic,
		themeId: spec.themeId,
		background: backgroundOf(spec),
		slideCount: spec.slides.length,
		slides: spec.slides.map((s) => ({
			i: s.index,
			kind: s.kind,
			heading: clamp(s.heading),
			body: clamp(s.body),
		})),
	};
}

function backgroundOf(spec: DeckSpecExt): string {
	const theme = THEME_PRESETS.find((t) => t.id === spec.themeId) ?? DEFAULT_THEME;
	return theme.background;
}

// ─── Executor ─────────────────────────────────────────────────────────────────

export interface ExecuteOpsContext {
	/** Editor context needed for character baking / uploads. */
	context: MediaEditorContext;
	/** Settings template for character ops (mode mix already applied by caller). */
	settings?: VideoTemplateSettings;
	signal?: AbortSignal;
}

export interface OpResult {
	op: EditOpName;
	ok: boolean;
	/** Human-readable line shown in the chat transcript. */
	summary: string;
}

export interface ExecuteOpsResult {
	results: OpResult[];
	/** Combined one-line summary for the undo group label / chat echo. */
	summary: string;
	/** True if at least one op mutated the project. */
	changed: boolean;
	/**
	 * How many `store.undo()` calls revert this whole turn: the chat's "Undo
	 * this" makes that many. 1, or 0 when the turn left nothing to undo.
	 */
	undoSteps: number;
}

// ─── Slide numbers ────────────────────────────────────────────────────────────

/**
 * A slide while the ops of one message run. An op names a slide by the number
 * it was shown with, and an op before it may have moved that slide, so each
 * slide keeps that number here. A slide the ops add has none.
 */
type RunningSlide = DeckSlideSpec & { shown?: number };

/** The slide that was shown as number `shown` (from 0), wherever it is by now. */
function slideShownAs(spec: DeckSpecExt, shown: number): RunningSlide | undefined {
	return (spec.slides as RunningSlide[]).find((s) => s.shown === shown);
}

/** Where a new slide goes to stand before the one shown as number `shown`. None: the end. */
function spotBefore(spec: DeckSpecExt, shown: number | undefined): number {
	const slides = spec.slides as RunningSlide[];
	if (shown == null) return slides.length;
	let spot = slides.findIndex((s) => s.shown === shown);
	// Removed by the same message: before the slide that came after it.
	if (spot < 0) spot = slides.findIndex((s) => s.shown != null && s.shown > shown);
	return spot < 0 ? slides.length : spot;
}

/**
 * The ops of one message in the order they run: slides go first, so that no
 * slide is moved only to be removed, then all moves as one new order, then the
 * rest as asked.
 */
function runningOrder(ops: EditOp[], count: number): EditOp[] {
	const moves = ops.flatMap((op) => {
		if (op.op === "move_slide") return [{ slide: op.index, to: Math.max(0, op.to) }];
		return op.op === "reorder_slides" ? op.order.map((slide, to) => ({ slide, to })) : [];
	});
	return [
		...ops.filter((op) => op.op === "remove_slide"),
		...(moves.length ? [{ op: "reorder_slides" as const, order: slideOrder(count, moves) }] : []),
		...ops.filter((op) => !["remove_slide", "move_slide", "reorder_slides"].includes(op.op)),
	];
}

/**
 * Apply an ordered op list to the live editor session inside one undo group.
 * `create_from_source` is handled by the session layer (it builds the whole deck)
 * and is ignored here.
 */
export async function executeOps(
	ops: EditOp[],
	ctx: ExecuteOpsContext,
): Promise<ExecuteOpsResult> {
	const store = useProjectStore.getState();
	// `create_from_source` (build), `answer` (Q&A) and `set_pipeline_setting`
	// (confirmation-gated, applied by the surface) are handled by the session
	// layer, not here — they never mutate the timeline. `mcp_tool` ops are run
	// separately below (they call the shared registry, not the deck timeline).
	const editOps = ops.filter(
		(o) =>
			o.op !== "create_from_source" &&
			o.op !== "answer" &&
			o.op !== "set_pipeline_setting" &&
			o.op !== "mcp_tool",
	);
	const mcpOps = ops.filter(
		(o): o is Extract<EditOp, { op: "mcp_tool" }> => o.op === "mcp_tool",
	);

	if (editOps.length === 0 && mcpOps.length === 0) {
		return { results: [], summary: "No changes.", changed: false, undoSteps: 0 };
	}

	// ── MCP registry tools (page/pipeline actions) run without touching the
	// deck undo group. Run them first so their results lead the summary.
	const mcpResults: OpResult[] = [];
	let mcpChanged = false;
	for (const op of mcpOps) {
		if (ctx.signal?.aborted) break;
		const r = await executeMcpTool(op);
		mcpResults.push(r);
		if (r.ok) mcpChanged = true;
	}

	if (editOps.length === 0) {
		return {
			results: mcpResults,
			summary: mcpResults.map((r) => r.summary).join("\n") || "No changes.",
			changed: mcpChanged,
			undoSteps: 0,
		};
	}

	// Pull a working copy of the deck spec to keep in sync as we mutate.
	let spec = readDeckSpec();
	if (spec) spec = { ...spec, slides: spec.slides.map((s): RunningSlide => ({ ...s, shown: s.index })) };

	const results: OpResult[] = [];
	const label = summarizeOps(editOps);

	const actionHistory = store.actionHistory;
	const group = actionHistory.beginGroup(`AI: ${label}`);
	let changed = false;
	try {
		for (const op of runningOrder(editOps, spec?.slides.length ?? 0)) {
			if (ctx.signal?.aborted) break;
			try {
				const r = await applyOp(op, spec, ctx);
				results.push(r.result);
				if (r.ok) changed = true;
				if (r.spec) spec = r.spec;
			} catch (err) {
				results.push({
					op: op.op,
					ok: false,
					summary: `Couldn't ${op.op.replace(/_/g, " ")}: ${
						err instanceof Error ? err.message : String(err)
					}`,
				});
			}
		}
	} finally {
		actionHistory.endGroup();
	}

	// Flush debounced text/graphics property edits so the undo footprint is
	// complete and deterministic right now (not after the 600ms timer).
	commitPendingClipHistory();

	// One undo() takes the whole group back. Counting the edits in it instead made
	// "Undo this" go on into what the user had done before the message.
	const after = useProjectStore.getState();
	const lastEdits = [after.actionHistory.peekUndo(), after.clipUndoStack.at(-1)];
	const undoSteps = lastEdits.some((edit) => edit?.groupId === group) ? 1 : 0;

	// Persist the updated deck spec (clip ids may have changed via add/remove).
	if (changed && spec) {
		try {
			const project = useProjectStore.getState().project as never;
			const slides = spec.slides.map((s) => {
				const { shown: _shown, ...slide } = s as RunningSlide;
				return slide;
			});
			mergeExtensionBlocksIntoProject(project, { deckSpec: { ...spec, slides } });
			useProjectStore.setState({ project: { ...useProjectStore.getState().project } });
		} catch (err) {
			console.warn("[ai-director] deckSpec re-persist failed:", err);
		}
	}

	const allResults = [...mcpResults, ...results];
	return {
		results: allResults,
		summary: allResults.map((r) => r.summary).join("\n") || "No changes.",
		changed: changed || mcpChanged,
		undoSteps,
	};
}

/**
 * Run one shared-registry tool from the in-app chat. Browser tools execute
 * locally via the relay handler map; server tools go through the cookie-authed
 * /api/mcp/invoke bridge. Never throws — returns an OpResult either way.
 */
async function executeMcpTool(
	op: Extract<EditOp, { op: "mcp_tool" }>,
): Promise<OpResult> {
	const result = await runDirectorMcpTool(op.tool, op.args ?? {});
	return { op: "mcp_tool", ok: result.ok, summary: result.summary };
}

interface ApplyResult {
	ok: boolean;
	result: OpResult;
	/** Updated deck spec (when the op changed it). */
	spec?: DeckSpecExt | null;
}

async function applyOp(
	op: EditOp,
	spec: DeckSpecExt | null,
	ctx: ExecuteOpsContext,
): Promise<ApplyResult> {
	const mk = (ok: boolean, summary: string, nextSpec?: DeckSpecExt | null): ApplyResult => ({
		ok,
		result: { op: op.op, ok, summary },
		spec: nextSpec,
	});

	switch (op.op) {
		case "clarify":
			return mk(false, op.message || "Could you clarify that?");

		case "edit_slide_text":
			return editSlideText(op, spec, mk);

		case "set_text_style":
			return setTextStyle(op, spec, mk);

		case "set_theme":
			return setThemeOrBackground({ themeId: op.themeId }, spec, mk);

		case "set_background":
			return setThemeOrBackground({ color: op.color, gradient: op.gradient }, spec, mk);

		case "remove_slide":
			return removeSlide(op, spec, mk);

		case "add_slide":
			return addSlide(op, spec, mk);

		case "reorder_slides":
			return reorderSlides(op.order, spec, mk);

		case "generate_svg":
			return generateSvgForSlide(op, spec, mk);

		case "add_character":
			return addCharacter(op, spec, ctx, mk);

		default:
			return mk(false, `Unsupported op: ${(op as EditOp).op}`);
	}
}

type MkFn = (ok: boolean, summary: string, nextSpec?: DeckSpecExt | null) => ApplyResult;

// ── edit_slide_text ──
function editSlideText(
	op: Extract<EditOp, { op: "edit_slide_text" }>,
	spec: DeckSpecExt | null,
	mk: MkFn,
): ApplyResult {
	if (!spec) return mk(false, "No deck to edit yet.");
	const slide = slideShownAs(spec, op.index);
	if (!slide) return mk(false, `Slide ${op.index + 1} not found.`);
	const store = useProjectStore.getState();
	let did = false;
	const next = { ...spec, slides: spec.slides.map((s) => ({ ...s })) };
	const nslide = slideShownAs(next, op.index)!;

	if (typeof op.heading === "string") {
		const text = cleanLlmText(op.heading);
		if (slide.headingClipId) {
			store.updateTextContent(slide.headingClipId, text);
			did = true;
		}
		nslide.heading = text;
	}
	if (typeof op.body === "string") {
		const text = cleanLlmText(op.body);
		if (slide.bodyClipId) {
			store.updateTextContent(slide.bodyClipId, text);
			did = true;
		}
		nslide.body = text;
	}
	if (!did) return mk(false, `Slide ${op.index + 1} has no editable text.`);
	return mk(true, `Updated slide ${op.index + 1} text.`, next);
}

// ── set_text_style ──
function setTextStyle(
	op: Extract<EditOp, { op: "set_text_style" }>,
	spec: DeckSpecExt | null,
	mk: MkFn,
): ApplyResult {
	if (!spec) return mk(false, "No deck to edit yet.");
	const slide = slideShownAs(spec, op.index);
	if (!slide) return mk(false, `Slide ${op.index + 1} not found.`);
	const store = useProjectStore.getState();
	const style: Record<string, unknown> = {};
	if (isHexColor(op.color)) style.color = op.color;
	if (op.font) style.fontFamily = op.font;
	if (typeof op.size === "number" && op.size > 0) style.fontSize = Math.round(op.size);
	if (Object.keys(style).length === 0) return mk(false, "No valid style change.");

	const target = op.target ?? "both";
	const ids: string[] = [];
	if ((target === "heading" || target === "both") && slide.headingClipId) ids.push(slide.headingClipId);
	if ((target === "body" || target === "both") && slide.bodyClipId) ids.push(slide.bodyClipId);
	if (ids.length === 0) return mk(false, `Slide ${op.index + 1} has no text to style.`);
	for (const id of ids) store.updateTextStyle(id, style as never);
	return mk(true, `Styled slide ${op.index + 1} text.`);
}

// ── set_theme / set_background (rebuild the full-timeline background SVG) ──
function setThemeOrBackground(
	change: { themeId?: string; color?: string; gradient?: [string, string] },
	spec: DeckSpecExt | null,
	mk: MkFn,
): ApplyResult {
	if (!spec) return mk(false, "No deck to edit yet.");
	const store = useProjectStore.getState();

	// Base theme: the requested preset, else the deck's current theme.
	let theme: ResolvedTheme =
		(change.themeId && THEME_PRESETS.find((t) => t.id === change.themeId)) ||
		THEME_PRESETS.find((t) => t.id === spec.themeId) ||
		DEFAULT_THEME;
	let label = change.themeId ? `theme "${theme.name}"` : "background";

	if (change.color || change.gradient) {
		const base = change.gradient?.[0] || change.color;
		const second = change.gradient?.[1];
		if (base && !isHexColor(base)) return mk(false, "Background color must be a hex value like #112233.");
		theme = {
			...theme,
			background: base || theme.background,
			backgroundGradient: change.gradient ? second ?? null : null,
		};
	}

	const width = spec.width ?? store.project.settings.width;
	const height = spec.height ?? store.project.settings.height;
	const bgTrackId = spec.tracks?.background;
	const oldBgId = spec.backgroundClipId;
	if (!bgTrackId) return mk(false, "Couldn't find the background layer.");

	// Determine the timeline span for the background (full deck duration).
	const duration = spec.slides.reduce((max, s) => Math.max(max, s.startTime + s.duration), 0) ||
		store.project.timeline.duration;

	const svgMarkup = buildThemeBackgroundSvg(theme, width, height);

	let newClipId = oldBgId;
	// Update in place when possible so the clip id (and deckSpec) stays stable.
	if (oldBgId && store.getSVGClipById(oldBgId)) {
		store.updateSVGClip(oldBgId, { svgContent: svgMarkup });
	} else {
		if (oldBgId) store.deleteSVGClip(oldBgId);
		const created = store.importSVG(svgMarkup, bgTrackId, 0, duration);
		newClipId = created?.id;
	}

	// Keep _shotstack.svgClipData (used by saveProjectAsTemplate) in sync.
	try {
		const project = store.project as unknown as Record<string, unknown>;
		const shot = (project._shotstack ?? {}) as Record<string, unknown>;
		const svgClipData = (shot.svgClipData ?? {}) as Record<string, Record<string, unknown>>;
		if (oldBgId && oldBgId !== newClipId) delete svgClipData[oldBgId];
		if (newClipId) {
			svgClipData[newClipId] = {
				...(svgClipData[newClipId] ?? {}),
				svgSrc: svgMarkup,
				startTime: 0,
				duration,
				trackId: bgTrackId,
				position: { x: 0, y: 0 },
				positionAnchor: "center",
				scale: 1,
				opacity: 1,
				clipWidth: width,
				clipHeight: height,
				canvasWidth: width,
				canvasHeight: height,
				originalAsset: { type: "svg", src: svgMarkup },
				originalClip: { width, height },
			};
		}
		shot.svgClipData = svgClipData;
		store.project && useProjectStore.setState({ project: { ...project, _shotstack: shot } as never });
	} catch {
		/* non-fatal */
	}

	const next: DeckSpecExt = {
		...spec,
		themeId: change.themeId ?? spec.themeId,
		backgroundClipId: newClipId,
	};
	return mk(true, `Changed ${label}.`, next);
}

// ── remove_slide ──
async function removeSlide(
	op: Extract<EditOp, { op: "remove_slide" }>,
	spec: DeckSpecExt | null,
	mk: MkFn,
): Promise<ApplyResult> {
	if (!spec) return mk(false, "No deck to edit yet.");
	const slide = slideShownAs(spec, op.index);
	if (!slide) return mk(false, `Slide ${op.index + 1} not found.`);
	const store = useProjectStore.getState();
	for (const id of clipIdsOf(slide)) {
		// Text and SVG clips live in their engines, not the timeline tracks.
		// removeClip reports a clip it cannot find in its result and does not
		// throw, so a catch here never ran and the slide's titles stayed.
		if (!deleteEngineClip(id)) await store.removeClip(id);
	}
	const remaining = spec.slides.filter((s) => s !== slide);
	const next = reflowAndReindex(remaining, spec, store);
	return mk(true, `Removed slide ${op.index + 1}.`, next);
}

// ── add_slide ──
function addSlide(
	op: Extract<EditOp, { op: "add_slide" }>,
	spec: DeckSpecExt | null,
	mk: MkFn,
): ApplyResult {
	if (!spec) return mk(false, "No deck to edit yet.");
	const store = useProjectStore.getState();
	const headingTrackId = spec.tracks?.heading;
	const bodyTrackId = spec.tracks?.body;
	if (!headingTrackId) return mk(false, "Couldn't find the heading layer.");

	const heading = cleanLlmText(op.heading ?? "New slide");
	const body = cleanLlmText(op.body ?? "");
	const minDur =
		(spec.slides.length > 0
			? spec.slides.reduce((sum, s) => sum + s.duration, 0) / spec.slides.length
			: 4) || 4;
	const duration = Math.max(3, Math.round(minDur));

	// Insert position (slide order index).
	const at = spotBefore(spec, op.at);

	// Create the new clips at time 0 first; reflow will move them.
	const headingClip = store.createTextClip(headingTrackId, 0, heading, duration, {
		fontWeight: 800,
		textAlign: "center",
	} as never);
	let bodyClipId: string | undefined;
	if (body && bodyTrackId) {
		const bc = store.createTextClip(bodyTrackId, 0, body, duration, {
			textAlign: "center",
		} as never);
		bodyClipId = bc?.id;
	}

	const newSlide: DeckSlideSpec = {
		index: -1, // assigned by reflow
		kind: "content",
		heading,
		body,
		startTime: 0,
		duration,
		headingClipId: headingClip?.id,
		bodyClipId,
		narration: cleanLlmText(op.narration ?? body ?? heading),
	};

	const ordered = [...spec.slides];
	ordered.splice(at, 0, newSlide);
	const next = reflowAndReindex(ordered, spec, store);
	return mk(true, `Added a slide at position ${at + 1}.`, next);
}

// ── reorder_slides ──
function reorderSlides(order: number[], spec: DeckSpecExt | null, mk: MkFn): ApplyResult {
	if (!spec) return mk(false, "No deck to edit yet.");
	// A number that is no slide is left out, a slide the order misses goes last.
	const ordered: DeckSlideSpec[] = order.flatMap((n) => slideShownAs(spec, n) ?? []);
	for (const s of spec.slides) if (!ordered.includes(s)) ordered.push(s);
	const store = useProjectStore.getState();
	const next = reflowAndReindex(ordered, spec, store);
	return mk(true, "Reordered slides.", next);
}

/**
 * Lay out `ordered` slides back-to-back from t=0, moving every clip of each slide
 * to its new start time, then renumber `index` to match the new order. Returns
 * the updated deck spec.
 */
function reflowAndReindex(
	ordered: DeckSlideSpec[],
	spec: DeckSpecExt,
	store: ReturnType<typeof useProjectStore.getState>,
): DeckSpecExt {
	let cursor = 0;
	const slides: DeckSlideSpec[] = [];
	for (let i = 0; i < ordered.length; i++) {
		const s = { ...ordered[i], index: i, startTime: cursor };
		for (const id of clipIdsOf(s)) {
			// Text and SVG clips live in their engines (see removeSlide): moveClip
			// does not find them, and the titles of a moved slide stayed behind.
			if (!store.updateEngineClipTiming(id, { startTime: cursor })) void store.moveClip(id, cursor);
		}
		slides.push(s);
		cursor += s.duration;
	}
	return { ...spec, slides };
}

// ── generate_svg ──
async function generateSvgForSlide(
	op: Extract<EditOp, { op: "generate_svg" }>,
	spec: DeckSpecExt | null,
	mk: MkFn,
): Promise<ApplyResult> {
	if (!spec) return mk(false, "No deck to edit yet.");
	const slide = slideShownAs(spec, op.index);
	if (!slide) return mk(false, `Slide ${op.index + 1} not found.`);
	const svgTrackId = spec.tracks?.svg;
	if (!svgTrackId) return mk(false, "This deck has no SVG layer; enable AI graphics first.");

	const store = useProjectStore.getState();
	const { generateSvg } = await import("../video-template/svg-generator");
	const theme = THEME_PRESETS.find((t) => t.id === spec.themeId) ?? DEFAULT_THEME;
	const settings: VideoTemplateSettings = { ...DEFAULT_VIDEO_TEMPLATE_SETTINGS, svgGraphicsEnabled: true };
	const svgMarkup = await generateSvg({
		concept: op.concept || `${slide.heading} icon`,
		settings,
		theme,
		strokeOnly: false,
	});

	// Replace the existing slide SVG if present.
	if (slide.svgClipId && store.getSVGClipById(slide.svgClipId)) {
		store.updateSVGClip(slide.svgClipId, { svgContent: svgMarkup });
		const next = patchSlide(spec, slide.index, { svgConcept: op.concept });
		return mk(true, `Updated slide ${op.index + 1} graphic.`, next);
	}
	const created = store.importSVG(svgMarkup, svgTrackId, slide.startTime, slide.duration);
	if (!created) return mk(false, "Couldn't create the graphic.");
	const next = patchSlide(spec, slide.index, { svgClipId: created.id, svgConcept: op.concept });
	return mk(true, `Added a graphic to slide ${op.index + 1}.`, next);
}

// ── add_character (avatar / talking object) ──
async function addCharacter(
	op: Extract<EditOp, { op: "add_character" }>,
	spec: DeckSpecExt | null,
	ctx: ExecuteOpsContext,
	mk: MkFn,
): Promise<ApplyResult> {
	if (!spec) return mk(false, "No deck to edit yet.");
	const store = useProjectStore.getState();
	const theme = THEME_PRESETS.find((t) => t.id === spec.themeId) ?? DEFAULT_THEME;
	const width = spec.width ?? store.project.settings.width;
	const height = spec.height ?? store.project.settings.height;
	const deckDuration =
		spec.slides.reduce((max, s) => Math.max(max, s.startTime + s.duration), 0) ||
		store.project.timeline.duration;

	const settings: VideoTemplateSettings = {
		...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
		...(ctx.settings ?? {}),
		avatarEnabled: op.kind === "avatar",
		talkingObjectEnabled: op.kind === "talking-object",
		talkingObjectSource: "ai",
		talkingObjectSubject: op.subject ?? ctx.settings?.talkingObjectSubject ?? "",
		avatarPosition: op.position ?? ctx.settings?.avatarPosition ?? "corner",
		avatarVoiceId: op.voiceId ?? ctx.settings?.avatarVoiceId ?? "",
	};

	// Reuse the deck-narrating presenter overlay from the generator.
	const { addPresenterOverlay } = await import("../video-template/build-slides-into-editor");
	const slides = spec.slides.map((s) => ({
		kind: s.kind,
		heading: s.heading,
		body: s.body,
		narration: s.narration ?? s.body ?? s.heading,
	})) as never;

	await addPresenterOverlay(useProjectStore, {
		slides,
		theme,
		settings,
		width,
		height,
		deckDuration,
		context: ctx.context,
		signal: ctx.signal,
	});

	const what = op.kind === "avatar" ? "avatar presenter" : `talking ${op.subject || "object"}`;
	return mk(true, `Added a ${what}.`, spec);
}

// ─── Small helpers ────────────────────────────────────────────────────────────

function clipIdsOf(s: DeckSlideSpec): string[] {
	return [s.headingClipId, s.bodyClipId, s.imageClipId, s.svgClipId, s.audioClipId].filter(
		(x): x is string => !!x,
	);
}

function patchSlide(spec: DeckSpecExt, index: number, patch: Partial<DeckSlideSpec>): DeckSpecExt {
	return {
		...spec,
		slides: spec.slides.map((s) => (s.index === index ? { ...s, ...patch } : s)),
	};
}

/** One-line label for the undo group + chat echo. */
export function summarizeOps(ops: EditOp[]): string {
	if (ops.length === 0) return "no changes";
	if (ops.length === 1) return describeOp(ops[0]);
	return `${ops.length} edits`;
}

function describeOp(op: EditOp): string {
	switch (op.op) {
		case "edit_slide_text":
			return `edit slide ${op.index + 1} text`;
		case "set_text_style":
			return `style slide ${op.index + 1}`;
		case "reorder_slides":
			return "reorder slides";
		case "move_slide":
			return `move slide ${op.index + 1}`;
		case "add_slide":
			return "add slide";
		case "remove_slide":
			return `remove slide ${op.index + 1}`;
		case "set_theme":
			return "change theme";
		case "set_background":
			return "change background";
		case "generate_svg":
			return `add graphic to slide ${op.index + 1}`;
		case "add_character":
			return `add ${op.kind}`;
		case "create_from_source":
			return "build deck";
		case "answer":
			return "answer a question";
		case "set_pipeline_setting":
			return `change pipeline setting ${op.path}`;
		case "mcp_tool":
			return `run ${op.tool}`;
		case "clarify":
			return "ask for clarification";
		default:
			return (op as EditOp).op;
	}
}
