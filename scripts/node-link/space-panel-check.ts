// The Space's control page (workers/browser-editor-space/node-direct/panel), checked on this machine
// against the live guest editor: every form end to end through the page's own API, downloads, the
// live view, the owner-only and same-origin rules, and front mode passing requests to the worker.
//
//   pnpm exec tsx scripts/node-link/space-panel-check.ts [--bundle] [--only narrate,captions,...]
//
// Sign-in is Hugging Face's on a Space; here AE_PANEL_DEV_USER stands in (it is ignored on Hugging
// Face). Front mode runs with no sign-in at all, so its page must stay locked.
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pptxTestDeck } from "../../test/fixtures/pptx-deck";

const bundled = process.argv.includes("--bundle");
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt > 0 ? process.argv[onlyAt + 1].split(",") : null;
const want = (name: string) => !only || only.includes(name);
const t0 = Date.now();
const say = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${s}`);
let failures = 0;
const check = (ok: boolean, what: string) => {
	if (!ok) failures++;
	say(`${ok ? "ok  " : "FAIL"} ${what}`);
};

function png(w: number, h: number, rgb: [number, number, number]): Uint8Array {
	const chunk = (type: string, data: Buffer) => {
		const t = Buffer.from(type, "latin1");
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0);
		return Buffer.concat([len, t, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
	return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]));
}

function start(env: Record<string, string>): { child: ChildProcess; base: string; dir: string } {
	const port = 47800 + Math.floor(Math.random() * 90);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "space-panel-"));
	const entry = bundled
		? [path.resolve(import.meta.dirname, "../../workers/browser-editor-space/dist/node-direct.mjs")]
		: [...process.execArgv, path.resolve(import.meta.dirname, "../../workers/browser-editor-space/node-direct/main.ts")];
	const child = spawn(process.execPath, entry, { env: { ...process.env, PORT: String(port), AE_NODE_DIR: dir, ...env }, stdio: ["ignore", "ignore", "pipe"] });
	child.stderr?.on("data", (d: Buffer) => {
		for (const line of d.toString().split("\n")) if (/error|FAIL|paired|front on|blocked|closed/i.test(line)) say(`   ${line.slice(0, 200)}`);
	});
	return { child, base: `http://127.0.0.1:${port}`, dir };
}

