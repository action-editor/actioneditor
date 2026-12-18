/**
 * How much card ranking differs between text-vector models: two small ones a
 * browser can run (here run locally) and two that turbopuffer runs itself.
 *
 * Usage:
 *   npx tsx scripts/embedding-compare.ts           load (once), then compare
 *   npx tsx scripts/embedding-compare.ts --full    the same with the fuller card text (said, seen, in frame, on screen)
 *   npx tsx scripts/embedding-compare.ts --delete  remove the trial namespace (add --full for the other one)
 *
 * Cards come from the trial text namespace (scripts/turbopuffer-trial.ts must
 * have run). Queries are test/fixtures/linking-baseline/queries.json. The
 * small models are downloaded once into EMBED_CACHE (default: ./.cache-embed).
 * Writes the full result to EMBED_OUT when set.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "dotenv";

config({ path: ".env.local" });

const TEXT_NS = "trial-sources-text-v1";
const FULL = process.argv.includes("--full");
const EMBED_NS = FULL ? "trial-sources-embed-full-v1" : "trial-sources-embed-v1";
const REGION = (process.env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim();
const KEY = (process.env.TURBOPUFFER_API_KEY ?? "").trim();
const NATIVE = [
	{ name: "qwen3-0.6b (turbopuffer)", model: "qwen/qwen3-embedding-0p6b", text: "text_q", vec: "vec_q" },
	{ name: "nemotron-8b (turbopuffer)", model: "nvidia/nemotron-3-embed-8b", text: "text_n", vec: "vec_n" },
] as const;
const LOCAL = [
	{ name: "bge-small (browser-class)", model: "Xenova/bge-small-en-v1.5", queryPrefix: "Represent this sentence for searching relevant passages: " },
	{ name: "MiniLM-L6 (browser-class)", model: "Xenova/all-MiniLM-L6-v2", queryPrefix: "" },
] as const;
const TOP = 10;

type Row = Record<string, unknown>;

async function tpuf(ns: string, path: string, body: unknown, method = "POST"): Promise<Row> {
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(`https://${REGION}.turbopuffer.com/v2/namespaces/${ns}${path}`, {
			method,
			headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await res.text();
		if (res.status === 429 && attempt < 6) {
			await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
			continue;
		}
		if (!res.ok) throw new Error(`turbopuffer ${method} ${ns}${path} ${res.status}: ${text.slice(0, 400)}`);
		return text ? (JSON.parse(text) as Row) : {};
	}
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function topOf(query: ArrayLike<number>, vectors: ArrayLike<number>[], skip = -1): number[] {
	return vectors
		.map((v, i) => ({ i, s: i === skip ? -2 : cosine(query, v) }))
		.sort((a, b) => b.s - a.s || a.i - b.i)
		.slice(0, TOP)
		.map((x) => x.i);
}

const shared = (a: readonly unknown[], b: readonly unknown[]) => a.filter((x) => b.includes(x)).length;
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

async function main() {
	if (!KEY) throw new Error("TURBOPUFFER_API_KEY is not set in .env.local");
	if (process.argv.includes("--delete")) {
		await tpuf(EMBED_NS, "", undefined, "DELETE");
		console.log(`deleted ${EMBED_NS}`);
		return;
	}

	// The cards: spoken ones with enough words to mean something.
	const got = await tpuf(TEXT_NS, "/query", {
		rank_by: ["id", "asc"],
		filters: ["And", [["rec", "Eq", "card"], ["kind", "Eq", "speech"]]],
		limit: 10000,
		include_attributes: ["text", "file", "t0_ms", "t1_ms", "posts"],
	});
	const spoken = ((got.rows ?? []) as Row[]).filter((r) => String(r.text ?? "").trim().split(/\s+/).length >= 6);
	let cards = spoken.map((r) => ({ id: String(r.id), text: String(r.text ?? "").replace(/\s+/g, " ").trim() }));
	if (FULL) {
		// The ready-to-read text of the plan: what is said, then what is seen, in frame and on screen in the card's time range, as words.
		const others = await tpuf(TEXT_NS, "/query", {
			rank_by: ["id", "asc"],
			filters: ["Or", [["rec", "Eq", "frame"], ["And", [["rec", "Eq", "card"], ["kind", "In", ["scene", "appearance", "text"]]]]]],
			limit: 10000,
			include_attributes: ["text", "file", "rec", "kind", "t0_ms", "t1_ms"],
		});
		const byFile = new Map<string, Row[]>();
		for (const r of (others.rows ?? []) as Row[]) byFile.set(String(r.file), [...(byFile.get(String(r.file)) ?? []), r]);
		const clean = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();
		const few = (xs: string[], n: number, max: number) => [...new Set(xs.filter(Boolean))].slice(0, n).join("; ").slice(0, max);
		cards = spoken.map((r) => {
			const t0 = Number(r.t0_ms);
			const t1 = Number(r.t1_ms);
			const inRange = (byFile.get(String(r.file)) ?? []).filter((o) => Number(o.t0_ms) < t1 && Number(o.t1_ms ?? o.t0_ms) >= t0);
			const seen = few(inRange.filter((o) => o.rec === "frame" || o.kind === "scene").map((o) => clean(o.text)), 2, 420);
			const inFrame = few(inRange.filter((o) => o.kind === "appearance").map((o) => clean(o.text)), 8, 200);
			const onScreen = few(inRange.filter((o) => o.kind === "text").map((o) => clean(o.text)), 6, 200);
			const about = few(((r.posts as string[]) ?? []).filter((p) => /^(topic|person|product|logo):/.test(p) && !p.includes(":voice:")).map((p) => p.split(":").slice(1).join(":")), 6, 160);
			const parts = [
				`Said: ${clean(r.text).slice(0, 900)}`,
				seen && `Seen: ${seen}`,
				inFrame && `In frame: ${inFrame}`,
				onScreen && `On screen: ${onScreen}`,
				about && `About: ${about}`,
			].filter(Boolean);
			return { id: String(r.id), text: parts.join("\n") };
		});
		const withSeen = cards.filter((c) => c.text.includes("\nSeen: ")).length;
		console.log(`fuller text: ${withSeen} of ${cards.length} cards have a scene description; example:\n${cards[Math.floor(cards.length / 2)].text.slice(0, 600)}\n`);
	}
	console.log(`${cards.length} spoken cards`);
	const queries = JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/linking-baseline/queries.json"), "utf8")) as string[];

	// turbopuffer's own models: one text attribute per model, each filling its own vector.
	const have = await tpuf(EMBED_NS, "/query", { aggregate_by: { n: ["Count"] } }).catch(() => ({}) as Row);
	const loaded = Number(((have.aggregations ?? {}) as Row).n ?? 0);
	if (loaded < cards.length) {
		const schema: Row = {};
		for (const m of NATIVE) {
			schema[m.text] = { type: "string", embed: { model: m.model, attribute: m.vec, dims: 1024 } };
		}
		const t = Date.now();
		for (let i = 0; i < cards.length; i += 128) {
			const rows = cards.slice(i, i + 128).map((c) => ({ id: c.id, ...Object.fromEntries(NATIVE.map((m) => [m.text, c.text.slice(0, 2000)])) }));
			await tpuf(EMBED_NS, "", { upsert_rows: rows, distance_metric: "cosine_distance", schema });
		}
		console.log(`embedded ${cards.length} cards with ${NATIVE.length} turbopuffer models in ${Math.round((Date.now() - t) / 1000)} s`);
	} else {
		console.log(`${EMBED_NS} already holds ${loaded} cards`);
	}

	const index = new Map(cards.map((c, i) => [c.id, i]));
	const vectors: Record<string, ArrayLike<number>[]> = {};
	for (const m of NATIVE) {
		const out: ArrayLike<number>[] = new Array(cards.length);
		let after = "";
		for (;;) {
			const page = await tpuf(EMBED_NS, "/query", {
				rank_by: ["id", "asc"],
				...(after ? { filters: ["id", "Gt", after] } : {}),
				limit: 500,
				include_attributes: [m.vec],
			});
			const rows = (page.rows ?? []) as Row[];
			for (const r of rows) {
				const at = index.get(String(r.id));
				if (at !== undefined && Array.isArray(r[m.vec])) out[at] = r[m.vec] as number[];
			}
			if (rows.length < 500) break;
			after = String(rows[rows.length - 1].id);
		}
		vectors[m.name] = out;
		console.log(`${m.name}: ${out.filter(Boolean).length} vectors of ${out.find(Boolean)?.length} numbers`);
	}

	// The small models, run here as a browser would run them.
	const { pipeline, env } = await import("@huggingface/transformers");
	env.cacheDir = process.env.EMBED_CACHE ?? join(process.cwd(), ".cache-embed");
	const embedders: Record<string, (texts: string[]) => Promise<number[][]>> = {};
	const repeatability: Record<string, number> = {};
	for (const m of LOCAL) {
		const extract = await pipeline("feature-extraction", m.model, { dtype: "q8" });
		const run = async (texts: string[]) => {
			const out: number[][] = [];
			for (let i = 0; i < texts.length; i += 32) {
				const t = await extract(texts.slice(i, i + 32), { pooling: m.model.includes("bge") ? "cls" : "mean", normalize: true });
				out.push(...(t.tolist() as number[][]));
			}
			return out;
		};
		const t = Date.now();
		vectors[m.name] = await run(cards.map((c) => c.text.slice(0, 2000)));
		console.log(`${m.name}: ${cards.length} vectors of ${vectors[m.name][0].length} numbers in ${Math.round((Date.now() - t) / 1000)} s`);
		embedders[m.name] = (texts) => run(texts.map((x) => m.queryPrefix + x));
		// The same model twice, one text alone and in a batch: what "differs from itself" amounts to.
		const again = await run([cards[0].text.slice(0, 2000)]);
		repeatability[m.name] = cosine(again[0], vectors[m.name][0]);
	}

	// Each query through each model.
	const names = [...LOCAL.map((m) => m.name), ...NATIVE.map((m) => m.name)];
	const tops: Record<string, Record<string, number[]>> = {};
	for (const q of queries) {
		tops[q] = {};
		for (const m of LOCAL) {
			const [qv] = await embedders[m.name]([q]);
			tops[q][m.name] = topOf(qv, vectors[m.name]);
		}
		for (const m of NATIVE) {
			const res = await tpuf(EMBED_NS, "/query", { rank_by: [m.vec, "ANN", ["Embed", q, { model: m.model }]], limit: TOP });
			tops[q][m.name] = ((res.rows ?? []) as Row[]).map((r) => index.get(String(r.id)) ?? -1);
		}
		const words = await tpuf(TEXT_NS, "/query", { rank_by: ["text", "BM25", q], filters: ["And", [["rec", "Eq", "card"], ["kind", "Eq", "speech"]]], limit: TOP });
		tops[q].words = ((words.rows ?? []) as Row[]).map((r) => index.get(String(r.id)) ?? -1).filter((i) => i >= 0);
	}

	console.log(`\nShared results in the top ${TOP}, averaged over ${queries.length} queries (and how often the first result is the same):`);
	const all = [...names, "words"];
	for (let a = 0; a < all.length; a++) {
		for (let b = a + 1; b < all.length; b++) {
			const overlap = mean(queries.map((q) => shared(tops[q][all[a]], tops[q][all[b]])));
			const first = mean(queries.map((q) => (tops[q][all[a]][0] === tops[q][all[b]][0] ? 1 : 0)));
			console.log(`  ${all[a].padEnd(27)} vs ${all[b].padEnd(27)} ${overlap.toFixed(1)} of ${TOP}   first same ${Math.round(first * 100)}%`);
		}
	}

	console.log("\nPer query, shared in the top 10 (bge-small vs qwen3 | bge-small vs nemotron | qwen3 vs nemotron):");
	for (const q of queries) {
		const t = tops[q];
		console.log(`  ${q.padEnd(26)} ${shared(t[names[0]], t[names[2]])} | ${shared(t[names[0]], t[names[3]])} | ${shared(t[names[2]], t[names[3]])}`);
	}

	// Card to card: does each model pick the same nearest cards for a given card?
	const step = Math.max(1, Math.floor(cards.length / 150));
	const sample = cards.map((_, i) => i).filter((i) => i % step === 0);
	const near: Record<string, number[][]> = {};
	for (const n of names) near[n] = sample.map((i) => (vectors[n][i] ? topOf(vectors[n][i], vectors[n].map((v) => v ?? vectors[n][i]), i) : []));
	console.log(`\nNearest cards to a card, ${sample.length} cards sampled: shared in the top ${TOP} (and same nearest card):`);
	for (let a = 0; a < names.length; a++) {
		for (let b = a + 1; b < names.length; b++) {
			const overlap = mean(sample.map((_, k) => shared(near[names[a]][k], near[names[b]][k])));
			const first = mean(sample.map((_, k) => (near[names[a]][k][0] === near[names[b]][k][0] ? 1 : 0)));
			console.log(`  ${names[a].padEnd(27)} vs ${names[b].padEnd(27)} ${overlap.toFixed(1)} of ${TOP}   nearest same ${Math.round(first * 100)}%`);
		}
	}

	// How each model spreads its scores: nearest card against any card.
	console.log("\nScore of the nearest card, and of an unrelated card (a model whose two numbers sit close tells cards apart less sharply):");
	for (const n of names) {
		const nearest = mean(sample.map((i, k) => (near[n][k].length ? cosine(vectors[n][i], vectors[n][near[n][k][0]]) : 0)));
		const random = mean(sample.map((i) => cosine(vectors[n][i], vectors[n][(i * 7919 + 13) % cards.length] ?? vectors[n][i])));
		console.log(`  ${n.padEnd(27)} nearest ${nearest.toFixed(3)}   unrelated ${random.toFixed(3)}`);
	}
	console.log("\nThe same text through the same local model, alone and in a batch (1 = identical):");
	for (const [n, v] of Object.entries(repeatability)) console.log(`  ${n.padEnd(27)} ${v.toFixed(6)}`);

	if (process.env.EMBED_OUT) {
		const text = (i: number) => cards[i]?.text.slice(0, 160) ?? "";
		writeFileSync(
			process.env.EMBED_OUT,
			JSON.stringify(Object.fromEntries(queries.map((q) => [q, Object.fromEntries(Object.entries(tops[q]).map(([n, ids]) => [n, ids.slice(0, 5).map(text)]))])), null, "\t"),
		);
		console.log(`\nwrote the top 5 texts per query and model to ${process.env.EMBED_OUT}`);
	}
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	},
);
