/**
 * The box half of scripts/text-embed-parity.ts: the box's own module
 * (workers/ai-image-video/src/text-embed.mjs), unchanged, embeds the cards and the
 * queries in texts.json and writes box-vectors.json beside it, with the
 * time each text took and the process's memory.
 *
 * Usage, in a folder holding texts.json, on a box:
 *   SRC=/path/to/workers/ai-image-video/src node text-embed-parity-box.mjs
 * TEXT_EMBED_ONNX and TEXT_EMBED_VOCAB name the two files when they are not
 * in /opt/vision-index. Off a box, ORT_NODE names an onnxruntime-node
 * package folder (the box's version, 1.26.0) to load instead of the box's.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const here = process.cwd();
const src = process.env.SRC ?? join(here, "src");
const mb = (n) => Math.round(n / 1048576);
const rss0 = process.memoryUsage().rss;
let peak = rss0;
const sample = () => {
	peak = Math.max(peak, process.memoryUsage().rss);
};

const embed = await import(pathToFileURL(join(src, "text-embed.mjs")).href);
const ort = process.env.ORT_NODE ? createRequire(join(process.env.ORT_NODE, "package.json"))(process.env.ORT_NODE) : undefined;
const { passages, queries } = JSON.parse(readFileSync(join(here, "texts.json"), "utf8"));

const t0 = performance.now();
const loaded = await embed.loadTextEmbed({ ort });
const loadMs = performance.now() - t0;
const rssLoaded = process.memoryUsage().rss;
sample();

/** One text a call, so each one's time is its own. */
async function each(texts, kind) {
	const vectors = [];
	const times = [];
	for (const text of texts) {
		const s = performance.now();
		const out = await embed.embedTexts([text], { kind, ort });
		times.push(performance.now() - s);
		vectors.push(Array.from(out.vectors));
		sample();
	}
	return { vectors, times };
}

await embed.embedTexts(["warm up"], { ort });
const cards = await each(passages, "passage");
const asked = await each(queries, "query");
const plain = await each(queries, "passage");
const times = [...cards.times].sort((a, b) => a - b);
const out = {
	side: "box",
	runtime: `onnxruntime-node ${loaded.ort.env?.versions?.node ?? loaded.ort.env?.versions?.common ?? "?"}, CPU`,
	model: embed.TEXT_EMBED_NAME,
	dim: embed.TEXT_EMBED_DIM,
	passages: cards.vectors,
	queries: asked.vectors,
	plain: plain.vectors,
	timing: {
		loadMs: Math.round(loadMs),
		perTextMs: {
			median: +times[Math.floor(times.length / 2)].toFixed(1),
			mean: +(times.reduce((s, x) => s + x, 0) / times.length).toFixed(1),
			max: +times[times.length - 1].toFixed(1),
		},
	},
	memory: { rssBeforeMB: mb(rss0), rssLoadedMB: mb(rssLoaded), rssPeakMB: mb(peak) },
};
writeFileSync(join(here, "box-vectors.json"), JSON.stringify(out));
console.log(`[box] ${out.runtime}: load ${out.timing.loadMs} ms, ${out.timing.perTextMs.median} ms a card (median), rss ${out.memory.rssBeforeMB} -> ${out.memory.rssLoadedMB} MB loaded, ${out.memory.rssPeakMB} MB peak`);
await embed.releaseTextEmbed();
