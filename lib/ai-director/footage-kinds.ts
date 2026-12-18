/**
 * What kind of footage each stretch of a file shows, read from its vision
 * index: faces per still, who is talking, on-screen text, captions, and the
 * products and logos that were tagged. A style recipe's slots ask for a kind
 * (style-recipes.ts); this says where a file has it.
 *
 * No I/O. An empty list means the file has no index, so nothing is known.
 */

import type { VisionOverview } from "@/lib/source/vision/details-shape";
import type { SlotFootage } from "./style-recipes";

export interface FootageSpan {
	t0: number;
	t1: number;
	kinds: SlotFootage[];
}

type OverviewPart = Pick<VisionOverview, "stills" | "captions" | "labels" | "text"> &
	Partial<Pick<VisionOverview, "stepSec" | "turns" | "durationSec">>;

/** Words in a caption that mean the frame is a screen, not a camera shot. */
const SCREEN_WORDS =
	/\b(screen ?(recording|shot|share|cast)|screenshot|interface|web ?(site|page)|browser|dashboard|software|app screen|slide|presentation|spreadsheet|chart|code editor|terminal|desktop|monitor|laptop screen|phone screen|menu|ui)\b/i;

const KIND_ORDER: SlotFootage[] = ["talking", "face", "person", "screen", "product", "broll"];

/** Share of a window a kind has to cover to count as what the window shows. */
const WINDOW_SHARE = 0.3;
/** Seconds of a kind a file needs before a recipe may count on it. */
const SUPPLY_SECONDS = 3;

/** The file as spans of one footage mix each, in time order. */
export function footageSpansFromOverview(overview: OverviewPart | null | undefined): FootageSpan[] {
	if (!overview || !Array.isArray(overview.stills) || overview.stills.length === 0) return [];
	const stills = [...overview.stills].sort((a, b) => a[0] - b[0]);
	const gaps = stills.slice(1).map((s, i) => s[0] - stills[i][0]).filter((g) => g > 0);
	const step = overview.stepSec && overview.stepSec > 0 ? overview.stepSec : gaps.length ? Math.min(...gaps) : 2;
	const turns = (overview.turns ?? []).filter((t) => Array.isArray(t) && t[2] > t[1]);
	const textSpans = (overview.text ?? []).flatMap((t) => t.spans ?? []);
	const productTimes = (overview.labels ?? [])
		.filter((l) => l.kind === "product" || l.kind === "logo")
		.flatMap((l) => l.times ?? []);
	const captions = overview.captions ?? [];

	const out: FootageSpan[] = [];
	for (let i = 0; i < stills.length; i++) {
		const [t, faces] = stills[i];
		const end = i + 1 < stills.length ? Math.min(stills[i + 1][0], t + step * 2) : t + step;
		const kinds = new Set<SlotFootage>();
		// A caption covers its own range; one stored as a single instant speaks for the still beside it.
		const caption =
			captions.find((c) => c.end > c.t && c.t <= t + 0.01 && c.end > t + 0.01) ??
			captions.find((c) => c.end <= c.t && Math.abs(c.t - t) <= step / 2);
		const words = `${caption?.caption ?? ""} ${caption?.setting ?? ""}`;
		const hasText = textSpans.some(([a, b]) => a < end && b > t);
		const screen = SCREEN_WORDS.test(words) || (hasText && faces === 0 && !caption);
		if (faces > 0) {
			kinds.add("person");
			kinds.add("face");
			if (turns.some(([, a, b]) => a < end && b > t)) kinds.add("talking");
		}
		if (screen) kinds.add("screen");
		if (productTimes.some((p) => p >= t - 0.01 && p < end)) kinds.add("product");
		if (faces === 0 && !screen) kinds.add("broll");
		const list = KIND_ORDER.filter((k) => kinds.has(k));
		const last = out[out.length - 1];
		if (last && Math.abs(last.t1 - t) < step && last.kinds.join() === list.join()) last.t1 = end;
		else out.push({ t0: t, t1: end, kinds: list });
	}
	return out;
}

function secondsByKind(spans: readonly FootageSpan[], t0: number, t1: number): Map<SlotFootage, number> {
	const got = new Map<SlotFootage, number>();
	for (const s of spans) {
		const shared = Math.min(s.t1, t1) - Math.max(s.t0, t0);
		if (shared <= 0) continue;
		for (const k of s.kinds) got.set(k, (got.get(k) ?? 0) + shared);
	}
	return got;
}

/** The kinds a window of the file shows for a good share of its length. */
export function footageIn(spans: readonly FootageSpan[], t0: number, t1: number): SlotFootage[] {
	const length = Math.max(0.1, t1 - t0);
	const got = secondsByKind(spans, t0, t1);
	return KIND_ORDER.filter((k) => (got.get(k) ?? 0) >= length * WINDOW_SHARE);
}

/** The kinds the whole file holds enough of to fill a slot. */
export function footageSupplyOf(spans: readonly FootageSpan[]): SlotFootage[] {
	const got = secondsByKind(spans, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY);
	return KIND_ORDER.filter((k) => (got.get(k) ?? 0) >= SUPPLY_SECONDS);
}

/** Whether footage of these kinds serves a slot that asks for `want`. A face is a person; a talking head is both. */
export function footageServes(have: readonly SlotFootage[], want: SlotFootage): boolean {
	if (want === "any") return true;
	if (have.includes(want)) return true;
	if (want === "person") return have.includes("face") || have.includes("talking");
	if (want === "face") return have.includes("talking");
	return false;
}

/** The stored still nearest the middle of a window, when one falls in or just beside it. */
export function stillFor(stills: ReadonlyArray<readonly [number, string]> | undefined, t0: number, t1: number): string | null {
	if (!stills?.length) return null;
	const mid = (t0 + t1) / 2;
	let best: string | null = null;
	let bestGap = Number.POSITIVE_INFINITY;
	for (const [t, url] of stills) {
		if (!url || t < t0 - 2 || t > t1 + 2) continue;
		const gap = Math.abs(t - mid);
		if (gap < bestGap) {
			best = url;
			bestGap = gap;
		}
	}
	return best;
}
