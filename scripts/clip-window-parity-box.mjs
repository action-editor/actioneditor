/**
 * The box half of scripts/clip-window-parity.ts: the box's own module
 * (workers/ai-image-video/src/segment-embed.mjs), unchanged, indexes each clip in this
 * folder and embeds the same sentences. Writes box-windows.json.
 *
 * Usage, in a folder holding the clips and queries.json, on a box:
 *   SRC=/path/to/workers/ai-image-video/src \
 *   CLIP_VISION_ONNX=... CLIP_TEXT_ONNX=... CLIP_TOKENIZER_JSON=... \
 *   node clip-window-parity-box.mjs
 *
 * The clips are served to the module from this folder on 127.0.0.1, so it
 * downloads them as it would any file.
 */

import { createReadStream, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const here = process.cwd();
const src = process.env.SRC ?? join(here, "src");
const embed = await import(pathToFileURL(join(src, "segment-embed.mjs")).href);

const server = createServer((req, res) => {
	const name = decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/^\/+/, "");
	if (!/^[\w.-]+\.mp4$/.test(name)) {
		res.writeHead(404).end();
		return;
	}
	const file = join(here, name);
	const size = statSync(file).size;
	const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
	if (range) {
		const start = Number(range[1]);
		const end = range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
		res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "content-length": end - start + 1 });
		createReadStream(file, { start, end }).pipe(res);
		return;
	}
	res.writeHead(200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": size });
	createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const port = server.address().port;

const clips = readdirSync(here).filter((f) => f.endsWith(".mp4")).sort();
const started = Date.now();
const result = await embed.runSegmentIndex({
	files: clips.map((name) => ({ provider: "Trial", fileId: name, name, url: `http://127.0.0.1:${port}/${name}` })),
});
const indexMs = Date.now() - started;
const out = { model: result.model, backend: embed.segmentBackend(), files: [], queries: [] };
let windows = 0;
for (const file of result.files ?? []) {
	if (file.error) console.log(`${file.fileId}: ${file.error}`);
	out.files.push({ name: file.fileId, durationSec: file.durationSec ?? 0, windows: file.windows ?? [] });
	windows += file.windows?.length ?? 0;
	console.log(`${file.fileId}: ${(file.durationSec ?? 0).toFixed(2)} s, ${file.windows?.length ?? 0} windows`);
}
const textStarted = Date.now();
const queries = JSON.parse(readFileSync(join(here, "queries.json"), "utf8"));
for (const query of queries) {
	const answer = await embed.runSegmentQueryNow({ query });
	if (!answer.ok) throw new Error(`${query}: ${answer.error}`);
	out.queries.push({ query, embedding: Array.from(answer.embedding) });
}
console.log(`model ${result.model}; ${windows} windows in ${(indexMs / 1000).toFixed(1)} s (${Math.round(indexMs / Math.max(1, windows))} ms a window); ${queries.length} sentences in ${Date.now() - textStarted} ms`);
console.log(`backend ${JSON.stringify(out.backend)}`);
writeFileSync(join(here, "box-windows.json"), JSON.stringify(out));
server.close();
process.exit(0);
