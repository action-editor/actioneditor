/**
 * The box half of scripts/clip-parity-trial.ts: the same 8-bit CLIP ViT-B/32
 * file on onnxruntime-node (CPU). ffmpeg only decodes; the picture is made
 * into the model's input by the shared recipe (workers/ai-image-video/src/clip-input.mjs,
 * copied beside this file). Writes one file of 512-number unit vectors per test:
 *   box-b.bin  the tab's full-size frame (f<i>.png)
 *   box-c.bin  this box's own frame from the video at the same time
 *   box-d.bin  as c, asked for one frame earlier
 *
 * Usage (in the folder copied from the Mac):
 *   CLIP_VISION_ONNX=/path/vision_model_quantized.onnx ORT_DIR=/app/node_modules/onnxruntime-node node clip-parity-box.mjs
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { clipInput } from "./clip-input.mjs";

const require = createRequire(import.meta.url);
const ort = require(process.env.ORT_DIR ?? "onnxruntime-node");
const SIDE = 224;
const DIM = 512;

const meta = JSON.parse(readFileSync("meta.json", "utf8"));
const session = await ort.InferenceSession.create(process.env.CLIP_VISION_ONNX, { executionProviders: ["cpu"] });
const outName = session.outputNames.includes("image_embeds") ? "image_embeds" : session.outputNames[0];

async function embed(data) {
	const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", data, [1, 3, SIDE, SIDE]) });
	const e = Float32Array.from(Array.from(out[outName].data).slice(0, DIM));
	let n = 0;
	for (const x of e) n += x * x;
	n = Math.sqrt(n) || 1;
	return e.map((x) => x / n);
}

/** One decoded picture at its own size (a binary PPM from ffmpeg), as the model's input. */
function prepared(args) {
	const ppm = execFileSync("ffmpeg", ["-v", "error", ...args, "-frames:v", "1", "-f", "image2pipe", "-c:v", "ppm", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 * 1024 * 1024 });
	const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 32).toString("latin1"));
	if (!header) throw new Error("no picture");
	const width = Number(header[1]);
	const height = Number(header[2]);
	return clipInput(ppm.subarray(header[0].length), width, height, 3);
}

const out = { b: [], c: [], d: [] };
const started = Date.now();
for (const [i, m] of meta.entries()) {
	out.b.push(await embed(prepared(["-i", `f${i}.png`])));
	out.c.push(await embed(prepared(["-ss", String(m.t), "-i", `v${m.v}.mp4`])));
	out.d.push(await embed(prepared(["-ss", String(m.t - 0.0334), "-i", `v${m.v}.mp4`])));
}
for (const [k, vecs] of Object.entries(out)) {
	const buf = Buffer.alloc(vecs.length * DIM * 4);
	vecs.forEach((v, i) => Buffer.from(v.buffer, v.byteOffset, DIM * 4).copy(buf, i * DIM * 4));
	writeFileSync(`${process.env.OUT ?? "box"}-${k}.bin`, buf);
}
console.log(`done ${meta.length} stills, ${Math.round((Date.now() - started) / meta.length)} ms each for all three`);
