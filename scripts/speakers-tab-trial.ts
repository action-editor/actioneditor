/**
 * The tab's voice separator against a recording: a real Chrome, the worker
 * the app loads (public/lib/sherpa-speakers/speakers-worker.js) and the two
 * model files a box holds.
 *
 * Usage: TRIAL_DIR=<folder with talk.f32 (16 kHz mono float32), pyannote-segmentation-3-0.onnx, nemo_en_titanet_small.onnx>
 *        [SECONDS=120] [CLUSTERS=2] npx tsx scripts/speakers-tab-trial.ts
 * Writes tab-segments.json there. Nothing leaves the machine.
 */

import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const DIR = process.env.TRIAL_DIR ?? ".";
const SECONDS = Number(process.env.SECONDS ?? 0);
const CLUSTERS = Number(process.env.CLUSTERS ?? 2);
const TYPES: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".f32": "application/octet-stream" };

const PAGE = `<!doctype html><meta charset="utf-8"><title>speakers</title><script type="module">
const bytes = async (u) => (await fetch(u)).arrayBuffer();
const worker = new Worker('/lib/sherpa-speakers/speakers-worker.js');
const ask = (m, transfer) => new Promise((ok, bad) => { worker.onmessage = (e) => e.data.type === 'error' ? bad(new Error(e.data.message)) : ok(e.data); worker.postMessage(m, transfer ?? []); });
window.run = async (seconds, clusters) => {
	const t0 = performance.now();
	const [segmentation, embedding, sound] = await Promise.all([bytes('/trial/pyannote-segmentation-3-0.onnx'), bytes('/trial/nemo_en_titanet_small.onnx'), bytes('/trial/talk.f32')]);
	await ask({ type: 'load', id: 'l', segmentation, embedding }, [segmentation, embedding]);
	const loadMs = Math.round(performance.now() - t0);
	let samples = new Float32Array(sound);
	if (seconds) samples = samples.slice(0, seconds * 16000);
	const out = await ask({ type: 'separate', id: 's', samples, numClusters: clusters, threshold: 0.9, minDurationOn: 0.3, minDurationOff: 0.5 }, [samples.buffer]);
	return { audioSec: (seconds || sound.byteLength / 4 / 16000), loadMs, processMs: out.ms, segments: out.segments };
};
window.ready = true;
</script>`;

async function main() {
	const server = createServer((req, res) => {
		const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(PAGE);
			return;
		}
		const file = path.startsWith("/trial/") ? join(DIR, normalize(path.slice(7))) : join(process.cwd(), "public", normalize(path));
		if (!existsSync(file) || !statSync(file).isFile()) {
			res.writeHead(404);
			res.end();
			return;
		}
		res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
		createReadStream(file).pipe(res);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const port = (server.address() as { port: number }).port;
	const { chromium } = await import("@playwright/test");
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	try {
		const page = await browser.newPage();
		page.on("console", (m) => console.log("[page]", m.text()));
		page.on("pageerror", (e) => console.log("[page error]", e.message));
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.waitForFunction("window.ready === true");
		const out = (await page.evaluate(`window.run(${SECONDS}, ${CLUSTERS})`)) as { audioSec: number; loadMs: number; processMs: number; segments: Array<{ start: number; end: number; speaker: number }> };
		console.log(JSON.stringify({ audioSec: out.audioSec, loadMs: out.loadMs, processMs: out.processMs, segments: out.segments.length }));
		console.log(out.segments.slice(0, 6).map((s) => `${s.start.toFixed(2)}-${s.end.toFixed(2)} v${s.speaker}`).join("  "));
		writeFileSync(join(DIR, `tab-segments-${SECONDS}-${CLUSTERS}.json`), JSON.stringify(out.segments));
	} finally {
		await browser.close();
		server.close();
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
