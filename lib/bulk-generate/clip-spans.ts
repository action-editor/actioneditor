/**
 * A clip joined from several stretches, usually of one source video.
 *
 * An ordinary clip idea is one span (`startSec` to `endSec`). A joined idea
 * also carries `spans`: the stretches in play order (a hook from later in the
 * video, the body, a payoff). Generate reframes each span as its own piece of
 * footage and lays them end to end on the template's footage clip, so the
 * joins are cuts on the timeline, not a re-encoded file. `startSec`/`endSec`
 * stay the body's span, which is what length bands, the already-clipped
 * check and social copy read.
 *
 * Pure and client-safe.
 */

export interface ClipSpan {
	startSec: number;
	endSec: number;
	/**
	 * Set when the stretch comes from another file than the clip's own (a
	 * linked moment swapped in): that file, and a URL it plays from when known.
	 */
	provider?: string;
	providerFileId?: string;
	sourceId?: string;
	sourceUrl?: string;
}

/** Whether a span plays from another file than the clip it belongs to. */
export function spanHasOwnFile(span: ClipSpan): boolean {
	return !!span.provider && !!span.providerFileId;
}

/** Shorter than this is not a span worth a cut. */
const MIN_SPAN_SEC = 0.5;
/** A joined clip is a handful of moments, not a montage. */
export const MAX_CLIP_SPANS = 6;

/** The spans as stored, cleaned: finite, at least half a second, at most MAX_CLIP_SPANS. Fewer than two is not a joined clip. */
export function normalizeClipSpans(raw: unknown): ClipSpan[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: ClipSpan[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const startSec = Number(r.startSec ?? r.start_sec ?? r.fromSec);
		const endSec = Number(r.endSec ?? r.end_sec ?? r.toSec);
		if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
		if (startSec < 0 || endSec - startSec < MIN_SPAN_SEC) continue;
		const span: ClipSpan = { startSec: Math.round(startSec * 1000) / 1000, endSec: Math.round(endSec * 1000) / 1000 };
		const fileId = r.providerFileId ?? r.fileId;
		if (typeof r.provider === "string" && r.provider && typeof fileId === "string" && fileId) {
			span.provider = r.provider;
			span.providerFileId = fileId;
			if (typeof r.sourceId === "string" && r.sourceId) span.sourceId = r.sourceId;
			if (typeof r.sourceUrl === "string" && r.sourceUrl) span.sourceUrl = r.sourceUrl;
		}
		out.push(span);
		if (out.length >= MAX_CLIP_SPANS) break;
	}
	return out.length >= 2 ? out : undefined;
}

/** Seconds the joined clip plays. */
export function spansTotalSec(spans: readonly ClipSpan[]): number {
	return spans.reduce((sum, s) => sum + Math.max(0, s.endSec - s.startSec), 0);
}

/** A stable key for a set of spans, in play order (ids and caches). */
export function spansKey(spans: readonly ClipSpan[]): string {
	return spans
		.map((s) => `${Math.round(s.startSec * 1000)}-${Math.round(s.endSec * 1000)}${spanHasOwnFile(s) ? `@${s.provider}.${s.providerFileId}` : ""}`)
		.join("+");
}

/** The longest span of the clip's own file: the body, which `startSec`/`endSec` describe. */
export function bodySpan(spans: readonly ClipSpan[]): ClipSpan | undefined {
	let best: ClipSpan | undefined;
	const own = spans.filter((s) => !spanHasOwnFile(s));
	for (const s of own.length ? own : spans) if (!best || s.endSec - s.startSec > best.endSec - best.startSec) best = s;
	return best;
}
