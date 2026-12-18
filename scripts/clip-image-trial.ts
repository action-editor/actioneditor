/**
 * Image-to-video search with CLIP, as a browser would run it:
 * index sampled frames of a few
 * videos, then look for stills in them.
 *
 * Usage: npx tsx scripts/clip-image-trial.ts
 *
 * What it does:
 *   1. finds a handful of the owner's videos by name (production media_search);
 *   2. reads the first 10 minutes of each with ffmpeg, one frame every 2 s,
 *      and makes a CLIP vector for each (Xenova/clip-vit-base-patch32, the
 *      quantised model the app already ships to the tab);
 *   3. takes other frames of the same videos (between the indexed ones) as
 *      "uploaded images", plain, zoomed in and darkened, and checks where
 *      each lands;
 *   4. runs typed descriptions through CLIP's text side over the same frames;
 *   5. loads the vectors into a trial turbopuffer namespace and checks its
 *      answers against the exact ones.
 *
 * Only vectors, a hash of the file and a time go to turbopuffer. The model is
 * cached in EMBED_CACHE (default ./.cache-embed).
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { config } from "dotenv";

config({ path: ".env.local" });

const MODEL = "Xenova/clip-vit-base-patch32";
const NS = "trial-sources-clip-v1";
const REGION = (process.env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim();
const KEY = (process.env.TURBOPUFFER_API_KEY ?? "").trim();
const HEAD_SEC = 600;
const STEP_SEC = 2;
const QUERY_EVERY_SEC = 20;
const SIZE = 224;
/** ONLY=0,1,5 keeps those of the list below (and leaves turbopuffer alone), to compare with another model on the same videos. */
const ONLY = (process.env.ONLY ?? "").split(",").filter(Boolean).map(Number);
const ALL_WANTED = [
	"Foldhome Factory-1 Tour",
	"FOLDHOME AT IBS 2024",
	"Foldhome 2 Has FINALLY Been Revealed",
	"FOLDHOME Foldable Prefab Homes",
	"Foldhome Director Marco Bellini Interview",
	"Jordan Hale - 1AH (V2)",
	"Jordan Hale - 1AV (V1)",
	"Jordan Hale - 2AH (V1)",
];
const WANTED = ONLY.length ? ALL_WANTED.filter((_, i) => ONLY.includes(i)) : ALL_WANTED;
const TEXT_QUERIES = [
	"man in a tie at a desk",
	"microphone",
	"a house being unfolded from a truck",
	"a factory floor with workers",
	"a kitchen",
	"a crane lifting a house",
	"a man talking to the camera",
	"a logo on a white background",
	"a city skyline through a window",
	"a bathroom",
];

type Row = Record<string, unknown>;
type Video = { provider: string; fileId: string; name: string; url: string };
type Frame = { video: number; t: number; vec: Float32Array };

function mcp(tool: string, args: Row): Row {
	const out = execFileSync("node", ["scripts/mcptool.mjs", tool, JSON.stringify(args)], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 240_000 });
	return JSON.parse(out.slice(out.indexOf("{"))) as Row;
}

