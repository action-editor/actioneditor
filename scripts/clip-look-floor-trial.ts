/**
 * Where the look floors belong now that the windows are CLIP:
 * how alike two stretches are
 * when they are the same shot, the same video, a re-cut of the same ad, the
 * same subject in another video, or nothing to do with each other.
 *
 * Three numbers the linking code compares against a floor:
 *   - stretch mean against stretch mean (LOOK_FLOOR in lib/clip/links/score.ts,
 *     lookFloor in lib/linking/relate.ts);
 *   - a stretch mean against its best single window in another file
 *     (LOOK_HIT_FLOOR in lib/clip/links/store.ts).
 *
 * Usage: EMBED_CACHE=<folder holding Xenova/clip-vit-base-patch32> npx tsx scripts/clip-look-floor-trial.ts
 *
 * Reads only: finds eight of the owner's videos by name (production
 * media_search), samples four frames a second of the first minutes with
 * ffmpeg and embeds them on this machine. A window is the unit mean of its
 * four frames, a stretch the unit mean of its windows, as the app makes them.
 * ffmpeg's own scaling stands in for the shared input recipe; the two differ
 * by less than the gaps measured here.
 */

import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";

const MODEL = "Xenova/clip-vit-base-patch32";
const HEAD_SEC = Number(process.env.HEAD_SEC ?? 240);
const SIZE = 224;
const STRETCH_SEC = 12;
/** group: videos of one group share a subject; "ads" are cuts of one ad series and share footage. */
const WANTED: Array<{ name: string; group: string }> = [
	{ name: "Foldhome Factory-1 Tour", group: "foldhome" },
	{ name: "FOLDHOME AT IBS 2024", group: "foldhome" },
	{ name: "Foldhome 2 Has FINALLY Been Revealed", group: "foldhome" },
	{ name: "FOLDHOME Foldable Prefab Homes", group: "foldhome" },
	{ name: "Foldhome Director Marco Bellini Interview", group: "foldhome" },
	{ name: "Jordan Hale - 1AH (V2)", group: "ads" },
	{ name: "Jordan Hale - 1AV (V1)", group: "ads" },
	{ name: "Jordan Hale - 2AH (V1)", group: "ads" },
];

type Row = Record<string, unknown>;
type Video = { name: string; group: string; url: string; windows: Float32Array[]; stretches: Float32Array[] };

function mcp(tool: string, args: Row): Row {
	const out = execFileSync("node", ["scripts/mcptool.mjs", tool, JSON.stringify(args)], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 240_000 });
	return JSON.parse(out.slice(out.indexOf("{"))) as Row;
}

