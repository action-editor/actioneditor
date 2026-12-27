/**
 * Shared types for the editor-side motion layer. The pure model lives in
 * lib/template/components/motion.ts; these are what the Inspector, the MCP
 * relay handlers and the Director's cards exchange inside the browser.
 */

import type {
	CompiledMotion,
	FaceBox,
	Look,
	MotionSpec,
} from "@/lib/template/components/motion";
import type { MotionClipExt } from "@/lib/editor/extensions";
import type { ZoneRect } from "@/lib/template/components/types";

export type GraphicsDensity = "light" | "medium" | "heavy";

/** Stamped on the saved editor data; absent = legacy project (sounds off). */
export const MOTION_VERSION = 1;

export interface ProjectMotionSettings {
	look: Look;
	soundsEnabled: boolean;
	density: GraphicsDensity;
	snapToBeat: boolean;
	avoidFace: boolean;
	/** `MOTION_VERSION` once the project has been touched by this feature; 0 for legacy. */
	motionVersion: number;
}

export interface ApplyMotionOptions {
	/** Wrap in one undo group (default true). */
	group?: boolean;
	/** Add the kind's default sounds on the SFX track (default: the project setting). */
	soundsEnabled?: boolean;
	/** Face box to lay out against; detected from the clip's frame when omitted and `avoidFace` is on. */
	face?: FaceBox | null;
	/** Beat grid in timeline seconds; read from the beat-sync bridge when omitted. */
	beats?: number[];
	/** Graphic kind slug, for kind-specific defaults and sounds. */
	kind?: string;
	/** Override the project Look for this clip. */
	look?: Look;
	/**
	 * Move the clip to the compiled start (lead-in and beat snap). Off by
	 * default so re-applying from the Inspector never shifts a placed clip;
	 * the graphic insert turns it on.
	 */
	retime?: boolean;
	/** A layout zone that overrides the `rest` knob (a recipe's piece). */
	zone?: ZoneRect;
	/**
	 * Leave a clip that already has a motion where it is, and keep the path, zoom or fill its
	 * graphic's recipe gave it. Without it the clip goes to the `rest` knob's place, which piled
	 * the parts of a lower third on top of each other when the Look changed. See `inPlaceOptions`.
	 */
	keepPlace?: boolean;
	/** The paints the Look gave the clip, kept with its motion (look-paint.ts); those it had when omitted. */
	paint?: MotionClipExt["paint"];
	/** The spoken word the graphic is anchored to, for beat snap. */
	anchorWord?: { start: number; end: number };
	/** Undo group label. */
	label?: string;
}

export interface ApplyMotionResult {
	ok: boolean;
	clipId: string;
	applied: MotionSpec | "custom";
	/** Sound clips added on the SFX track. */
	soundClipIds: string[];
	/** A `follow` spec ran motion tracking; its confidence and whether it fell back to a fixed rest. */
	tracking?: { trackId?: string; averageConfidence?: number; fellBack: boolean };
	/** What was compiled, for callers that lay out around it. */
	compiled?: CompiledMotion;
	error?: string;
}

export interface InsertGraphicOptions {
	kind: string;
	values?: Record<string, string | string[]>;
	motion?: Partial<MotionSpec>;
	/** Timeline seconds the graphic is anchored at (default: the playhead). */
	atTime?: number;
	durationSec?: number;
	/** Skip the face detector (tests, headless). */
	face?: FaceBox | null;
	/** The spoken word the graphic is anchored to, for beat snap. */
	anchorWord?: { start: number; end: number };
}

export interface InsertGraphicResult {
	ok: boolean;
	kind: string;
	clipIds: string[];
	clipCount: number;
	trackCount: number;
	/**
	 * Clips whose motion asked to follow the face or subject: whether motion
	 * tracking took (`fellBack: false`) or the clip sits at a fixed rest.
	 */
	follow?: Array<{ clipId: string; averageConfidence?: number; fellBack: boolean }>;
	error?: string;
}

export interface GraphicSuggestion {
	/** Timeline seconds. */
	atSec: number;
	durationSec?: number;
	kind: string;
	values: Record<string, string | string[]>;
	motion?: Partial<MotionSpec>;
	/** Which beat produced it (index into the plan's beats). */
	beatIndex?: number;
	/** Why it is here: the model, a keyword pop, or a long gap. */
	source: "model" | "keyword" | "gap" | "user";
	/** The beat's text, for the card. */
	beatText?: string;
}