/** Raw RGB frames of `size`×`size` from a video URL: scaled to fill, centre cropped. */
function frames(url: string, opts: { startSec: number; everySec: number; size: number }): Promise<Buffer[]> {
	return new Promise((resolve, reject) => {
		const vf = `fps=1/${opts.everySec},scale=${opts.size}:${opts.size}:force_original_aspect_ratio=increase,crop=${opts.size}:${opts.size}`;
		const ff = spawn("ffmpeg", ["-v", "error", "-ss", String(opts.startSec), "-t", String(HEAD_SEC), "-i", url, "-an", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		let err = "";
		ff.stdout.on("data", (d: Buffer) => chunks.push(d));
		ff.stderr.on("data", (d: Buffer) => {
			err += d.toString();
		});
		ff.on("error", reject);
		ff.on("close", (code) => {
			const all = Buffer.concat(chunks);
			const per = opts.size * opts.size * 3;
			const out: Buffer[] = [];
			for (let i = 0; i + per <= all.length; i += per) out.push(all.subarray(i, i + per));
			if (out.length === 0) reject(new Error(`ffmpeg gave no frames (${code}): ${err.slice(0, 200)}`));
			else resolve(out);
		});
	});
}

const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

/** RGB bytes (224×224) as the model's input, with an optional brightness factor. */
function pixels(rgb: Uint8Array, bright = 1): Float32Array {
	const n = SIZE * SIZE;
	const out = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		for (let c = 0; c < 3; c++) out[c * n + i] = (Math.min(255, rgb[i * 3 + c] * bright) / 255 - MEAN[c]) / STD[c];
	}
	return out;
}

/** A 448×448 frame as 224×224: the whole frame averaged down, or its middle quarter. */
function shrink(big: Uint8Array, mode: "whole" | "middle"): Uint8Array {
	const out = new Uint8Array(SIZE * SIZE * 3);
	for (let y = 0; y < SIZE; y++) {
		for (let x = 0; x < SIZE; x++) {
			for (let c = 0; c < 3; c++) {
				if (mode === "middle") {
					out[(y * SIZE + x) * 3 + c] = big[((y + SIZE / 2) * SIZE * 2 + x + SIZE / 2) * 3 + c];
				} else {
					const at = (yy: number, xx: number) => big[(yy * SIZE * 2 + xx) * 3 + c];
					out[(y * SIZE + x) * 3 + c] = (at(2 * y, 2 * x) + at(2 * y, 2 * x + 1) + at(2 * y + 1, 2 * x) + at(2 * y + 1, 2 * x + 1)) / 4;
				}
			}
		}
	}
	return out;
}

function dot(a: Float32Array, b: Float32Array): number {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
}

function unit(v: ArrayLike<number>): Float32Array {
	let n = 0;
	for (let i = 0; i < v.length; i++) n += v[i] * v[i];
	n = Math.sqrt(n) || 1;
	return Float32Array.from(v as ArrayLike<number>, (x) => x / n);
}

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
const pct = (n: number, of: number) => `${of ? Math.round((100 * n) / of) : 0}%`;
const fileHash = (v: Video) => createHash("sha256").update(`${v.provider}\u0000${v.fileId}`).digest("hex").slice(0, 16);

async function tpuf(path: string, body: unknown, method = "POST"): Promise<{ ms: number; json: Row }> {
	const t = Date.now();
	const res = await fetch(`https://${REGION}.turbopuffer.com/v2/namespaces/${NS}${path}`, {
		method,
		headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`turbopuffer ${res.status}: ${text.slice(0, 300)}`);
	return { ms: Date.now() - t, json: text ? (JSON.parse(text) as Row) : {} };
}

async function main() {
	// 1. The videos.
	const videos: Video[] = [];
	for (const want of WANTED) {
		const found = ((mcp("media_search", { q: want, sources: ["name"], limit: 8 }).results ?? []) as Row[]).find(
			(r) => String(r.name ?? "").toLowerCase().includes(want.toLowerCase()) && /\.(mp4|mov)$/i.test(String(r.name ?? "")) && r.url,
		);
		if (found) videos.push({ provider: String(found.provider), fileId: String(found.fileId), name: String(found.name), url: String(found.url) });
		else console.log(`not found: ${want}`);
	}
	console.log(`${videos.length} videos`);

	// 2. The model, and a vector per sampled frame.
	const { AutoTokenizer, CLIPTextModelWithProjection, CLIPVisionModelWithProjection, Tensor, env } = await import("@huggingface/transformers");
	env.cacheDir = process.env.EMBED_CACHE ?? join(process.cwd(), ".cache-embed");
	const vision = await CLIPVisionModelWithProjection.from_pretrained(MODEL, { dtype: "q8" });
	const embedImages = async (inputs: Float32Array[]): Promise<Float32Array[]> => {
		const out: Float32Array[] = [];
		for (let i = 0; i < inputs.length; i += 16) {
			const batch = inputs.slice(i, i + 16);
			const data = new Float32Array(batch.length * 3 * SIZE * SIZE);
			batch.forEach((p, k) => data.set(p, k * 3 * SIZE * SIZE));
			const res = await vision({ pixel_values: new Tensor("float32", data, [batch.length, 3, SIZE, SIZE]) });
			const flat = res.image_embeds.data as Float32Array;
			const dim = flat.length / batch.length;
			for (let k = 0; k < batch.length; k++) out.push(unit(flat.subarray(k * dim, (k + 1) * dim)));
		}
		return out;
	};

	const index: Frame[] = [];
	const asked: Array<{ video: number; t: number; kind: string; vec: Float32Array }> = [];
	let embedMs = 0;
	let embedded = 0;
	for (let v = 0; v < videos.length; v++) {
		const t = Date.now();
		let sampled: Buffer[];
		let between: Buffer[];
		try {
			sampled = await frames(videos[v].url, { startSec: 0, everySec: STEP_SEC, size: SIZE });
			// Query stills: one every 20 s, a second after an indexed frame, at twice the size so they can be zoomed.
			between = await frames(videos[v].url, { startSec: 1, everySec: QUERY_EVERY_SEC, size: SIZE * 2 });
		} catch (e) {
			console.log(`  ${videos[v].name.slice(0, 44)}: ${e instanceof Error ? e.message : e}`);
			continue;
		}
		const readMs = Date.now() - t;
		const t2 = Date.now();
		const vecs = await embedImages(sampled.map((f) => pixels(f)));
		embedMs += Date.now() - t2;
		embedded += vecs.length;
		vecs.forEach((vec, i) => index.push({ video: v, t: i * STEP_SEC, vec }));
		const variants: Array<{ kind: string; make: (b: Buffer) => Float32Array }> = [
			{ kind: "as it is", make: (b) => pixels(shrink(b, "whole")) },
			{ kind: "zoomed to the middle", make: (b) => pixels(shrink(b, "middle")) },
			{ kind: "darkened", make: (b) => pixels(shrink(b, "whole"), 0.55) },
		];
		for (const variant of variants) {
			const qv = await embedImages(between.map(variant.make));
			qv.forEach((vec, i) => asked.push({ video: v, t: 1 + i * QUERY_EVERY_SEC, kind: variant.kind, vec }));
		}
		console.log(`  ${videos[v].name.slice(0, 44).padEnd(44)} ${sampled.length} frames indexed, ${between.length} stills to look for (read ${Math.round(readMs / 1000)} s)`);
	}
	console.log(`indexed ${index.length} frames; ${Math.round(embedMs / Math.max(1, embedded))} ms a frame on this Mac's CPU\n`);

	const best = (vec: Float32Array, keep: (f: Frame) => boolean, n = 5) =>
		index
			.filter(keep)
			.map((f) => ({ f, s: dot(vec, f.vec) }))
			.sort((a, b) => b.s - a.s)
			.slice(0, n);

	// 3. Each still looked for among all frames.
	console.log("A still looked for among every indexed frame:");
	for (const kind of ["as it is", "zoomed to the middle", "darkened"]) {
		const set = asked.filter((a) => a.kind === kind);
		let sameVideo = 0;
		const offsets: number[] = [];
		const scores: number[] = [];
		for (const a of set) {
			const top = best(a.vec, () => true, 1)[0];
			scores.push(top.s);
			if (top.f.video === a.video) {
				sameVideo++;
				offsets.push(top.f.t - a.t);
			}
		}
		// ffmpeg's sampler takes each frame from inside its interval, so labels carry a fixed offset; measure it.
		const sorted = [...offsets].sort((x, y) => x - y);
		const mid = sorted[Math.floor(sorted.length / 2)] ?? 0;
		const near = (w: number) => offsets.filter((o) => Math.abs(o - mid) <= w).length;
		const avg = scores.reduce((s, x) => s + x, 0) / Math.max(1, scores.length);
		console.log(`  ${kind.padEnd(22)} ${set.length} stills: right video ${pct(sameVideo, set.length)}; label offset (median) ${mid} s; within 2 s of it ${pct(near(2), set.length)}, within 6 s ${pct(near(6), set.length)}; mean top score ${avg.toFixed(3)}`);
	}

	// What the nearest frame of ANOTHER video scores, to see whether a floor can tell "found it" from "nothing like it".
	const plain = asked.filter((a) => a.kind === "as it is");
	const own = plain.map((a) => best(a.vec, (f) => f.video === a.video, 1)[0]?.s ?? 0).sort((a, b) => a - b);
	const other = plain.map((a) => best(a.vec, (f) => f.video !== a.video, 1)[0]?.s ?? 0).sort((a, b) => a - b);
	const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]?.toFixed(3);
	console.log(`\nScore of the best frame in the still's own video: 10th percentile ${q(own, 0.1)}, median ${q(own, 0.5)}`);
	console.log(`Score of the best frame in any other video:        median ${q(other, 0.5)}, 90th percentile ${q(other, 0.9)}`);

	console.log("\nWhere a still's best match in another video is, by video (which videos look like which):");
	for (let v = 0; v < videos.length; v++) {
		const counts = new Map<number, number>();
		for (const a of plain.filter((x) => x.video === v)) {
			const top = best(a.vec, (f) => f.video !== v, 1)[0];
			if (top) counts.set(top.f.video, (counts.get(top.f.video) ?? 0) + 1);
		}
		const line = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([o, n]) => `${videos[o].name.slice(0, 28)} ×${n}`).join(", ");
		if (line) console.log(`  ${videos[v].name.slice(0, 30).padEnd(30)} → ${line}`);
	}

	// The same ad cut wide and tall: does a still of one find the same moment in the other?
	const wide = videos.findIndex((v) => v.name.includes("1AH"));
	const tall = videos.findIndex((v) => v.name.includes("1AV"));
	if (wide >= 0 && tall >= 0) {
		const set = plain.filter((a) => a.video === tall);
		let hit = 0;
		const offs: number[] = [];
		for (const a of set) {
			const top = best(a.vec, (f) => f.video !== tall, 1)[0];
			if (top?.f.video === wide) {
				hit++;
				offs.push(top.f.t - a.t);
			}
		}
		console.log(`\nTall cut of an ad looked for in the other videos: its wide cut came first for ${hit} of ${set.length} stills; time offsets of those: ${offs.join(", ")} s`);
	}

	// 4. Typed descriptions through the text side.
	const tokenizer = await AutoTokenizer.from_pretrained(MODEL);
	const textModel = await CLIPTextModelWithProjection.from_pretrained(MODEL, { dtype: "q8" });
	console.log("\nTyped descriptions against the same frames (top 4, one per 20 s of a video):");
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const supabase = getServiceSupabase();
	for (const text of TEXT_QUERIES) {
		const inputs = tokenizer([`a photo of ${text}`], { padding: true, truncation: true });
		const res = await textModel(inputs);
		const qv = unit(res.text_embeds.data as Float32Array);
		const seen = new Set<string>();
		const tops = best(qv, () => true, 60).filter((x) => {
			const k = `${x.f.video}:${Math.floor(x.f.t / 20)}`;
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		});
		console.log(`  == ${text}`);
		for (const x of tops.slice(0, 4)) {
			const v = videos[x.f.video];
			const { data } = await supabase
				.from("source_moments")
				.select("caption")
				.eq("provider", v.provider)
				.eq("provider_file_id", v.fileId)
				.gte("t_sec", x.f.t - 5)
				.lte("t_sec", x.f.t + 5)
				.order("t_sec")
				.limit(1);
			const caption = String(((data ?? []) as Row[])[0]?.caption ?? "").replace(/\s+/g, " ").slice(0, 120);
			console.log(`     ${x.s.toFixed(3)}  ${v.name.slice(0, 30).padEnd(30)} ${clock(x.f.t).padStart(5)}  ${caption || "(no description stored)"}`);
		}
	}

	// 5. The same search in turbopuffer.
	if (KEY && index.length && !ONLY.length) {
		const rows = index.map((f) => ({ id: `${fileHash(videos[f.video])}:k:${f.t * 1000}`, file: fileHash(videos[f.video]), t0_ms: f.t * 1000, clip: Array.from(f.vec) }));
		let writeMs = 0;
		for (let i = 0; i < rows.length; i += 1000) {
			writeMs += (await tpuf("", { upsert_rows: rows.slice(i, i + 1000), distance_metric: "cosine_distance", schema: { file: { type: "string" }, clip: { type: "[512]f16", ann: true } } })).ms;
		}
		const sample = plain.filter((_, i) => i % 4 === 0);
		let agree = 0;
		const times: number[] = [];
		for (const a of sample) {
			const exact = best(a.vec, () => true, 1)[0];
			const { ms, json } = await tpuf("/query", { rank_by: ["clip", "ANN", Array.from(a.vec)], limit: 1 });
			times.push(ms);
			const id = String(((json.rows ?? []) as Row[])[0]?.id ?? "");
			if (id === `${fileHash(videos[exact.f.video])}:k:${exact.f.t * 1000}`) agree++;
		}
		times.sort((a, b) => a - b);
		console.log(`\nturbopuffer: ${rows.length} frame vectors written in ${writeMs} ms; ${sample.length} image searches, median ${times[Math.floor(times.length / 2)]} ms, same first result as the exact search for ${agree} of ${sample.length}`);
	}
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? (e.stack ?? e.message) : e);
		process.exit(1);
	},
);
