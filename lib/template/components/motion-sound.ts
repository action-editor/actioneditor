/**
 * Default sound per motion graphic: a map from the enter / exit / emphasis
 * knobs and the graphic kind to an id in the SFX library
 * (lib/ai-director/sfx.ts, `editor_add_sound`). `compileMotion` calls this
 * and puts the hits on a dedicated SFX track at the Look's gain, ducked under
 * narration by the editor's ducking. Pure.
 */

import { SFX_LIBRARY, type SfxName } from "@/lib/ai-director/sfx";
import type { Emphasis, Enter, Exit, MotionSound, MotionSpec } from "./motion";

export const SFX_TRACK_NAME = "SFX";
export const SFX_BASE_GAIN_DB = -12;

const ENTER_SFX: Partial<Record<Enter, SfxName>> = {
	"fly-left": "whoosh",
	"fly-right": "whoosh",
	"fly-top": "whoosh",
	"fly-bottom": "whoosh",
	drop: "hit",
	pop: "pop",
	orbit: "whoosh",
	"spin-in": "swish",
	unfold: "swish",
};

const EXIT_SFX: Partial<Record<Exit, SfxName>> = {
	"fly-back": "whoosh",
	shrink: "pop",
	"drop-out": "swish",
	"spin-out": "swish",
};

const EMPHASIS_SFX: Partial<Record<Emphasis, SfxName>> = {
	shake: "hit",
	pulse: "pop",
	glow: "shimmer",
	flip3d: "swish",
};

/** Kinds whose enter sound is their own, whatever the knob says. */
const KIND_ENTER_SFX: Record<string, SfxName | SfxName[]> = {
	chapter_card: ["riser", "hit"],
	number_counter: "tick",
	media_swap: "swish",
	step_list: "click",
	sparkle: "shimmer",
	confetti: "pop",
	keyword_pop: "pop",
	highlight_box: "click",
	arrow_pointer: "swish",
	url_bar: "click",
	progress_bar: "tick",
};

/** The sound for an enter knob, or null for a silent enter. */
export function sfxForEnter(enter: Enter, kind?: string): SfxName[] {
	const own = kind ? KIND_ENTER_SFX[kind] : undefined;
	if (own) return Array.isArray(own) ? [...own] : [own];
	const id = ENTER_SFX[enter];
	return id ? [id] : [];
}

export function sfxForExit(exit: Exit): SfxName | null {
	return EXIT_SFX[exit] ?? null;
}

export function sfxForEmphasis(emphasis: Emphasis): SfxName | null {
	return EMPHASIS_SFX[emphasis] ?? null;
}

export interface SoundTiming {
	kind?: string;
	/** Seconds the enter takes; the hit lands as the clip settles. */
	enterSec: number;
	/** Seconds from the clip start where the exit begins. */
	exitAt: number;
	/** The Look's SFX gain. */
	lookGainDb?: number;
}

/**
 * Sound clips for a compiled motion. One hit per enter (a riser + hit for a
 * chapter card), one per exit, one per emphasis beat, all on the SFX track.
 */
export function soundsForMotion(spec: MotionSpec, timing: SoundTiming): MotionSound[] {
	if (!spec.sound) return [];
	const gainDb = timing.lookGainDb ?? SFX_BASE_GAIN_DB;
	const out: MotionSound[] = [];
	const enters = sfxForEnter(spec.enter, timing.kind);
	enters.forEach((id, i) => {
		// A riser leads the hit: it starts with the clip, the hit lands at the end of the enter.
		const leads = enters.length > 1 && i < enters.length - 1;
		const at = leads ? 0 : Math.max(0, timing.enterSec - SFX_LIBRARY[id].durationSec * 0.5);
		out.push({ sfx: id, at: round(at), gainDb, track: SFX_TRACK_NAME });
	});
	const exit = sfxForExit(spec.exit);
	if (exit && timing.exitAt > timing.enterSec) {
		out.push({ sfx: exit, at: round(timing.exitAt), gainDb, track: SFX_TRACK_NAME });
	}
	const emphasis = sfxForEmphasis(spec.emphasis);
	if (emphasis) {
		out.push({ sfx: emphasis, at: round(timing.enterSec + 0.1), gainDb: gainDb - 3, track: SFX_TRACK_NAME });
	}
	return out;
}

function round(n: number): number {
	return Math.round(n * 1000) / 1000;
}
