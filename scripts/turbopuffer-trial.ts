/**
 * Trial load into turbopuffer:
 * what the already-indexed videos cost to write and how fast they answer.
 *
 * Usage:
 *   npx tsx scripts/turbopuffer-trial.ts            load up to 10 files with cards, then query
 *   npx tsx scripts/turbopuffer-trial.ts --files 3  fewer files
 *   npx tsx scripts/turbopuffer-trial.ts --query    query only (already loaded)
 *   npx tsx scripts/turbopuffer-trial.ts --delete   remove the trial namespace
 *
 * Needs TURBOPUFFER_API_KEY in .env.local (a key of the Dev organization);
 * TURBOPUFFER_REGION defaults to aws-us-east-1. Reads Postgres one file at a
 * time through the per-file indexes. Sends card text, scene descriptions and
 * scene vectors; files are named by a hash, and no file name, URL, account id
 * or email leaves the database.
 */

import { createHash } from "node:crypto";
import { config } from "dotenv";

config({ path: ".env.local" });

// A namespace with a vector column refuses a record without one, so records with vectors live apart.
const TEXT_NS = "trial-sources-text-v1";
const LOOK_NS = "trial-sources-look-v2";
const REGION = (process.env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim();
const KEY = (process.env.TURBOPUFFER_API_KEY ?? "").trim();
const BASE = `https://${REGION}.turbopuffer.com/v2/namespaces/`;
const arg = (name: string) => process.argv.includes(name);
const MAX_FILES = Number(process.argv[process.argv.indexOf("--files") + 1]) || 10;
const BATCH_ROWS = 2000;

type Row = Record<string, unknown>;

async function tpuf(ns: string, path: string, body: unknown, method = "POST"): Promise<{ ms: number; json: Row }> {
	const t = Date.now();
	const res = await fetch(`${BASE}${ns}${path}`, {
		method,
		headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`turbopuffer ${method} ${path || "/"} ${res.status}: ${text.slice(0, 400)}`);
	return { ms: Date.now() - t, json: text ? (JSON.parse(text) as Row) : {} };
}

const fileHash = (provider: string, fileId: string) => createHash("sha256").update(`${provider}\u0000${fileId}`).digest("hex").slice(0, 16);
const ms = (sec: unknown) => Math.round(Number(sec ?? 0) * 1000);

const TEXT_SCHEMA = {
	text: { type: "string", full_text_search: true },
	file: { type: "string" },
	rec: { type: "string" },
	posts: { type: "[]string" },
};
const LOOK_SCHEMA = {
	file: { type: "string" },
	rec: { type: "string" },
	look: { type: "[512]f16", ann: true },
};

function chunksOf<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

async function pages(read: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Row[]> {
	const out: Row[] = [];
	for (let from = 0; ; from += 1000) {
		const { data, error } = await read(from, from + 999);
		if (error) throw new Error(error.message);
		const rows = (data ?? []) as Row[];
		out.push(...rows);
		if (rows.length < 1000) return out;
	}
}

async function load() {
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const { loadFileCards } = await import("@/lib/cards/store");
	const supabase = getServiceSupabase();
	const { data: builds, error } = await supabase
		.from("source_card_builds")
		.select("provider, provider_file_id, cards")
		.gt("cards", 0)
		.order("cards", { ascending: false })
		.limit(MAX_FILES);
	if (error) throw new Error(error.message);
	const totals = { files: 0, cards: 0, frames: 0, scenes: 0, sceneRepeats: 0, cardRepeats: 0, requests: 0, bodyBytes: 0, billedBytes: 0, writeMs: 0 };
	for (const b of (builds ?? []) as Row[]) {
		const provider = String(b.provider);
		const fileId = String(b.provider_file_id);
		const file = fileHash(provider, fileId);
		const rows: Row[] = [];
		for (const c of await loadFileCards(supabase, { provider, fileId })) {
			rows.push({
				id: `${file}:c:${c.kind[0]}:${ms(c.t0)}-${ms(c.t1)}:${createHash("sha256").update(c.label ?? "").digest("hex").slice(0, 6)}`,
				rec: "card",
				file,
				kind: c.kind,
				t0_ms: ms(c.t0),
				t1_ms: ms(c.t1),
				role: c.role ?? null,
				text: [c.summary, c.text, c.label].filter(Boolean).join(" \n ").slice(0, 4000),
				posts: c.signposts.map((s) => `${s.kind}:${s.key}`.slice(0, 120)),
			});
			totals.cards++;
		}
		const moments = await pages((from, to) =>
			supabase
				.from("source_moments")
				.select("t_sec, t_end_sec, kind, caption, setting, action, camera")
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.order("t_sec")
				.range(from, to),
		);
		moments.forEach((m, i) => {
			rows.push({
				id: `${file}:f:${ms(m.t_sec)}:${i}`,
				rec: "frame",
				file,
				kind: String(m.kind ?? "caption"),
				t0_ms: ms(m.t_sec),
				t1_ms: ms(m.t_end_sec ?? m.t_sec),
				text: [m.caption, m.setting, m.action, m.camera].filter(Boolean).join(" \n ").slice(0, 4000),
			});
			totals.frames++;
		});
		const scenes = await pages((from, to) =>
			supabase
				.from("source_segment_embeddings")
				.select("t0, t1, embedding_clip")
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.order("t0")
				.range(from, to),
		);
		const sceneIds = new Set<string>();
		for (const s of scenes) {
			const vector = typeof s.embedding_clip === "string" ? (JSON.parse(s.embedding_clip) as number[]) : (s.embedding_clip as number[]);
			if (!Array.isArray(vector) || vector.length !== 512) continue;
			const sid = `${file}:s:${ms(s.t0)}-${ms(s.t1)}`;
			if (sceneIds.has(sid)) {
				totals.sceneRepeats++;
				continue;
			}
			sceneIds.add(sid);
			rows.push({ id: sid, rec: "scene", file, kind: "look", t0_ms: ms(s.t0), t1_ms: ms(s.t1), look: vector });
			totals.scenes++;
		}
		// One write may not name an id twice; a repeat here is two rows Postgres holds for one thing.
		const seenIds = new Set<string>();
		const unique = rows.filter((r) => {
			const id = String(r.id);
			if (seenIds.has(id)) {
				totals.cardRepeats++;
				return false;
			}
			seenIds.add(id);
			return true;
		});
		const sends = [...chunksOf(unique.filter((r) => !("look" in r)), BATCH_ROWS).map((batch) => ({ ns: TEXT_NS, batch })), ...chunksOf(unique.filter((r) => "look" in r), BATCH_ROWS).map((batch) => ({ ns: LOOK_NS, batch }))];
		for (const { ns, batch } of sends) {
			const body = { upsert_rows: batch, ...(ns === LOOK_NS ? { distance_metric: "cosine_distance", schema: LOOK_SCHEMA } : { schema: TEXT_SCHEMA }) };
			totals.bodyBytes += Buffer.byteLength(JSON.stringify(body));
			const { ms: took, json } = await tpuf(ns, "", body);
			totals.requests++;
			totals.writeMs += took;
			const billing = (json.billing ?? {}) as Row;
			totals.billedBytes += Number(billing.billable_logical_bytes_written ?? json.billable_logical_bytes_written ?? 0);
		}
		totals.files++;
		console.log(`file ${file}: ${rows.length} records (${moments.length} frames, ${scenes.length} scenes)`);
		// A pause between files so Postgres is never asked for two files' rows back to back.
		await new Promise((r) => setTimeout(r, 1500));
	}
	console.log("loaded", JSON.stringify(totals));
	const gb = totals.billedBytes / 1e9;
	console.log(`billed ${(totals.billedBytes / 1e6).toFixed(2)} MB logical; at $2/GB written that is $${(gb * 2).toFixed(4)}, and $${(gb * 0.33).toFixed(4)} a month to keep`);
}

async function query() {
	const run = async (name: string, body: Row, ns = TEXT_NS) => {
		const times: number[] = [];
		let last: Row = {};
		for (let i = 0; i < 4; i++) {
			const { ms: took, json } = await tpuf(ns, "/query", body);
			times.push(took);
			last = json;
		}
		const rows = (last.rows ?? []) as Row[];
		const perf = (last.performance ?? {}) as Row;
		console.log(
			`${name.padEnd(34)} first ${String(times[0]).padStart(5)} ms, then ${times.slice(1).join("/")} ms; rows ${rows.length || JSON.stringify(last.aggregations ?? last.aggregation_groups ?? "").slice(0, 80)}; server ${perf.server_total_ms ?? "?"} ms, cache ${perf.cache_temperature ?? "?"}`,
		);
		return rows;
	};
	await run("count by record kind", { aggregate_by: { n: ["Count"] }, group_by: ["rec"], top_k: 10 });
	for (const q of ["two kinds of people", "how much does it cost", "split-screen video call", "microphone"]) {
		await run(`words: ${q}`, { rank_by: ["text", "BM25", q], limit: 20, include_attributes: ["rec", "file", "t0_ms", "t1_ms"] });
	}
	await run("words, cards only", { rank_by: ["text", "BM25", "free money"], filters: ["rec", "Eq", "card"], limit: 20, include_attributes: ["file", "t0_ms"] });
	const posted = await run("cards with any signpost", { rank_by: ["t0_ms", "asc"], filters: ["And", [["rec", "Eq", "card"], ["kind", "Eq", "speech"]]], limit: 50, include_attributes: ["posts", "file"] });
	const post = posted.flatMap((r) => (r.posts as string[]) ?? []).find((p) => p.startsWith("topic:") || p.startsWith("logo:"));
	if (post) await run(`signpost ${post.slice(0, 22)}`, { rank_by: ["t0_ms", "asc"], filters: ["posts", "ContainsAny", [post]], limit: 100, include_attributes: ["file", "t0_ms"] });
	const scene = await run("one scene with its vector", { rank_by: ["t0_ms", "asc"], filters: ["rec", "Eq", "scene"], limit: 1, include_attributes: ["look", "file"] }, LOOK_NS);
	const vector = scene[0]?.look;
	if (Array.isArray(vector)) {
		await run("looks like (all files)", { rank_by: ["look", "ANN", vector], limit: 20, include_attributes: ["file", "t0_ms"] }, LOOK_NS);
		await run("looks like (one file)", { rank_by: ["look", "ANN", vector], filters: ["file", "Eq", scene[0].file], limit: 20, include_attributes: ["t0_ms"] }, LOOK_NS);
	} else if (scene[0]) {
		console.log(`the vector came back as ${typeof scene[0].look}, not a list`);
	}
	const some = (await run("ids of one file's cards", { rank_by: ["id", "asc"], filters: ["And", [["rec", "Eq", "card"], ["file", "Eq", String(posted[0]?.file ?? "")]]], limit: 1000 })).map((r) => r.id);
	if (some.length) await run(`which of ${some.length} ids exist`, { rank_by: ["id", "asc"], filters: ["id", "In", some], limit: 1000 });
	const multi = await tpuf(TEXT_NS, "/query", {
		queries: [
			{ rank_by: ["text", "BM25", "free money"], limit: 10 },
			{ rank_by: ["text", "BM25", "microphone"], filters: ["rec", "Eq", "frame"], limit: 10 },
			{ aggregate_by: { n: ["Count"] } },
		],
	});
	console.log(`three queries in one request: ${multi.ms} ms`);
}

async function main() {
	if (!KEY) throw new Error("TURBOPUFFER_API_KEY is not set in .env.local");
	if (arg("--delete")) {
		for (const ns of [TEXT_NS, LOOK_NS]) {
			const { ms: took } = await tpuf(ns, "", undefined, "DELETE");
			console.log(`deleted ${ns} in ${took} ms`);
		}
		return;
	}
	if (!arg("--query")) await load();
	await query();
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	},
);
