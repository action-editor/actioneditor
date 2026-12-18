/**
 * Record what search, hubs, related moments and clip candidates answer today,
 * with timings, so later changes to ranking and linking can be judged against
 * it.
 *
 * Usage:
 *   BASELINE_EMAIL=you@example.com npx tsx scripts/linking-baseline.ts
 *   BASELINE_EMAIL=... npx tsx scripts/linking-baseline.ts --compare
 *
 * Reads only. Queries come from test/fixtures/linking-baseline/queries.json;
 * the answer is written to test/fixtures/linking-baseline/baseline.json, which
 * git ignores: it holds an account's file names and ids, so it stays local. With
 * --compare nothing is written: the run is compared with the saved file and
 * the differences are printed.
 *
 * The looks-like pass is left out (it needs a box and is not repeatable), and
 * candidates are the code's own, before any model picks among them.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "dotenv";

config({ path: ".env.local" });

const DIR = join(process.cwd(), "test/fixtures/linking-baseline");
const COMPARE = process.argv.includes("--compare");
const TOP = 20;
const RELATED_NOTES = 6;
const IDEA_FILES = 5;

const r3 = (n: number | undefined) => (typeof n === "number" ? Math.round(n * 1000) / 1000 : null);

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T }> {
	const t = Date.now();
	const value = await run();
	return { ms: Date.now() - t, value };
}

async function main() {
	const email = (process.env.BASELINE_EMAIL ?? "").trim();
	if (!email) throw new Error("set BASELINE_EMAIL to the account to measure");
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const { mediaSearch } = await import("@/lib/media/search/search");
	const { MOMENT_SOURCES } = await import("@/app/api/media/search/moments");
	const { relatedNotes, scopeHubs, scopeFiles } = await import("@/lib/clip/links/store");
	const { filesWithCards, loadCardLinks, loadFileCards } = await import("@/lib/cards/store");
	const { cardCandidates } = await import("@/lib/cards/ideas");

	const supabase = getServiceSupabase();
	const { data: user } = await supabase.from("users").select("id").ilike("email", email).limit(1).maybeSingle();
	if (!user?.id) throw new Error("no such account");
	const userId = String(user.id);
	const queries = JSON.parse(readFileSync(join(DIR, "queries.json"), "utf8")) as string[];

	const searches: Record<string, unknown> = {};
	for (const q of queries) {
		const { ms, value } = await timed(() =>
			mediaSearch(supabase, userId, { q, sources: ["name", ...MOMENT_SOURCES], limit: TOP }),
		);
		searches[q] = {
			ms,
			notSearched: value.notSearched ?? [],
			files: value.results.slice(0, TOP).map((f) => ({
				key: `${f.provider}::${f.fileId}`,
				on: f.matchedOn,
				score: r3(f.score),
			})),
			moments: value.moments.slice(0, TOP).map((m) => ({
				key: `${m.provider}::${m.fileId}`,
				t0: r3(m.t0),
				t1: r3(m.t1),
				on: m.matchedOn,
				score: r3(m.score),
			})),
		};
	}

	const scope = { kind: "account" } as const;
	const hubsRun = await timed(() => scopeHubs(supabase, userId, scope, { max: 12 }));
	const hubs = hubsRun.value.hubs.map((h) => ({ topic: h.topic, count: h.count, files: h.files, kind: h.kind ?? null }));

	const related: Record<string, unknown> = {};
	const asked = hubsRun.value.hubs.flatMap((h) => h.notes.slice(0, 1)).slice(0, RELATED_NOTES);
	for (const note of asked) {
		const id = `${note.provider}::${note.fileId}@${r3(note.t0)}-${r3(note.t1)}`;
		const { ms, value } = await timed(() => relatedNotes(supabase, userId, note, scope, { limit: 12 }));
		related[id] = {
			ms,
			files: value.files,
			analysed: value.analysed,
			truncated: value.truncated,
			related: value.related.map((x) => ({
				key: `${x.note.provider}::${x.note.fileId}`,
				t0: r3(x.note.t0),
				t1: r3(x.note.t1),
				kind: x.kind,
				strength: r3(x.strength),
				why: x.why,
			})),
		};
	}

	const ideas: Record<string, unknown> = {};
	const carded = (await filesWithCards(supabase, await scopeFiles(supabase, userId, scope)))
		.sort((a, b) => `${a.provider}::${a.fileId}`.localeCompare(`${b.provider}::${b.fileId}`))
		.slice(0, IDEA_FILES);
	for (const file of carded) {
		const { ms, value } = await timed(async () => {
			const [cards, links] = await Promise.all([loadFileCards(supabase, file), loadCardLinks(supabase, file)]);
			const speech = cards.filter((c) => c.kind === "speech").sort((a, b) => a.t0 - b.t0);
			return { cards: cards.length, links: links.length, candidates: cardCandidates(speech, links) };
		});
		ideas[`${file.provider}::${file.fileId}`] = {
			ms,
			cards: value.cards,
			links: value.links,
			candidates: value.candidates.slice(0, TOP).map((c) => ({
				spans: c.spans.map((s) => [r3(s.t0), r3(s.t1)]),
				joined: c.joined,
				link: c.link ?? null,
				score: r3(c.score),
				why: c.why,
			})),
		};
	}

	const out = { takenAt: new Date().toISOString(), searches, hubs: { ms: hubsRun.ms, hubs }, related, ideas };
	const file = join(DIR, "baseline.json");
	if (!COMPARE) {
		mkdirSync(DIR, { recursive: true });
		writeFileSync(file, `${JSON.stringify(out, null, "\t")}\n`);
		console.log(`wrote ${file}: ${queries.length} searches, ${hubs.length} hubs, ${asked.length} related, ${carded.length} idea files`);
		return;
	}
	const before = JSON.parse(readFileSync(file, "utf8")) as typeof out;
	const strip = (v: unknown): unknown =>
		JSON.parse(JSON.stringify(v, (k, val) => (k === "ms" || k === "takenAt" ? undefined : val)));
	let changed = 0;
	for (const part of ["searches", "hubs", "related", "ideas"] as const) {
		const a = strip(before[part]) as Record<string, unknown>;
		const b = strip(out[part]) as Record<string, unknown>;
		for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
			if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
			changed++;
			console.log(`changed: ${part} / ${key}`);
			// Which fields differ, so a change in reach (files, analysed) can be told from a change in ranking.
			const [x, y] = [a[key], b[key]] as Array<Record<string, unknown> | undefined>;
			for (const field of new Set([...Object.keys(x ?? {}), ...Object.keys(y ?? {})])) {
				const [fx, fy] = [JSON.stringify(x?.[field]), JSON.stringify(y?.[field])];
				if (fx !== fy) console.log(`  ${field}: ${(fx ?? "absent").slice(0, 160)} -> ${(fy ?? "absent").slice(0, 160)}`);
			}
		}
	}
	const msOf = (s: Record<string, unknown>) => Object.values(s).reduce<number>((n, v) => n + ((v as { ms?: number }).ms ?? 0), 0);
	console.log(`search time: ${msOf(before.searches)} ms before, ${msOf(out.searches)} ms now`);
	console.log(changed === 0 ? "same answers" : `${changed} answers changed`);
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
