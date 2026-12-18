/**
 * A typed description searched straight against the scene-look vectors: does
 * it find shots no caption describes?
 *
 * Usage: npx tsx scripts/look-query-trial.ts ["a query" ...]
 *
 * The look search runs in production through the media_search tool
 * (scripts/mcptool.mjs), because only production holds the token of the
 * vision replicas that turn a query into a vector. Beside each hit is the
 * scene description stored nearest that time, so a person can judge it, and
 * the same query as a word search over the descriptions for comparison.
 * Reads only.
 */

import { execFileSync } from "node:child_process";
import { config } from "dotenv";

config({ path: ".env.local" });

const TOP = 6;
const DEFAULT_QUERIES = [
	"man in a tie at a desk",
	"microphone",
	"split-screen video call",
	"Google logo",
	"a chart on a computer screen",
	"a person laughing",
	"a house being unfolded from a truck",
	"a slide with large text",
	"someone holding a phone",
	"a dark room",
];

type Row = Record<string, unknown>;
type Moment = { provider: string; fileId: string; name?: string; t0: number; t1: number; score: number; snippet?: string };

function search(q: string, sources: string[]): { moments: Moment[]; visual?: Row; ms: number } {
	const t = Date.now();
	const out = execFileSync("node", ["scripts/mcptool.mjs", "media_search", JSON.stringify({ q, sources, limit: 30 })], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		timeout: 240_000,
	});
	const json = JSON.parse(out.slice(out.indexOf("{"))) as { moments?: Moment[]; visual?: Row };
	return { moments: json.moments ?? [], visual: json.visual, ms: Date.now() - t };
}

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The same footage is stored under two addresses in places; keep the first of each time and score. */
function distinct(moments: Moment[]): Moment[] {
	const seen = new Set<string>();
	return moments.filter((m) => {
		const key = `${Math.round(m.t0)}-${Math.round(m.t1)}-${m.score.toFixed(4)}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

async function main() {
	const asked = process.argv.slice(2).filter((a) => !a.startsWith("--"));
	const queries = asked.length ? asked : DEFAULT_QUERIES;
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const supabase = getServiceSupabase();

	const describedAt = async (m: Moment): Promise<string> => {
		const { data } = await supabase
			.from("source_moments")
			.select("t_sec, caption, setting, action")
			.eq("provider", m.provider)
			.eq("provider_file_id", m.fileId)
			.gte("t_sec", m.t0 - 6)
			.lte("t_sec", m.t1 + 6)
			.order("t_sec")
			.limit(1);
		const row = ((data ?? []) as Row[])[0];
		return row ? clean([row.caption, row.setting, row.action].filter(Boolean).join(" | "), 170) : "(no description stored near here)";
	};

	for (const q of queries) {
		const look = search(q, ["visual"]);
		const hits = distinct(look.moments).slice(0, TOP);
		console.log(`\n== ${q}   (look search ${look.ms} ms end to end; ${look.moments.length} moments, ${distinct(look.moments).length} distinct${look.visual?.status && look.visual.status !== "done" ? `; ${JSON.stringify(look.visual).slice(0, 200)}` : ""})`);
		console.log("   by look:");
		for (const m of hits) console.log(`     ${clean(m.name, 22).padEnd(22)} ${clock(m.t0).padStart(6)}  score ${m.score.toFixed(3)}  ${await describedAt(m)}`);
		if (hits.length === 0) console.log("     (nothing)");
		const words = search(q, ["caption"]);
		console.log(`   by the words of the descriptions (${words.ms} ms):`);
		const rows = distinct(words.moments).slice(0, TOP);
		for (const m of rows) console.log(`     ${clean(m.name, 22).padEnd(22)} ${clock(m.t0).padStart(6)}  score ${m.score.toFixed(3)}  ${clean(m.snippet, 170)}`);
		if (rows.length === 0) console.log("     (nothing)");
	}
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	},
);
