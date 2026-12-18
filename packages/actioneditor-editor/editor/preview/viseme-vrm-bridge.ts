/**
 * viseme-vrm-bridge.ts — Maps the 15 Oculus viseme IDs produced by
 * headtts-bridge.ts to additive speech morphs (five vowels + jawOpen).
 *
 * Speech and idle/expression are separate channels. visemeMorphWeights never
 * writes blink/look/smile; idleFaceWeights never writes the mouth.
 *
 * VRM mouth shapes: aa, ih, ou, ee, oh (+ jawOpen when the mesh has it)
 * Oculus visemes: sil, PP, FF, TH, DD, kk, CH, SS, nn, RR, aa, E, I, O, U
 */

export interface VrmViseme {
	/** VRM expression name (aa | ih | ou | ee | oh). */
	expr: string;
	/** Suggested weight 0–1. */
	weight: number;
}

/**
 * Mapping table from Oculus viseme IDs to VRM expression + weight.
 * Consonant visemes get lower weights (less mouth opening),
 * vowel visemes get high weights.
 */
const OCULUS_TO_VRM: Record<string, VrmViseme> = {
	sil: { expr: "aa", weight: 0 },
	PP: { expr: "ou", weight: 0.5 },
	FF: { expr: "ih", weight: 0.4 },
	TH: { expr: "oh", weight: 0.4 },
	DD: { expr: "ih", weight: 0.5 },
	kk: { expr: "oh", weight: 0.4 },
	CH: { expr: "ih", weight: 0.6 },
	SS: { expr: "ih", weight: 0.3 },
	nn: { expr: "ih", weight: 0.25 },
	RR: { expr: "oh", weight: 0.45 },
	aa: { expr: "aa", weight: 1.0 },
	E: { expr: "ee", weight: 0.9 },
	I: { expr: "ih", weight: 0.85 },
	O: { expr: "oh", weight: 0.9 },
	U: { expr: "ou", weight: 0.9 },
};

/** Additive mixes: lip shape + jaw. Consonants sit on a vowel, not a hard switch. */
const SPEECH_MIXES: Record<string, Partial<Record<SpeechMorphName, number>>> = {
	sil: {},
	PP: { ou: 0.5, jawOpen: 0.05 },
	FF: { ih: 0.4, jawOpen: 0.08 },
	TH: { oh: 0.4, jawOpen: 0.15 },
	DD: { ih: 0.5, jawOpen: 0.12 },
	kk: { oh: 0.4, jawOpen: 0.18 },
	CH: { ih: 0.6, jawOpen: 0.1 },
	SS: { ih: 0.3, jawOpen: 0.05 },
	nn: { ih: 0.25, jawOpen: 0.08 },
	RR: { oh: 0.45, jawOpen: 0.12 },
	aa: { aa: 1, jawOpen: 0.7 },
	E: { ee: 0.9, jawOpen: 0.35 },
	I: { ih: 0.85, jawOpen: 0.2 },
	O: { oh: 0.9, jawOpen: 0.55 },
	U: { ou: 0.9, jawOpen: 0.25 },
};

export function oculusToVrm(viseme: string): VrmViseme {
	return OCULUS_TO_VRM[viseme] ?? { expr: "aa", weight: 0 };
}

export const VRM_MOUTH_EXPRESSIONS = ["aa", "ih", "ou", "ee", "oh"] as const;

export type VisemeMorphName = (typeof VRM_MOUTH_EXPRESSIONS)[number];

export const SPEECH_MORPH_NAMES = [...VRM_MOUTH_EXPRESSIONS, "jawOpen"] as const;

export type SpeechMorphName = (typeof SPEECH_MORPH_NAMES)[number];

export const IDLE_FACE_MORPH_NAMES = [
	"blinkLeft",
	"blinkRight",
	"lookUp",
	"lookDown",
	"lookLeft",
	"lookRight",
	"eyeSquintLeft",
	"eyeSquintRight",
	"browInnerUp",
	"browLeftUp",
	"browRightUp",
	"happy",
	"cheekSquint",
] as const;

export type IdleFaceMorphName = (typeof IDLE_FACE_MORPH_NAMES)[number];

const BLINK_PERIOD_SEC = 3.2;
const BLINK_DUR_SEC = 0.12;

function emptySpeech(): Record<SpeechMorphName, number> {
	return {
		aa: 0,
		ih: 0,
		ou: 0,
		ee: 0,
		oh: 0,
		jawOpen: 0,
	};
}

/** Target weights for speech morphs given an Oculus viseme id. Zeros unspecified speech; never blink/smile/look. */
export function visemeMorphWeights(
	viseme: string,
	weight?: number,
): Record<SpeechMorphName, number> {
	const out = emptySpeech();
	const mix = SPEECH_MIXES[viseme];
	if (!mix || viseme === "sil") return out;
	const mapped = oculusToVrm(viseme);
	const basePrimary = mix[mapped.expr as SpeechMorphName] ?? mapped.weight;
	const scale =
		weight != null && basePrimary > 0 ? weight / basePrimary : 1;
	for (const name of SPEECH_MORPH_NAMES) {
		const v = mix[name];
		if (v != null) out[name] = v * scale;
	}
	return out;
}

export function blendVisemeMorphWeights(
	current: Partial<Record<string, number>>,
	viseme: string,
	lerp = 0.4,
): Record<SpeechMorphName, number> {
	const target = visemeMorphWeights(viseme);
	const out = emptySpeech();
	for (const expr of SPEECH_MORPH_NAMES) {
		const cur = current[expr] ?? 0;
		out[expr] = cur + (target[expr] - cur) * lerp;
	}
	return out;
}

/**
 * Idle life independent of speech: blink pulse ~every 3.2s, rest smile,
 * brow breathe, slow look left/right.
 */
export function idleFaceWeights(tSec: number): Record<IdleFaceMorphName, number> {
	const t = Number.isFinite(tSec) ? Math.max(0, tSec) : 0;
	const phase = t % BLINK_PERIOD_SEC;
	let blink = 0;
	if (phase < BLINK_DUR_SEC) {
		blink = Math.sin((phase / BLINK_DUR_SEC) * Math.PI);
	}
	const breathe = 0.04 + 0.03 * Math.sin(t * 0.7);
	const look = Math.sin(t * 0.35) * 0.08;
	return {
		blinkLeft: blink,
		blinkRight: blink,
		lookUp: 0,
		lookDown: 0,
		lookLeft: Math.max(0, look),
		lookRight: Math.max(0, -look),
		eyeSquintLeft: 0,
		eyeSquintRight: 0,
		browInnerUp: breathe,
		browLeftUp: breathe * 0.5,
		browRightUp: breathe * 0.5,
		happy: 0.12,
		cheekSquint: 0.04,
	};
}
