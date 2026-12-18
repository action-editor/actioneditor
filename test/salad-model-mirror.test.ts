/**
 * salad-model-mirror.test.ts — The flat packs must survive not being baked.
 *
 * `local-models.mjs` serves `/models/<pack>/<file>` from the baked image. Those
 * URLs have no other source: the app's own origin does not host the weights, so
 * before the manifest existed a pack left out of the image meant `resolvePackKind`
 * probed, missed, fell through to a 404, and reported "no model pack installed" —
 * with no way to recover at runtime. That is what made dropping the 0.95GB
 * talking-portrait pack from the image a feature regression instead of a smaller
 * image.
 *
 * These tests drive the real Playwright route handler against a real HTTP mirror,
 * because the interesting behaviour is the fallback and the self-healing write,
 * neither of which a source-text assertion can see.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";

/** The one flat pack left; browser-i2v went with SD-Turbo on 2026-11-21. */
const PACK = "browser-talking-portrait";
const PACK_REPO = "haixin/timeline-studio-onnx-models";
const PACK_REVISION = "a201b681c8f96672b5c3f624e32d4dc932f150af";
const PACK_FILE = "joyvasa-denoiser.onnx";
const PACK_HF_PATH = "joyvasa/joyvasa-denoiser.onnx";
const PACK_BYTES = Buffer.from("pretend onnx graph");

/** The manifest fetch-models.mjs writes, trimmed to what these tests exercise. */
const MANIFEST = {
	// A manifest written by an image built before the removal still names the
	// old pack. Nothing may serve it.
	"browser-i2v": {
		repo: "schmuell/sd-turbo-ort-web",
		revision: "main",
		files: { "unet.onnx": "unet/model.onnx" },
	},
	[PACK]: {
		repo: PACK_REPO,
		revision: PACK_REVISION,
		files: { [PACK_FILE]: PACK_HF_PATH },
	},
};

type Fulfilled = { status: number; headers: Record<string, string>; body?: Buffer };

/** Minimal stand-in for a Playwright BrowserContext + Route. */
function fakeContext() {
	let handler: ((route: unknown) => Promise<unknown>) | null = null;
	return {
		context: {
			route: (_re: RegExp, fn: (route: unknown) => Promise<unknown>) => {
				handler = fn;
				return Promise.resolve();
			},
		},
		async request(url: string, method = "GET") {
			assert.ok(handler, "installLocalModels registered a route");
			let fulfilled: Fulfilled | null = null;
			let continued = false;
			await handler({
				request: () => ({ url: () => url, method: () => method }),
				fulfill: (r: Fulfilled) => {
					fulfilled = r;
					return Promise.resolve();
				},
				continue: () => {
					continued = true;
					return Promise.resolve();
				},
			});
			return { fulfilled: fulfilled as Fulfilled | null, continued };
		},
	};
}

/**
 * A stand-in mirror. `prefix` models a base with a path of its own (the app proxy
 * lives under /api/model-proxy); `serve: false` models a bucket that has nothing in
 * it yet, which is the case the fallback chain exists for.
 */
async function startMirror(
	opts: { prefix?: string; serve?: boolean } = {},
): Promise<{ base: string; server: Server; hits: string[] }> {
	const prefix = opts.prefix ?? "";
	const serves = opts.serve !== false;
	const hits: string[] = [];
	const server = createServer((req, res) => {
		hits.push(req.url ?? "");
		if (
			serves &&
			req.url === `${prefix}/${PACK_REPO}/resolve/${PACK_REVISION}/${PACK_HF_PATH}`
		) {
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(PACK_BYTES.length),
			});
			res.end(PACK_BYTES);
			return;
		}
		res.writeHead(404).end("no");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	return { base: `http://127.0.0.1:${port}`, server, hits };
}

/**
 * Fresh module instances per test: MODELS_DIR and MIRROR_BASE are read once at
 * module scope, so the env has to be set before the import and the module cache
 * defeated between them.
 */
