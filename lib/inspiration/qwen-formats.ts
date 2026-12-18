import type { getServiceSupabase } from "@/lib/supabase/service";
import { FORMAT_IDS, parseFormatId, type FormatId } from "./format-taxonomy";
import { FORMAT_LABELS } from "./format-taxonomy";

type Supa = ReturnType<typeof getServiceSupabase>;

export const FORMAT_CLASSIFY_SYSTEM = `You classify short-form video formats. Reply with ONLY one of: ${FORMAT_IDS.join(", ")}.`;

export function parseFormatClassifyResponse(raw: string): FormatId | null {
	const first = raw.trim().split(/[\n,.]/)[0] ?? "";
	return parseFormatId(first);
}

const CAPTION_HINTS: Array<{ re: RegExp; id: FormatId }> = [
	{ re: /\bpov\b/i, id: "pov" },
	{ re: /\b(stitch|duet|reaction)\b/i, id: "stitch-reaction" },
	{ re: /\b(green\s*screen)\b/i, id: "green-screen" },
	{ re: /\b(before\s*after|glow\s*up)\b/i, id: "before-after" },
	{ re: /\b(day in the life|grwm)\b/i, id: "day-in-the-life" },
	{ re: /\b(tutorial|how to|screen ?record)\b/i, id: "tutorial-screen" },
	{ re: /\b(storytime|story time)\b/i, id: "storytime" },
	{ re: /\b(skit|sketch)\b/i, id: "skit" },
	{ re: /\b(list|reasons? why|#1)\b/i, id: "listicle-text" },
	{ re: /\b(unboxing|ugc|demo)\b/i, id: "product-demo" },
];

export function classifyCaptionHeuristic(caption: string | null | undefined): FormatId {
	const text = caption ?? "";
	for (const { re, id } of CAPTION_HINTS) {
		if (re.test(text)) return id;
	}
	return "talking-head-captions";
}

export async function classifyPendingReferences(supabase: Supa, limit = 80): Promise<number> {
	const { data } = await supabase
		.from("viral_references")
		.select("id, caption, format_id")
		.is("format_id", null)
		.limit(limit);
	let n = 0;
	for (const row of data ?? []) {
		const format_id = classifyCaptionHeuristic(row.caption as string | null);
		const { error } = await supabase
			.from("viral_references")
			.update({ format_id })
			.eq("id", row.id);
		if (!error) {
			await supabase.from("viral_analyses").upsert(
				{ viral_reference_id: row.id, format_id, structure_json: { via: "caption" } },
				{ onConflict: "viral_reference_id" },
			);
			n++;
		}
	}
	return n;
}

export async function rollupPatternCards(
	supabase: Supa,
	windowDays: 7 | 30 = 7,
): Promise<number> {
	const col = windowDays === 30 ? "window_30d" : "window_7d";
	const { data: refs } = await supabase
		.from("viral_references")
		.select("format_id, platform, scope, velocity, is_ad, niche_tags")
		.eq(col, true)
		.eq("is_ad", false)
		.neq("platform", "meta_ads")
		.limit(400);
	const byKey = new Map<
		string,
		{ count: number; ad: number; velocity: number[]; format_id: string; platform: string; scope: string }
	>();
	for (const r of refs ?? []) {
		const format_id = parseFormatId(r.format_id as string) ?? "talking-head-captions";
		const platform = String(r.platform ?? "all");
		const scope = String(r.scope ?? "overall");
		const key = `${scope}|${platform}|${format_id}`;
		const cur = byKey.get(key) ?? {
			count: 0,
			ad: 0,
			velocity: [],
			format_id,
			platform,
			scope,
		};
		cur.count++;
		if (r.is_ad) cur.ad++;
		if (typeof r.velocity === "number") cur.velocity.push(r.velocity);
		byKey.set(key, cur);
	}

	const total = [...byKey.values()].reduce((s, v) => s + v.count, 0) || 1;
	let n = 0;
	for (const row of byKey.values()) {
		const share = row.count / total;
		const rising = share >= 0.08;
		const fading = share < 0.03;
		const median = row.velocity.slice().sort((a, b) => a - b)[Math.floor(row.velocity.length / 2)] ?? 0;
		const { error } = await supabase.from("viral_formats").upsert(
			{
				scope: row.scope,
				platform: row.platform,
				window_days: windowDays,
				format_id: row.format_id,
				share,
				median_velocity: median,
				ad_rate: row.count ? row.ad / row.count : 0,
				rising,
				fading,
				rolled_up_at: new Date().toISOString(),
			},
			{ onConflict: "scope,platform,window_days,format_id" },
		);
		if (!error) n++;
	}

	const { data: topics } = await supabase
		.from("trend_topics")
		.select("query, source")
		.eq("status", "active")
		.order("fetched_at", { ascending: false })
		.limit(8);
	const formats = [...byKey.values()]
		.sort((a, b) => b.count - a.count)
		.slice(0, 6)
		.map((f) => ({
			format_id: f.format_id,
			label: FORMAT_LABELS[f.format_id as FormatId] ?? f.format_id,
			rising: f.count / total >= 0.08,
			fading: f.count / total < 0.03,
		}));
	const hintParts = formats.filter((f) => f.rising).map((f) => f.label).slice(0, 3);
	await supabase.from("niche_pattern_cards").upsert(
		{
			niche: "overall",
			platform: "all",
			window_days: windowDays,
			formats,
			topics: (topics ?? []).map((t) => ({ query: t.query, source: t.source })),
			hint: hintParts.length
				? `This week prefer ${hintParts.join(", ")} openings.`
				: null,
			rolled_up_at: new Date().toISOString(),
		},
		{ onConflict: "niche,platform,window_days" },
	);
	return n;
}