function frames(url: string): Promise<Buffer[]> {
	return new Promise((resolve, reject) => {
		const vf = `fps=4,scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase,crop=${SIZE}:${SIZE}`;
		const ff = spawn("ffmpeg", ["-v", "error", "-t", String(HEAD_SEC), "-i", url, "-an", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		let err = "";
		ff.stdout.on("data", (d: Buffer) => chunks.push(d));
		ff.stderr.on("data", (d: Buffer) => {
			err += d.toString();
		});
		ff.on("error", reject);
		ff.on("close", (code) => {
			const all = Buffer.concat(chunks);
			const per = SIZE * SIZE * 3;
			const out: Buffer[] = [];
			for (let i = 0; i + per <= all.length; i += per) out.push(all.subarray(i, i + per));
			if (out.length === 0) reject(new Error(`ffmpeg gave no frames (${code}): ${err.slice(0, 200)}`));
			else resolve(out);
		});
	});
}

const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

function pixels(rgb: Uint8Array): Float32Array {
	const n = SIZE * SIZE;
	const out = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[c * n + i] = (rgb[i * 3 + c] / 255 - MEAN[c]) / STD[c];
	return out;
}

function unit(v: ArrayLike<number>): Float32Array {
	let n = 0;
	for (let i = 0; i < v.length; i++) n += v[i] * v[i];
	n = Math.sqrt(n) || 1;
	return Float32Array.from(v, (x) => x / n);
}

function meanUnit(vs: readonly Float32Array[]): Float32Array {
	const sum = new Float32Array(vs[0].length);
	for (const v of vs) for (let i = 0; i < v.length; i++) sum[i] += v[i];
	return unit(sum);
}

function dot(a: Float32Array, b: Float32Array): number {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
}

function spread(label: string, xs: number[]): void {
	if (xs.length === 0) {
		console.log(`${label.padEnd(58)} none`);
		return;
	}
	const s = [...xs].sort((a, b) => a - b);
	const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(3);
	console.log(`${label.padEnd(58)} n=${String(s.length).padStart(7)}  p5 ${q(0.05)}  p25 ${q(0.25)}  median ${q(0.5)}  p75 ${q(0.75)}  p95 ${q(0.95)}  p99 ${q(0.99)}  max ${s[s.length - 1].toFixed(3)}`);
}

async function main() {
	const { CLIPVisionModelWithProjection, Tensor, env } = await import("@huggingface/transformers");
	env.cacheDir = process.env.EMBED_CACHE ?? join(process.cwd(), ".cache-embed");
	const vision = await CLIPVisionModelWithProjection.from_pretrained(MODEL, { dtype: "q8" });

	const videos: Video[] = [];
	for (const want of WANTED) {
		const found = ((mcp("media_search", { q: want.name, sources: ["name"], limit: 8 }).results ?? []) as Row[]).find(
			(r) => String(r.name ?? "").toLowerCase().includes(want.name.toLowerCase()) && /\.(mp4|mov)$/i.test(String(r.name ?? "")) && r.url,
		);
		if (!found) {
			console.log(`not found: ${want.name}`);
			continue;
		}
		const raw = await frames(String(found.url));
		const vecs: Float32Array[] = [];
		for (let i = 0; i < raw.length; i += 16) {
			const batch = raw.slice(i, i + 16);
			const data = new Float32Array(batch.length * 3 * SIZE * SIZE);
			batch.forEach((p, k) => data.set(pixels(p), k * 3 * SIZE * SIZE));
			const res = await vision({ pixel_values: new Tensor("float32", data, [batch.length, 3, SIZE, SIZE]) });
			const flat = res.image_embeds.data as Float32Array;
			const dim = flat.length / batch.length;
			for (let k = 0; k < batch.length; k++) vecs.push(unit(flat.subarray(k * dim, (k + 1) * dim)));
		}
		const windows: Float32Array[] = [];
		for (let i = 0; i + 4 <= vecs.length; i += 4) windows.push(meanUnit(vecs.slice(i, i + 4)));
		const stretches: Float32Array[] = [];
		for (let i = 0; i + STRETCH_SEC <= windows.length; i += STRETCH_SEC) stretches.push(meanUnit(windows.slice(i, i + STRETCH_SEC)));
		videos.push({ name: want.name, group: want.group, url: "", windows, stretches });
		console.log(`${want.name}: ${windows.length} windows, ${stretches.length} stretches of ${STRETCH_SEC} s`);
	}

	const relation = (a: Video, b: Video) => (a.group !== b.group ? "unrelated videos" : a.group === "ads" ? "cuts of one ad series" : "same subject, other video");

	console.log("\nWindow against window");
	const adjacent: number[] = [];
	const sameFar: number[] = [];
	for (const v of videos) {
		for (let i = 0; i + 1 < v.windows.length; i++) adjacent.push(dot(v.windows[i], v.windows[i + 1]));
		for (let i = 0; i < v.windows.length; i += 3) for (let j = i + 30; j < v.windows.length; j += 7) sameFar.push(dot(v.windows[i], v.windows[j]));
	}
	spread("next window of the same video", adjacent);
	spread("same video, 30 s or more apart", sameFar);
	const cross: Record<string, number[]> = {};
	for (let a = 0; a < videos.length; a++) {
		for (let b = a + 1; b < videos.length; b++) {
			const into = (cross[relation(videos[a], videos[b])] ??= []);
			for (let i = 0; i < videos[a].windows.length; i += 3) for (let j = 0; j < videos[b].windows.length; j += 5) into.push(dot(videos[a].windows[i], videos[b].windows[j]));
		}
	}
	for (const [k, xs] of Object.entries(cross)) spread(k, xs);

	console.log(`\nStretch mean against stretch mean (${STRETCH_SEC} s each): LOOK_FLOOR / lookFloor`);
	const sameNext: number[] = [];
	const sameOther: number[] = [];
	for (const v of videos) {
		for (let i = 0; i < v.stretches.length; i++) {
			for (let j = i + 1; j < v.stretches.length; j++) (j === i + 1 ? sameNext : sameOther).push(dot(v.stretches[i], v.stretches[j]));
		}
	}
	spread("next stretch of the same video", sameNext);
	spread("same video, further apart", sameOther);
	const crossStretch: Record<string, number[]> = {};
	const crossBest: Record<string, number[]> = {};
	const hitBest: Record<string, number[]> = {};
	for (let a = 0; a < videos.length; a++) {
		for (let b = 0; b < videos.length; b++) {
			if (a === b) continue;
			const rel = relation(videos[a], videos[b]);
			for (const s of videos[a].stretches) {
				let best = -1;
				for (const o of videos[b].stretches) {
					const d = dot(s, o);
					if (a < b) (crossStretch[rel] ??= []).push(d);
					if (d > best) best = d;
				}
				(crossBest[rel] ??= []).push(best);
				let hit = -1;
				for (const w of videos[b].windows) hit = Math.max(hit, dot(s, w));
				(hitBest[rel] ??= []).push(hit);
			}
		}
	}
	for (const [k, xs] of Object.entries(crossStretch)) spread(`${k}: every pair`, xs);
	for (const [k, xs] of Object.entries(crossBest)) spread(`${k}: a stretch's best stretch there`, xs);

	console.log("\nStretch mean against its best single window in another video: LOOK_HIT_FLOOR");
	for (const [k, xs] of Object.entries(hitBest)) spread(k, xs);

	for (const floor of [0.8, 0.85, 0.88, 0.9, 0.92, 0.93, 0.95]) {
		const share = (xs: number[] | undefined) => (xs?.length ? `${Math.round((100 * xs.filter((x) => x >= floor).length) / xs.length)}%` : "-");
		console.log(
			`floor ${floor}: pairs over it  unrelated ${share(crossStretch["unrelated videos"])}  same subject ${share(crossStretch["same subject, other video"])}  ad cuts ${share(crossStretch["cuts of one ad series"])}  same video further apart ${share(sameOther)}  |  best-window hits over it  unrelated ${share(hitBest["unrelated videos"])}  same subject ${share(hitBest["same subject, other video"])}  ad cuts ${share(hitBest["cuts of one ad series"])}`,
		);
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