let importCounter = 0;
async function loadLocalModels(modelsDir: string, mirrorBase: string) {
	process.env.HF_MODELS_DIR = modelsDir;
	process.env.HF_MIRROR_BASE = mirrorBase;
	importCounter += 1;
	return import(`../workers/ai-image-video/src/local-models.mjs?v=${importCounter}`);
}

async function tempModelsDir(withManifest = true) {
	const dir = await mkdtemp(join(tmpdir(), "salad-models-"));
	if (withManifest) {
		await mkdir(join(dir, "_packs"), { recursive: true });
		await writeFile(
			join(dir, "_packs", "manifest.json"),
			JSON.stringify(MANIFEST, null, 2),
		);
	}
	return dir;
}

test("a flat pack filename resolves back to its Hugging Face path", async () => {
	const dir = await tempModelsDir();
	const mod = await loadLocalModels(dir, "http://unused.invalid");

	// Flattening is lossy — the repo's folder is gone from the flat name — so this
	// mapping can only come from the manifest, never from the filename. The
	// portrait pack is pinned to a SHA, not a moving branch.
	assert.equal(
		await mod.hfPathForPackFile(PACK, PACK_FILE),
		`/${PACK_REPO}/resolve/${PACK_REVISION}/${PACK_HF_PATH}`,
	);
	assert.equal(await mod.hfPathForPackFile(PACK, "nope.onnx"), null);
	assert.equal(await mod.hfPathForPackFile("not-a-pack", PACK_FILE), null);
	// The portrait pack is the only one served. The SD-Turbo pack resolves to
	// nothing even when an old manifest still lists it.
	assert.deepEqual(mod.LOCAL_PACKS, [PACK]);
	assert.equal(await mod.hfPathForPackFile("browser-i2v", "unet.onnx"), null);
	assert.equal(mod.resolvePackFile("browser-i2v", "unet.onnx"), null);
});

test("an unbaked pack file is pulled through the mirror and cached to disk", async () => {
	const dir = await tempModelsDir();
	const mirror = await startMirror();
	try {
		const mod = await loadLocalModels(dir, mirror.base);
		const ctx = fakeContext();
		await mod.installLocalModels(ctx.context);

		const first = await ctx.request(`https://app.example.com/models/${PACK}/${PACK_FILE}`);
		assert.equal(first.continued, false, "a mirror hit must not fall through");
		assert.equal(first.fulfilled?.status, 200);
		assert.deepEqual(first.fulfilled?.body, PACK_BYTES);

		// Self-healing: the next read on this node comes off local disk. Salad
		// instances live for hours, so this is the difference between paying for the
		// download once per node and once per request.
		const cached = join(dir, "_packs", PACK, PACK_FILE);
		assert.equal((await stat(cached)).size, PACK_BYTES.length);
		assert.deepEqual(await readFile(cached), PACK_BYTES);

		mirror.server.close();
		const second = await ctx.request(`https://app.example.com/models/${PACK}/${PACK_FILE}`);
		assert.equal(second.fulfilled?.status, 200, "served from disk, mirror is gone");
		assert.deepEqual(second.fulfilled?.body, PACK_BYTES);
		assert.equal(mirror.hits.length, 1, "the mirror was asked exactly once");
	} finally {
		mirror.server.close();
	}
});

test("a HEAD probe reports the mirrored file as present, with no body", async () => {
	// resolvePackKind HEADs every file before it will offer the feature, so a HEAD
	// that misses is what silently disabled talking portraits.
	const dir = await tempModelsDir();
	const mirror = await startMirror();
	try {
		const mod = await loadLocalModels(dir, mirror.base);
		const ctx = fakeContext();
		await mod.installLocalModels(ctx.context);

		const head = await ctx.request(
			`https://app.example.com/models/${PACK}/${PACK_FILE}`,
			"HEAD",
		);
		assert.equal(head.fulfilled?.status, 200);
		assert.equal(head.fulfilled?.body, undefined, "a HEAD with a body breaks some fetch stacks");
		assert.equal(
			head.fulfilled?.headers["content-length"],
			String(PACK_BYTES.length),
		);
	} finally {
		mirror.server.close();
	}
});

