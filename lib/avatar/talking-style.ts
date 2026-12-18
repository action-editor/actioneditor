/** Talking overlay style and reuse-motion plate rules. */

export type TalkingStyle = "auto" | "photo" | "stylized";
export type VoiceGender = "male" | "female";

const STYLES = new Set<TalkingStyle>(["auto", "photo", "stylized"]);

export function parseTalkingStyle(value: unknown): TalkingStyle {
	if (typeof value === "string" && STYLES.has(value as TalkingStyle)) {
		return value as TalkingStyle;
	}
	return "auto";
}

/** Hop override wins; `auto` falls through to the avatar default. */
export function resolveTalkingStyle(
	hop?: unknown,
	avatar?: unknown,
): TalkingStyle {
	const authored = parseTalkingStyle(hop);
	if (authored !== "auto") return authored;
	return parseTalkingStyle(avatar);
}

export function hopWasTalkingOverlay(hop: {
	talking_style?: string | null;
	script?: string | null;
	wan_plate_url?: string | null;
}): boolean {
	const style = hop.talking_style;
	if (style === "photo" || style === "stylized") return true;
	// Pre-column takes: a scripted hop's output is the composited file.
	if (!hop.wan_plate_url && typeof hop.script === "string" && hop.script.trim()) {
		return true;
	}
	return false;
}

/**
 * Plate to lip-sync. `reuseMotion` on an already-overlaid take without a
 * stored Wan plate is refused — re-overlaying that MP4 bakes a mouth disk.
 */
export function reuseMotionVideoUrl(
	hop: {
		output_url?: string | null;
		wan_plate_url?: string | null;
		talking_style?: string | null;
		script?: string | null;
	},
	opts: { videoUrl?: string | null; reuseMotion?: boolean },
): string | undefined {
	const explicit = typeof opts.videoUrl === "string" ? opts.videoUrl.trim() : "";
	const plate =
		typeof hop.wan_plate_url === "string" ? hop.wan_plate_url.trim() : "";
	const out = typeof hop.output_url === "string" ? hop.output_url.trim() : "";
	if (explicit && /^https?:\/\//i.test(explicit)) {
		if (plate && out && explicit === out) return plate;
		return explicit;
	}
	if (!opts.reuseMotion) return undefined;
	if (plate && /^https?:\/\//i.test(plate)) return plate;
	if (hopWasTalkingOverlay(hop)) {
		throw new Error(
			"reuseMotion needs the stored Wan plate; this take was already overlaid. Re-run without reuseMotion to generate new motion.",
		);
	}
	return out && /^https?:\/\//i.test(out) ? out : undefined;
}

const KOKORO_FEMALE = /^(af_|bf_|jf_|zf_|ff_|ef_|hf_|if_|pf_|sf_)/i;
const KOKORO_MALE = /^(am_|bm_|jm_|zm_|fm_|em_|hm_|im_|pm_|sm_)/i;

export function parseVoiceGender(value: unknown): VoiceGender | null {
	if (value === "male" || value === "female") return value;
	return null;
}

export function parseFaceGender(value: unknown): VoiceGender | null {
	if (value === "male" || value === "female") return value;
	if (value === 1 || value === "1") return "male";
	if (value === 0 || value === "0") return "female";
	return null;
}

/** Kokoro prefix, or a clone row's stored gender. */
export function voiceGenderOf(
	voiceId: string | null | undefined,
	cloneGender?: string | null,
): VoiceGender | null {
	const id = typeof voiceId === "string" ? voiceId.trim() : "";
	if (!id) return null;
	if (id.startsWith("clone:")) {
		return parseVoiceGender(cloneGender);
	}
	if (KOKORO_FEMALE.test(id)) return "female";
	if (KOKORO_MALE.test(id)) return "male";
	return null;
}

export function voiceFaceWarning(
	voice: VoiceGender | null | undefined,
	face: VoiceGender | null | undefined,
): string | null {
	if (!voice || !face || voice === face) return null;
	return `Voice sounds ${voice} but the on-screen face reads ${face}. Lips will still run — pick a matching voice if that looks wrong.`;
}
