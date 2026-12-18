/**
 * Locked-workflow input mapping + a fake ComfyUI process for generate and
 * Chrome XOR Comfy teardown. Does not need a GPU — the fake speaks Comfy's HTTP
 * and, like the real server, publishes execution progress *only* on the
 * websocket. It deliberately has no `/progress` route: upstream ComfyUI has
 * none either, and polling for one is what used to freeze the job bar at 8%.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	applyWorkflowInputs,
	comfyAlive,
	comfyBusy,
	runLockedWorkflow,
	startComfy,
	stopComfy,
	waitForComfy,
	WORKFLOW_INPUTS,
} from "../workers/ai-image-video/src/comfy-runtime.mjs";
import {
	getGpuMode,
	switchToChrome,
	switchToComfy,
} from "../workers/ai-image-video/src/gpu-mode-state.mjs";

const FAKE_MAIN = `
import argparse, base64, hashlib, json, queue, signal, sys, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

parser = argparse.ArgumentParser()
parser.add_argument("--listen", default="127.0.0.1")
parser.add_argument("--port", type=int, default=8188)
parser.add_argument("--disable-auto-launch", action="store_true")
args, _ = parser.parse_known_args()

PNG = (
    b"\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR\\x00\\x00\\x00\\x01\\x00\\x00\\x00\\x01"
    b"\\x08\\x02\\x00\\x00\\x00\\x90wS\\xde\\x00\\x00\\x00\\x0cIDATx\\x9cc\\xf8\\xcf\\xc0"
    b"\\x00\\x00\\x00\\x03\\x00\\x01\\x00\\x05\\xfe\\xd4\\xef\\x00\\x00\\x00\\x00IEND\\xaeB\`\\x82"
)
prompts = {}
finished = set()
last_graph = None
last_prompt_id = None
socket_client_id = None
prompt_client_id = None
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
frames = queue.Queue()

def encode_frame(obj):
    payload = json.dumps(obj).encode()
    head = bytearray([0x81])
    n = len(payload)
    if n < 126:
        head.append(n)
    else:
        head.append(126)
        head += n.to_bytes(2, "big")
    return bytes(head) + payload

def run_prompt(pid):
    """Comfy order: executing(node) → progress(1..max) → executing(None)."""
    frames.put({"type": "executing", "data": {"node": "1", "prompt_id": pid}})
    time.sleep(0.05)
    frames.put({"type": "executing", "data": {"node": "8", "prompt_id": pid}})
    for i in range(1, 21):
        frames.put({
            "type": "progress",
            "data": {"value": i, "max": 20, "node": "8", "prompt_id": pid},
        })
        time.sleep(0.04)
    frames.put({"type": "executing", "data": {"node": None, "prompt_id": pid}})
    finished.add(pid)

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _json(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _serve_ws(self, parsed):
        global socket_client_id
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            self._json(400, {"error": "not a websocket"})
            return
        socket_client_id = (parse_qs(parsed.query).get("clientId") or [None])[0]
        accept = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode()).digest()
        ).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.close_connection = True
        while True:
            try:
                msg = frames.get(timeout=30)
            except queue.Empty:
                return
            if msg is None:
                return
            try:
                self.wfile.write(encode_frame(msg))
                self.wfile.flush()
            except Exception:
                return

    def do_GET(self):
        global last_graph
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/ws":
            self._serve_ws(parsed)
            return
        if path == "/system_stats":
            self._json(200, {"system": {"comfy": "fake"}})
            return
        if path == "/debug/last_graph":
            self._json(200, last_graph or {})
            return
        if path == "/debug/client_ids":
            self._json(200, {"socket": socket_client_id, "prompt": prompt_client_id})
            return
        if path.startswith("/history/"):
            pid = path.split("/history/")[1]
            if pid in prompts and pid in finished:
                self._json(200, {pid: prompts[pid]})
            else:
                self._json(200, {})
            return
        if path == "/view":
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(PNG)))
            self.end_headers()
            self.wfile.write(PNG)
            return
        self._json(404, {"error": "nope"})

    def do_POST(self):
        global last_graph, last_prompt_id, prompt_client_id
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b"{}"
        path = urlparse(self.path).path
        if path == "/prompt":
            data = json.loads(body.decode() or "{}")
            last_graph = data.get("prompt")
            prompt_client_id = data.get("client_id")
            pid = str(uuid.uuid4())
            last_prompt_id = pid
            threading.Thread(target=run_prompt, args=(pid,), daemon=True).start()
            prompts[pid] = {
                "status": {"completed": True, "status_str": "success"},
                "outputs": {
                    "7": {
                        "images": [
                            {"filename": "openreel_txt2img_00001_.png", "subfolder": "", "type": "output"}
                        ]
                    }
                }
            }
            self._json(200, {"prompt_id": pid, "number": 1})
            return
        if path == "/free":
            self._json(200, {"ok": True})
            return
        self._json(404, {"error": "nope"})

    def log_message(self, *a):
        pass

server = ThreadingHTTPServer((args.listen, args.port), H)
server.daemon_threads = True
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
server.serve_forever()
`;

function fakePool(opts: { jobs?: number; size?: number } = {}) {
	let size = opts.size ?? 0;
	let shutdowns = 0;
	return {
		totalActiveJobs: async () => opts.jobs ?? 0,
		size: () => size,
		shutdown: async () => {
			shutdowns += 1;
			size = 0;
		},
		get shutdowns() {
			return shutdowns;
		},
	};
}

async function freePort(): Promise<number> {
	return await new Promise((resolve, reject) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const addr = s.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			s.close((err) => (err ? reject(err) : resolve(port)));
		});
		s.on("error", reject);
	});
}

test("applyWorkflowInputs writes the prompt onto CLIP positive, not negative", () => {
	const graph = JSON.parse(
		readFileSync(
			join(process.cwd(), "workers/ai-image-video/comfy/workflows/txt2img.json"),
			"utf8",
		),
	);
	const negative = graph["6"].inputs.text;
	applyWorkflowInputs("txt2img", graph, {
		prompt: "a blue sphere on marble",
		seed: 42,
		width: 768,
	});
	assert.equal(graph["5"].inputs.text, "a blue sphere on marble");
	assert.equal(graph["6"].inputs.text, negative);
	assert.equal(graph["8"].inputs.seed, 42);
	assert.equal(graph["7"].inputs.width, 768);
	assert.equal(graph["1"].inputs.unet_name, "qwen_image_fp8_e4m3fn.safetensors");
	assert.equal(graph["7"].class_type, "EmptySD3LatentImage");
	applyWorkflowInputs("txt2img", graph, { shape: "portrait" });
	assert.equal(graph["7"].inputs.height, 1344);
	applyWorkflowInputs("txt2img", graph, { text: "", negative: "   " });
	assert.equal(graph["5"].inputs.text, "a blue sphere on marble");
	assert.equal(graph["6"].inputs.text, negative);
});

test("fake Comfy generate plus Chrome XOR switch", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "fake-comfy-"));
	writeFileSync(join(dir, "main.py"), FAKE_MAIN);
	const port = await freePort();
	process.env.COMFY_DIR = dir;
	process.env.COMFY_PORT = String(port);
	process.env.COMFY_PYTHON = "python3";
	process.env.COMFY_HOST = "127.0.0.1";

	t.after(async () => {
		await stopComfy().catch(() => {});
	});

	await assert.rejects(
		() => switchToComfy(fakePool({ jobs: 1, size: 1 })),
		/chrome jobs in-flight/,
	);
	assert.equal(comfyAlive(), false);

	const pool = fakePool({ jobs: 0, size: 1 });
	await switchToComfy(pool);
	assert.equal(pool.shutdowns, 1, "Chromium contexts must quit before Python starts");
	assert.equal(getGpuMode(), "comfy");
	assert.equal(comfyAlive(), true);
	assert.equal(await waitForComfy(5_000), true);

	const prompt = "a red cube on a table — fleet generate check";
	const ticks: {
		value: number;
		max: number;
		fraction: number;
		label: string;
	}[] = [];
	const pending = runLockedWorkflow({
		name: "txt2img",
		inputs: { prompt, seed: 7 },
		onProgress: (p: {
			value: number;
			max: number;
			fraction: number;
			label: string;
		}) => {
			ticks.push({
				value: p.value,
				max: p.max,
				fraction: p.fraction,
				label: p.label,
			});
		},
	});
	assert.equal(comfyBusy(), true);
	await assert.rejects(() => switchToChrome(), /comfy prompt in-flight/);
	const result = await pending;
	assert.ok(result.bytes && result.bytes.byteLength > 8);
	assert.equal(result.bytes[0], 0x89);
	assert.equal(result.bytes[1], 0x50);
	assert.equal(result.bytes[2], 0x4e);
	assert.equal(result.bytes[3], 0x47);
	assert.equal(result.contentType, "image/png");
	assert.ok(ticks.length >= 3, "websocket progress should tick while the prompt runs");
	const stepped = ticks.filter((t) => t.max === 20);
	assert.ok(stepped.length >= 2, "sampler steps should reach onProgress");
	assert.equal(stepped.at(-1)?.label, "Qwen Image 20/20");
	assert.ok(
		ticks.every((t, i) => i === 0 || t.fraction >= ticks[i - 1].fraction),
		"the fraction must never go backward",
	);
	assert.ok(ticks[ticks.length - 1].fraction > ticks[0].fraction);

	const ids = (await (await fetch(`http://127.0.0.1:${port}/debug/client_ids`)).json()) as {
		socket?: string;
		prompt?: string;
	};
	assert.ok(ids.socket, "the progress socket must register a clientId");
	assert.equal(
		ids.prompt,
		ids.socket,
		"/prompt must carry the socket's clientId or Comfy drops every frame",
	);

	const graphRes = await fetch(`http://127.0.0.1:${port}/debug/last_graph`);
	const graph = (await graphRes.json()) as {
		"5"?: { inputs?: { text?: string } };
		"8"?: { inputs?: { seed?: number } };
	};
	assert.equal(graph["5"]?.inputs?.text, prompt);
	assert.equal(graph["8"]?.inputs?.seed, 7);

	assert.equal(comfyBusy(), false);
	await switchToChrome();
	assert.equal(getGpuMode(), "chrome");
	assert.equal(comfyAlive(), false);
	assert.equal(await waitForComfy(800), false, "Python must be gone after /free + stop");

	await switchToComfy(fakePool({ jobs: 0, size: 0 }));
	assert.equal(getGpuMode(), "comfy");
	assert.equal(comfyAlive(), true);
	await stopComfy();
	assert.equal(comfyAlive(), false);
});

test("stopComfy reaps a Comfy this process did not spawn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "orphan-comfy-"));
	writeFileSync(
		join(dir, "main.py"),
		`import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
p = argparse.ArgumentParser()
p.add_argument("--listen", default="127.0.0.1")
p.add_argument("--port", type=int, default=8188)
p.add_argument("--disable-auto-launch", action="store_true")
p.add_argument("--disable-cuda-malloc", action="store_true")
args, _ = p.parse_known_args()
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *a):
        pass
ThreadingHTTPServer((args.listen, args.port), H).serve_forever()
`,
	);
	const port = await freePort();
	const previousPort = process.env.COMFY_PORT;
	process.env.COMFY_PORT = String(port);
	const orphan = spawn(
		"python3",
		[
			"main.py",
			"--listen",
			"127.0.0.1",
			"--port",
			String(port),
			"--disable-auto-launch",
			"--disable-cuda-malloc",
		],
		{ cwd: dir, stdio: "ignore" },
	);
	try {
		let up = false;
		for (let i = 0; i < 40 && !up; i += 1) {
			try {
				const res = await fetch(`http://127.0.0.1:${port}/system_stats`);
				up = res.ok;
			} catch {
				await new Promise((r) => setTimeout(r, 50));
			}
		}
		assert.equal(up, true);
		assert.equal(comfyAlive(), false, "the orphan is not this process's child");
		await stopComfy();
		await assert.rejects(fetch(`http://127.0.0.1:${port}/system_stats`));
	} finally {
		try {
			orphan.kill("SIGKILL");
		} catch {
			// already reaped
		}
		if (previousPort == null) delete process.env.COMFY_PORT;
		else process.env.COMFY_PORT = previousPort;
	}
});

test("every locked workflow input maps to an input the node actually declares", () => {
	// ComfyUI does not reject an undeclared node input. validate_inputs iterates
	// `set(required) | set(optional)` — the *declared* names — so a key we send
	// that the node does not declare is never visited, and get_input_data drops
	// it because its input_category is None. The prompt succeeds with the value
	// silently ignored.
	//
	// That makes a WORKFLOW_INPUTS entry with no matching node input the worst
	// kind of bug: `seed` would map cleanly, every job would succeed, and every
	// regenerate would return a byte-identical video with nothing logged. This
	// pins the mapping against the node definitions so the mismatch cannot ship.
	const nodesPy = readFileSync(
		join(process.cwd(), "workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py"),
		"utf8",
	);
	const declared = new Map<string, Set<string>>();
	const classes = [...nodesPy.matchAll(/^class (\w+):/gm)];
	for (let i = 0; i < classes.length; i++) {
		const body = nodesPy.slice(
			classes[i].index ?? 0,
			classes[i + 1]?.index ?? nodesPy.length,
		);
		const at = body.indexOf("INPUT_TYPES");
		if (at < 0) continue;
		const end = body.indexOf("RETURN_TYPES", at);
		const block = body.slice(at, end < 0 ? body.length : end);
		declared.set(
			classes[i][1],
			new Set([...block.matchAll(/"(\w+)":\s*\(/g)].map((m) => m[1])),
		);
	}
	assert.ok(declared.get("ImageToVideo")?.has("seed"), "sanity: parser found seed");

	let checked = 0;
	for (const [workflow, mapping] of Object.entries(WORKFLOW_INPUTS)) {
		const path = join(
			process.cwd(),
			"workers/ai-image-video/comfy/workflows",
			`${workflow}.json`,
		);
		if (!existsSync(path)) continue;
		const graph = JSON.parse(readFileSync(path, "utf8"));
		for (const [alias, target] of Object.entries(mapping as Record<string, unknown>)) {
			if (!Array.isArray(target) || target.length !== 2) continue;
			const [nodeId, inputName] = target as [string, string];
			const node = graph[nodeId];
			assert.ok(
				node,
				`WORKFLOW_INPUTS.${workflow}.${alias} points at node ${nodeId}, absent from ${workflow}.json`,
			);
			// Built-in Comfy nodes (KSampler, LoadImage) are not in nodes.py, so
			// their declarations cannot be checked from this repo.
			const inputs = declared.get(node.class_type);
			if (!inputs) continue;
			assert.ok(
				inputs.has(inputName),
				`WORKFLOW_INPUTS.${workflow}.${alias} sends "${inputName}" to ${node.class_type}, which does not declare it — Comfy would drop it silently`,
			);
			checked++;
		}
	}
	assert.ok(checked > 0, "the guard checked nothing; the parser or paths are wrong");
});

test("a local plate path is uploaded to Comfy like an http still; an unknown name passes through", async (t) => {
	// The interview job composes its plate on disk and hands LoadImage the
	// path. Comfy only reads its own input folder, so the path has to be
	// uploaded the way an http still is (d238c4ed: "Invalid image file").
	const { isComfyUploadRef, resolveImageInput } = await import(
		"../workers/ai-image-video/src/comfy-runtime.mjs"
	);
	// The job's own folder, as interview-job.mjs makes it (openreel-*): a job
	// may name a file only there (box-guards.mjs).
	const dir = mkdtempSync(join(tmpdir(), "openreel-comfy-local-still-"));
	const plate = join(dir, "plate-0.png");
	// 1x1 PNG. fitStillToPixels falls back to the bytes it was given.
	writeFileSync(
		plate,
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
			"base64",
		),
	);
	assert.equal(isComfyUploadRef(plate), true);
	assert.equal(isComfyUploadRef("https://x.test/a.png"), true);
	assert.equal(isComfyUploadRef(`/tmp/does-not-exist-${Date.now()}.png`), false);
	assert.equal(isComfyUploadRef("input-123.png"), false);

	const uploads: string[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("/upload/image") && init?.method === "POST") {
			const form = init.body as FormData;
			const file = form.get("image") as File;
			uploads.push(file.name);
			return new Response(JSON.stringify({ name: `stored-${file.name}` }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		throw new Error(`unexpected fetch ${url}`);
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
	});

	const out = await resolveImageInput(
		{ image: plate, image1: plate, image2: "already-there.png" },
		"i2v",
	);
	assert.equal(uploads.length, 2);
	assert.match(String(out.image), /^stored-input-\d+\.png$/);
	assert.match(String(out.image1), /^stored-ref1-\d+\.png$/);
	assert.equal(out.image2, "already-there.png");

	// A compose edit keeps Picture 1's own pixels: the scene canvas (Wan's
	// 832x480) must not letterbox a plate composed larger on purpose.
	const sizes: number[] = [];
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		const form = init?.body as FormData;
		const file = form.get("image") as File;
		sizes.push(file.size);
		return new Response(JSON.stringify({ name: file.name }), { status: 200 });
	}) as typeof fetch;
	const plateBytes = readFileSync(plate).byteLength;
	await resolveImageInput({ image1: plate, width: 1248, height: 720 }, "flux2_klein_edit");
	assert.equal(sizes[0], plateBytes);

	// A file outside the worker's job folders is refused, not uploaded.
	const elsewhere = mkdtempSync(join(tmpdir(), "comfy-elsewhere-"));
	const secret = join(elsewhere, "secret.png");
	writeFileSync(secret, readFileSync(plate));
	sizes.length = 0;
	await assert.rejects(resolveImageInput({ image: secret }, "i2v"), /outside this box's job folders/);
	assert.equal(sizes.length, 0);
});