test("a file the mirror does not have falls through instead of 404ing", async () => {
	// An app that really does host its own weights has to keep working, and a 404
	// here would look like a corrupt pack rather than an absent one.
	const dir = await tempModelsDir();
	const mirror = await startMirror();
	try {
		const mod = await loadLocalModels(dir, mirror.base);
		const ctx = fakeContext();
		await mod.installLocalModels(ctx.context);

		const miss = await ctx.request(
			`https://app.example.com/models/${PACK}/not-in-the-manifest.onnx`,
		);
		assert.equal(miss.continued, true);
		assert.equal(miss.fulfilled, null);

		// The removed pack is not a pack any more: its URL goes to the network
		// untouched, and the mirror is never asked for SD-Turbo.
		const gone = await ctx.request(
			"https://app.example.com/models/browser-i2v/unet.onnx",
		);
		assert.equal(gone.continued, true);
		assert.equal(gone.fulfilled, null);
		assert.equal(mirror.hits.length, 0);
	} finally {
		mirror.server.close();
	}
});

test("a missing manifest degrades to the old behaviour rather than throwing", async () => {
	// Old images have no manifest. They must keep serving what they baked.
	const dir = await tempModelsDir(false);
	const mod = await loadLocalModels(dir, "http://unused.invalid");
	assert.equal(await mod.hfPathForPackFile(PACK, PACK_FILE), null);

	const ctx = fakeContext();
	await mod.installLocalModels(ctx.context);
	const miss = await ctx.request(`https://app.example.com/models/${PACK}/${PACK_FILE}`);
	assert.equal(miss.continued, true);
});

test("a mirror base that points at a file is detected, and only warned about", async () => {
	// A mirror miss falls through by design, so a base pasted from an object URL
	// breaks nothing loudly — every lookup 404s and the flat packs go back to
	// reporting no pack installed. It happened on the first real configuration
	// attempt, so the shape is checked at boot.
	//
	// Detected, not fatal. Refusing to boot on this took the worker down over one tier
	// of a three-tier chain, and because Salad reallocates a container that never binds
	// a port, the visible symptom was nodes cycling through download/start with nothing
	// naming the variable. See "a bad base is survivable" below.
	const bucket =
		"https://ref.supabase.co/storage/v1/object/public/models";
	const cases: Array<[string, string | undefined, boolean]> = [
		["the bucket prefix", bucket, true],
		["a trailing slash", `${bucket}/`, true],
		["unset", undefined, true],
		["an object URL", `${bucket}/Xenova/clip/resolve/main/tokenizer_config.json`, false],
		["a .gguf", `${bucket}/r/resolve/main/model.gguf`, false],
		["an .onnx_data shard", `${bucket}/r/resolve/main/language_model.onnx_data`, false],
		["plain http", "http://example.com/models", false],
		["not a URL at all", "models", false],
	];

	for (const [label, value, shouldAccept] of cases) {
		delete process.env.WORKER_APP_BASE_URL;
		if (value === undefined) delete process.env.HF_MIRROR_BASE;
		else process.env.HF_MIRROR_BASE = value;
		importCounter += 1;
		const mod = await import(
			`../workers/ai-image-video/src/model-mirror.mjs?v=${importCounter}`
		);
		const problem = mod.mirrorBaseProblem();
		assert.equal(
			problem === null,
			shouldAccept,
			`${label} should ${shouldAccept ? "be accepted" : "be rejected"}, got ${problem ?? "null"}`,
		);
	}

	// A localhost base has to stay usable, or the tests above cannot run a mirror.
	process.env.HF_MIRROR_BASE = "http://127.0.0.1:8080";
	importCounter += 1;
	const local = await import(
		`../workers/ai-image-video/src/model-mirror.mjs?v=${importCounter}`
	);
	assert.equal(local.mirrorBaseProblem(), null);
	delete process.env.HF_MIRROR_BASE;
});