async function waitUp(base: string): Promise<void> {
	for (let i = 0; i < 240; i++) {
		try {
			if ((await fetch(`${base}/ui/me`)).ok) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error("the page did not come up");
}

type Run = { id: string; state: string; label: string; error?: string; text?: string; files: { name: string; sha: string; size: number; mime: string }[]; startedAt?: number; finishedAt?: number };

async function main() {
	// ---------------------------------------------------------------- direct mode, signed in
	const d = start({ AE_NODE_MODE: "direct", AE_PANEL_DEV_USER: "checker" });
	const base = d.base;
	const h = { origin: base };
	const post = (p: string, body: unknown) => fetch(`${base}${p}`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body) });
	const state = async () => (await (await fetch(`${base}/ui/state`)).json()) as { mode: string; editor: { paired: boolean; apiBlocked: number }; runs: Run[]; recipes: { id: string }[] };
	const upload = async (name: string, bytes: Uint8Array, type: string) => {
		const r = await fetch(`${base}/ui/upload`, { method: "POST", headers: { ...h, "x-file-name": encodeURIComponent(name), "content-type": type }, body: bytes });
		return (await r.json()) as { sha: string; error?: string };
	};
	const run = async (recipe: string, values: Record<string, unknown>, files: Record<string, string> = {}): Promise<Run> => {
		const r = (await (await post("/ui/run", { recipe, values, files })).json()) as { id?: string; error?: string };
		if (!r.id) throw new Error(`${recipe}: ${r.error}`);
		let last = "";
		for (;;) {
			const s = await state();
			const it = s.runs.find((x) => x.id === r.id);
			if (!it) throw new Error("run vanished");
			if (it.label !== last) {
				last = it.label;
				say(`   ${recipe}: ${it.label.slice(0, 120)}`);
			}
			if (["done", "failed", "cancelled"].includes(it.state)) return it;
			await new Promise((res) => setTimeout(res, 700));
		}
	};
	const download = async (f: Run["files"][number]) => new Uint8Array(await (await fetch(`${base}/ui/file/${f.sha}?name=${encodeURIComponent(f.name)}`)).arrayBuffer());
	const head = (b: Uint8Array, n = 12) => Buffer.from(b.subarray(0, n)).toString("latin1");
	try {
		await waitUp(base);
		const page = await (await fetch(`${base}/`)).text();
		check(page.includes("Action Editor worker") && page.includes("/ui/me"), "the page is served at /");
		check((await (await fetch(`${base}/healthz`)).text()) === '{"ok":true}', "/healthz still says only {\"ok\":true}");
		const me = (await (await fetch(`${base}/ui/me`)).json()) as { allowed: boolean };
		check(me.allowed, "the owner is let in");
		const noOrigin = await fetch(`${base}/ui/run`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		check(noOrigin.status === 403, "a change without this page's origin is refused");
		const evil = await fetch(`${base}/ui/run`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
		check(evil.status === 403, "a change from another site is refused");
		for (let i = 0; i < 240 && !(await state()).editor.paired; i++) await new Promise((r) => setTimeout(r, 500));
		say("editor tab paired");

		let narrationMp3: Uint8Array | null = null;
		let narrationMp4: Uint8Array | null = null;
		if (want("narrate")) {
			const a = await run("narrate", { script: "Hello from my own Space. This voice was made right here.", voice: "af_heart", speed: 1, output: "audio" });
			check(a.state === "done" && a.files.length > 0, `narrate → audio: ${a.state}${a.error ? ` (${a.error})` : ""}, ${a.files.map((f) => `${f.name} ${f.size} B ${f.mime}`).join(", ")}`);
			if (a.files[0]) {
				narrationMp3 = await download(a.files[0]);
				check(narrationMp3.length === a.files[0].size && narrationMp3.length > 1000, `audio downloaded (${narrationMp3.length} B, starts ${JSON.stringify(head(narrationMp3, 4))})`);
			}
			const v = await run("narrate", { script: "Captions follow every word.", voice: "am_michael", speed: 1, output: "video", shape: "9:16" });
			check(v.state === "done" && v.files.some((f) => f.mime.includes("mp4") || f.name.endsWith(".mp4")), `narrate → video: ${v.state}${v.error ? ` (${v.error})` : ""}, ${v.files.map((f) => `${f.name} ${f.size} B`).join(", ")}`);
			if (v.files[0]) {
				narrationMp4 = await download(v.files[0]);
				check(head(narrationMp4, 8).slice(4) === "ftyp", "the video is an MP4");
			}
		}
		if (want("captions") && narrationMp3) {
			const up = await upload("hello.mp3", narrationMp3, "audio/mpeg");
			const c = await run("captions", { language: "", burn: false }, { file: up.sha });
			const srt = c.files.find((f) => f.name.endsWith(".srt"));
			check(c.state === "done" && Boolean(srt) && (c.text ?? "").includes("-->"), `captions → SRT: ${c.state}${c.error ? ` (${c.error})` : ""}; ${(c.text ?? "").replace(/\s+/g, " ").slice(0, 140)}`);
			if (narrationMp4) {
				const upv = await upload("captioned.mp4", narrationMp4, "video/mp4");
				const cb = await run("captions", { language: "en", burn: true, shape: "9:16" }, { file: upv.sha });
				check(cb.state === "done" && cb.files.length === 2, `captions + video: ${cb.state}${cb.error ? ` (${cb.error})` : ""}, ${cb.files.map((f) => `${f.name} ${f.size} B`).join(", ")}`);
			}
		}
		if (want("translate")) {
			const tr = await run("translate", { text: "Good morning. The video is ready.", target: "es", source: "en" });
			check(tr.state === "done" && Boolean(tr.text) && tr.files.length === 1, `translate: ${tr.state}${tr.error ? ` (${tr.error})` : ""}: ${tr.text}`);
		}
		if (want("export")) {
			// The fixture deck carries a deliberately broken 4-byte "video" (it tests import errors); drop that clip.
			const JSZip = (await import("jszip")).default;
			const zip = await JSZip.loadAsync(await pptxTestDeck());
			for (const name of Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))) {
				const xml = await zip.file(name)?.async("string");
				if (xml) zip.file(name, xml.replace(/<p:pic><p:nvPicPr><p:cNvPr id="50"[\s\S]*?<\/p:pic>/, ""));
			}
			const deck = await zip.generateAsync({ type: "uint8array" });
			const up = await upload("deck.pptx", new Uint8Array(deck), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
			const ex = await run("export", { quality: "480p", format: "mp4" }, { file: up.sha });
			check(ex.state === "done" && ex.files.length > 0, `deck → video: ${ex.state}${ex.error ? ` (${ex.error})` : ""}, ${ex.files.map((f) => `${f.name} ${f.size} B`).join(", ")}`);
			if (ex.files[0]) check(head(await download(ex.files[0]), 8).slice(4) === "ftyp", "the deck video is an MP4");
		}
		if (want("gif")) {
			const pic = png(640, 360, [30, 120, 220]);
			const up = await upload("blue.png", pic, "image/png");
			const g = await run("gif", { start: 0, duration: 2, quality: "480p", fps: "8", shape: "16:9" }, { file: up.sha });
			check(g.state === "done" && g.files.length > 0, `picture → GIF: ${g.state}${g.error ? ` (${g.error})` : ""}, ${g.files.map((f) => `${f.name} ${f.size} B`).join(", ")}`);
			if (g.files[0]) check(head(await download(g.files[0]), 6) === "GIF89a", "the GIF is a GIF");
		}
		// Only by name (--only director): the Director's model is a 2.7 GB download the first time.
		if (only?.includes("director")) {
			const d = await run("director", { message: 'Add a title that says "Hello from my Space"', project: "new", shape: "9:16", preview: true, video: false });
			check(d.state === "done" && Boolean(d.text), `director: ${d.state}${d.error ? ` (${d.error})` : ""}, reply: ${(d.text ?? "").slice(0, 200)}`);
			check(d.files.some((f) => f.name === "director-reply.txt") && d.files.some((f) => f.name.startsWith("director-preview")), `director files: ${d.files.map((f) => f.name).join(", ")}`);
		}
		if (want("live")) {
			let frame = 0;
			for (let i = 0; i < 20 && !frame; i++) {
				const r = await fetch(`${base}/ui/frame.jpg`);
				if (r.status === 200) {
					const b = new Uint8Array(await r.arrayBuffer());
					if (b[0] === 0xff && b[1] === 0xd8) frame = b.length;
				}
				await new Promise((res) => setTimeout(res, 500));
			}
			check(frame > 0, `live view gives a JPEG of the tab (${frame} B)`);
		}
		if (want("cancel")) {
			const r = (await (await post("/ui/run", { recipe: "narrate", values: { script: "A long line that should never finish speaking because it is cancelled.", output: "video" } })).json()) as { id: string };
			await new Promise((res) => setTimeout(res, 1500));
			await post(`/ui/cancel/${r.id}`, {});
			let st = "";
			for (let i = 0; i < 120 && !["done", "failed", "cancelled"].includes(st); i++) {
				st = (await state()).runs.find((x) => x.id === r.id)?.state ?? "";
				await new Promise((res) => setTimeout(res, 500));
			}
			check(st === "cancelled", `cancel stops a run (${st})`);
		}
		check((await state()).editor.apiBlocked >= 1, `the tab's /api requests were blocked (${(await state()).editor.apiBlocked})`);
	} finally {
		d.child.kill("SIGTERM");
	}

	// ---------------------------------------------------------------- front mode, no sign-in
	if (want("front")) {
		const seen: string[] = [];
		const worker = http.createServer((req, res) => {
			let n = 0;
			req.on("data", (c: Buffer) => {
				n += c.length;
			});
			req.on("end", () => {
				seen.push(`${req.method} ${req.url} ${n}`);
				if (req.url === "/healthz") return res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
				if (req.url === "/readyz") return res.writeHead(200, { "content-type": "application/json" }).end('{"ready":true,"instanceId":"hfspace-secret","imageTag":"x"}');
				if (req.url === "/stream") {
					res.writeHead(200, { "content-type": "text/plain" });
					res.write("first ");
					setTimeout(() => res.end("second"), 300);
					return;
				}
				res.writeHead(201, { "content-type": "application/json", "x-worker": "yes" }).end(JSON.stringify({ method: req.method, url: req.url, bytes: n }));
			});
		});
		await new Promise<void>((r) => worker.listen(0, "127.0.0.1", r));
		const wport = (worker.address() as { port: number }).port;
		const f = start({ AE_SPACE_FRONT: "1", AE_FRONT_UPSTREAM: `http://127.0.0.1:${wport}`, AE_PANEL_DEV_USER: "" });
		try {
			await waitUp(f.base);
			const me = (await (await fetch(`${f.base}/ui/me`)).json()) as { signInReady: boolean; allowed: boolean };
			check(!me.signInReady && !me.allowed, "front with no Hugging Face sign-in: the page stays locked");
			check((await fetch(`${f.base}/ui/state`)).status === 403, "front: /ui/state refused without sign-in");
			check((await (await fetch(`${f.base}/`)).text()).includes("Action Editor worker"), "front: the page is at /");
			check((await (await fetch(`${f.base}/healthz`)).text()) === '{"ok":true}', "front: /healthz is the worker's");
			const ready = await fetch(`${f.base}/readyz`);
			const readyText = await ready.text();
			check(ready.status === 200 && readyText === '{"ready":true}', `front: /readyz without sign-in says only whether it is ready (${ready.status} ${readyText})`);
			const body = new Uint8Array(300_000).fill(7);
			const r = await fetch(`${f.base}/control/translate?x=1`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/octet-stream" }, body });
			const j = (await r.json()) as { method: string; url: string; bytes: number };
			check(r.status === 201 && r.headers.get("x-worker") === "yes" && j.url === "/control/translate?x=1" && j.bytes === body.length, `front: a worker route goes through unchanged (${r.status}, ${j.bytes} B)`);
			const s = await (await fetch(`${f.base}/stream`)).text();
			check(s === "first second", "front: a slow answer streams through");
			check(seen.length >= 3, `front: the worker saw ${seen.join(" | ")}`);
			worker.close();
			await new Promise((res) => setTimeout(res, 200));
			const down = await fetch(`${f.base}/control/anything`);
			check(down.status === 502, "front: worker down → 502, the page still answers");
			check((await fetch(`${f.base}/ui/me`)).ok, "front: /ui/me still answers with the worker down");
			const readyDown = await fetch(`${f.base}/readyz`);
			check(readyDown.status === 503 && (await readyDown.text()) === '{"ready":false}', "front: /readyz with the worker down → 503 not ready");
		} finally {
			f.child.kill("SIGTERM");
			worker.close();
		}
	}
	say(failures ? `${failures} FAILED` : "all passed");
	process.exit(failures ? 1 : 0);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
