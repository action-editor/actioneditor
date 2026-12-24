/**
 * What template_get answers about a saved template's ShotStack edit: a compact
 * summary of its layers, or one field by its path. The account's tool
 * (lib/mcp/tools/templates.ts) and a guest's (lib/ai-director/guest-template-tools.ts,
 * over the templates kept in this browser) read a template the same way.
 *
 * Browser-safe: no imports.
 */

interface ShotstackClipLike {
	asset?: { type?: string; src?: string; text?: string };
	start?: number | string;
	length?: number | string;
	position?: string;
	transition?: { in?: string; out?: string };
}

export interface ShotstackEditLike {
	timeline?: { tracks?: Array<{ clips?: ShotstackClipLike[] }>; background?: string };
	output?: { size?: { width?: number; height?: number } };
}

function num(v: unknown, fallback = 0): number {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
		return Number(v);
	}
	return fallback;
}

/**
 * Resolve a dot/bracket path against an object, e.g.
 * "timeline.tracks[0].clips[1].asset.text" or "output.size.width".
 * Returns { found, value }.
 */
export function getByPath(
	root: unknown,
	path: string,
): { found: boolean; value: unknown } {
	const segments = path
		.replace(/\[(\w+)\]/g, ".$1")
		.split(".")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	let cur: unknown = root;
	for (const seg of segments) {
		if (cur == null || typeof cur !== "object") return { found: false, value: undefined };
		const idx = /^\d+$/.test(seg) ? Number(seg) : seg;
		cur = (cur as Record<string | number, unknown>)[idx];
		if (cur === undefined) return { found: false, value: undefined };
	}
	return { found: true, value: cur };
}

/** Compact, model-friendly summary of a template's ShotStack edit. */
export function summarizeEdit(edit: ShotstackEditLike | null | undefined) {
	const tracks = edit?.timeline?.tracks ?? [];
	const size = edit?.output?.size;
	let clipCount = 0;
	const layers = tracks.map((track, trackIndex) => {
		const clips = (track.clips ?? []).map((c) => {
			clipCount++;
			return {
				type: c.asset?.type ?? "unknown",
				start: num(c.start),
				length: num(c.length, 5),
				...(c.asset?.src ? { src: c.asset.src } : {}),
				...(c.asset?.text ? { text: c.asset.text } : {}),
				...(c.position ? { position: c.position } : {}),
				...(c.transition?.in ? { transitionIn: c.transition.in } : {}),
				...(c.transition?.out ? { transitionOut: c.transition.out } : {}),
			};
		});
		return { trackIndex, clips };
	});
	return {
		width: size?.width ?? null,
		height: size?.height ?? null,
		background: edit?.timeline?.background ?? null,
		trackCount: tracks.length,
		clipCount,
		layers,
	};
}