test("a bad base is survivable: the worker still boots, minus that tier", async () => {
	// The regression this exists for. assertConfig() is the first statement in the
	// controller's main(), so anything fatal there exits before app.listen — no port
	// bound, healthcheck failing, and SaladCloud reallocating to a fresh node, forever.
	// An optional optimisation must not be able to cause that.
	const saved = { ...process.env };
	try {
		process.env.WORKER_APP_BASE_URL = "https://app.example";
		process.env.WORKER_TOKEN_SECRET = "secret";
		process.env.SALAD_CONTROL_TOKEN = "token";
		// The exact value that was configured by hand, an object URL rather than a prefix.
		process.env.HF_MIRROR_BASE =
			"https://ref.supabase.co/storage/v1/object/public/models/Xenova/clip/resolve/main/tokenizer_config.json";

		importCounter += 1;
		const mirror = await import(
			`../workers/ai-image-video/src/model-mirror.mjs?v=${importCounter}`
		);
		const config = await import(
			`../workers/ai-image-video/src/config.mjs?v=${importCounter}`
		);

		assert.doesNotThrow(
			() => config.assertConfig(),
			"a malformed mirror base must never stop the worker from starting",
		);

		// The tier is dropped rather than kept and retried: a base that cannot resolve
		// would otherwise cost a doomed request on every model lookup.
		const chain = mirror.mirrorBases();
		assert.deepEqual(
			chain,
			["https://app.example/api/model-proxy"],
			"the unusable base is dropped and the proxy still serves every model",
		);

		// The diagnosis still has to reach the log, or this is just a silent downgrade.
		const lines: string[] = [];
		const realWarn = console.warn;
		console.warn = (...args: unknown[]) => lines.push(args.join(" "));
		try {
			mirror.warnIfMirrorBaseUnusable();
			// Once, not on every model lookup.
			mirror.warnIfMirrorBaseUnusable();
		} finally {
			console.warn = realWarn;
		}
		assert.equal(lines.length, 1, "warned exactly once");
		assert.match(lines[0], /HF_MIRROR_BASE/);
		assert.match(lines[0], /tokenizer_config\.json/, "names the offending value");
		assert.match(lines[0], /model-proxy/, "and says what happens instead");

		// Things the worker genuinely cannot run without must still be fatal, or this
		// change has traded one failure mode for a worse, quieter one. The container
		// must not require WORKER_TOKEN_SECRET (the app mints authorizeUrl); it does
		// require an app URL and a per-machine control token.
		delete process.env.WORKER_TOKEN_SECRET;
		delete process.env.GHL_SHARED_SECRET;
		importCounter += 1;
		const noSecret = await import(
			`../workers/ai-image-video/src/config.mjs?v=${importCounter}`
		);
		assert.doesNotThrow(
			() => noSecret.assertConfig(),
			"a rented host must boot without WORKER_TOKEN_SECRET",
		);

		delete process.env.WORKER_APP_BASE_URL;
		importCounter += 1;
		const stripped = await import(
			`../workers/ai-image-video/src/config.mjs?v=${importCounter}`
		);
		assert.throws(
			() => stripped.assertConfig(),
			/WORKER_APP_BASE_URL/,
			"a missing app URL is still a refusal to boot",
		);
	} finally {
		for (const k of [
			"WORKER_APP_BASE_URL",
			"WORKER_TOKEN_SECRET",
			"GHL_SHARED_SECRET",
			"SALAD_CONTROL_TOKEN",
			"HF_MIRROR_BASE",
		]) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
});

test("the nudity model and Qwen prefer the Supabase mirror before GitHub or Hugging Face", async () => {
	const saved = {
		HF_MIRROR_BASE: process.env.HF_MIRROR_BASE,
		WORKER_APP_BASE_URL: process.env.WORKER_APP_BASE_URL,
	};
	process.env.HF_MIRROR_BASE =
		"https://mirror.example/storage/v1/object/public/models";
	process.env.WORKER_APP_BASE_URL = "https://app.example";
	try {
		importCounter += 1;
		const mod = await import(
			`../workers/ai-image-video/src/model-mirror.mjs?v=${importCounter}`
		);
		const nsfw = mod.fileDownloadUrls({
			repo: "ICIJ/nsfw-image-detection-384-onnx",
			revision: "4f63fac119fb24a9d98393e57549b1427530ca52",
			hfPath: "marqo-nsfw-384.onnx",
		});
		assert.equal(
			nsfw[0],
			"https://mirror.example/storage/v1/object/public/models/ICIJ/nsfw-image-detection-384-onnx/resolve/4f63fac119fb24a9d98393e57549b1427530ca52/marqo-nsfw-384.onnx",
		);
		assert.equal(
			nsfw.at(-1),
			"https://huggingface.co/ICIJ/nsfw-image-detection-384-onnx/resolve/4f63fac119fb24a9d98393e57549b1427530ca52/marqo-nsfw-384.onnx",
			"Hugging Face is the last resort for the nudity model",
		);

		const qwen = mod.fileDownloadUrls({
			repo: "unsloth/Qwen3.8-27B-GGUF",
			revision: "main",
			hfPath: "Qwen3.8-27B-Q4_K_M.gguf",
		});
		assert.equal(
			qwen[0],
			"https://mirror.example/storage/v1/object/public/models/unsloth/Qwen3.8-27B-GGUF/resolve/main/Qwen3.8-27B-Q4_K_M.gguf",
		);
		assert.ok(
			qwen.includes(
				"https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/main/Qwen3.8-27B-Q4_K_M.gguf",
			),
		);
	} finally {
		if (saved.HF_MIRROR_BASE === undefined) delete process.env.HF_MIRROR_BASE;
		else process.env.HF_MIRROR_BASE = saved.HF_MIRROR_BASE;
		if (saved.WORKER_APP_BASE_URL === undefined) {
			delete process.env.WORKER_APP_BASE_URL;
		} else process.env.WORKER_APP_BASE_URL = saved.WORKER_APP_BASE_URL;
	}
});

test("the boot log names the mirror chain, so a dropped tier is visible", async () => {
	// Without this the only symptom of a silently dropped bucket tier is slower cold
	// starts, which is not something anyone traces back to an env var.
	const controller = await readFile(
		new URL("../workers/ai-image-video/src/controller.mjs", import.meta.url),
		"utf8",
	);
	assert.match(controller, /mirrorBases: mirrorBases\(\)/);
	assert.ok(
		controller.indexOf("assertConfig()") < controller.indexOf("mirrorBases: mirrorBases()"),
		"logged as part of the startup line, after config is validated",
	);
});

test("an empty bucket degrades to the app proxy, not to blocked Hugging Face", async () => {
	// Setting HF_MIRROR_BASE used to replace the proxy rather than precede it, which
	// made pointing it at a bucket before populating the bucket strictly worse than
	// leaving it unset: a miss went straight to huggingface.co, the IP block this
	// module exists to avoid. Both are tried now, in order.
	const empty = await startMirror({ serve: false });
	const proxy = await startMirror({ prefix: "/api/model-proxy" });
	try {
		process.env.HF_MIRROR_BASE = `${empty.base}/bucket-with-nothing-in-it`;
		process.env.WORKER_APP_BASE_URL = proxy.base;
		importCounter += 1;
		const mod = await import(
			`../workers/ai-image-video/src/model-mirror.mjs?v=${importCounter}`
		);

		// Bucket first, proxy second.
		const bases = mod.mirrorBases();
		assert.equal(bases.length, 2);
		assert.match(bases[0], /bucket-with-nothing-in-it$/);
		assert.match(bases[1], /\/api\/model-proxy$/);

		// The bucket has no such key; the proxy does. The bytes must still arrive.
		const got = await mod.fetchFromMirror(
			`/${PACK_REPO}/resolve/${PACK_REVISION}/${PACK_HF_PATH}`,
		);
		assert.ok(got, "a bucket miss must fall through to the proxy");
		assert.deepEqual(got.body, PACK_BYTES);
		assert.equal(empty.hits.length, 1, "the bucket was tried first");
		assert.equal(proxy.hits.length, 1, "then the proxy served it");
	} finally {
		empty.server.close();
		proxy.server.close();
		delete process.env.HF_MIRROR_BASE;
		delete process.env.WORKER_APP_BASE_URL;
	}
});

test("the mirror workflow publishes what the image leaves out", async () => {
	// The bucket exists to carry the packs the lean image omits, so this job must
	// fetch with the portrait pack on regardless of how the image was built. If it
	// ever inherits PREWARM_BROWSER_AI from the build, the bucket mirrors exactly
	// the files that were already baked and nothing that needed mirroring.
	const workflow = await readFile(
		new URL("../.github/workflows/mirror-models.yml", import.meta.url),
		"utf8",
	);
	assert.match(
		workflow,
		/PREWARM_BROWSER_AI: "1"/,
		"the mirror must fetch the optional packs even when the image skips them",
	);
	assert.ok(
		!/PREWARM_BROWSER_AI: \$\{\{/.test(workflow),
		"and must not take that value from a variable the image build also sets",
	);
	assert.match(
		workflow,
		/group: mirror-models/,
		"two concurrent runs would upload the same objects twice",
	);
});

test("saveAtomically: a short download leaves nothing at the path, and concurrent writers both land whole", async () => {
	const { saveAtomically, sweepStalePartials } = await import("../workers/ai-image-video/src/model-mirror.mjs");
	const { Readable } = await import("node:stream");
	const { readdir } = await import("node:fs/promises");
	const dir = await mkdtemp(join(tmpdir(), "save-atomically-"));
	const dest = join(dir, "weights.bin");

	await assert.rejects(saveAtomically(Readable.from([Buffer.from("abc")]), dest, 10), /wrote 3 bytes, expected 10/);
	assert.deepEqual(await readdir(dir), [], "a failed download leaves no file behind");

	const failing = Readable.from(
		(async function* () {
			yield Buffer.from("abc");
			throw new Error("connection lost");
		})(),
	);
	await assert.rejects(saveAtomically(failing, dest), /connection lost/);
	assert.deepEqual(await readdir(dir), [], "with no known size, a broken stream still never reaches the path");

	const whole = Buffer.alloc(200_000, 7);
	const written = await Promise.all([
		saveAtomically(Readable.from([whole.subarray(0, 100_000), whole.subarray(100_000)]), dest, whole.length),
		saveAtomically(Readable.from([whole]), dest, whole.length),
	]);
	assert.deepEqual(written, [whole.length, whole.length]);
	assert.equal((await readFile(dest)).length, whole.length);
	assert.deepEqual(await readdir(dir), ["weights.bin"]);

	await writeFile(`${dest}.111.partial`, "dead");
	await writeFile(`${dest}.111-4.partial`, "dead too");
	await writeFile(`${dest}.222-1.partial`, "live");
	await writeFile(`${dest}.notes.partial`, "not ours");
	await writeFile(join(dir, "weights.bin2.333.partial"), "another file");
	await sweepStalePartials(dest, (pid: number) => pid === 222);
	assert.deepEqual((await readdir(dir)).sort(), [
		"weights.bin",
		"weights.bin.222-1.partial",
		"weights.bin.notes.partial",
		"weights.bin2.333.partial",
	]);
});

console.log("salad-model-mirror: all assertions passed");
