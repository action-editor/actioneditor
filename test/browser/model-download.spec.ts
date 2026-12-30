/**
 * What is kept of a model's download. An error page of the model's site was stored as the model and
 * called ready, and every question failed until somebody deleted it (found 2026-12-30). The real
 * engine (public/wllama) runs here, over the browser's own storage and a server that answers as
 * such a site does. The app has a check of its own (isGgufCached), by which it asks before a large
 * download: it has to agree with the engine, or gigabytes come without a question.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { specResolve } from "./harness";

const MODEL = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(300_000, 7)]);
const ERROR_PAGE = Buffer.from(`<!doctype html><title>Sorry</title>${"<p>Try later</p>".repeat(20_000)}`);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const send = (res: ServerResponse, status: number, body: Buffer) => res.writeHead(status, { "content-length": body.length }).end(body);

/** What each address answers, by how often it was asked for its file before. */
const MODELS: Record<string, (res: ServerResponse, before: number) => void> = {
	"/gone.gguf": (res) => send(res, 404, ERROR_PAGE),
	"/busy.gguf": (res) => send(res, 429, ERROR_PAGE),
	"/sign-in.gguf": (res) => send(res, 200, ERROR_PAGE),
	"/empty.gguf": (res) => send(res, 200, Buffer.alloc(0)),
	// No length, and a first piece shorter than the four letters a model begins with.
	"/in-pieces.gguf": (res) => {
		res.writeHead(200).write(MODEL.subarray(0, 1));
		setTimeout(() => res.end(MODEL.subarray(1)), 50);
	},
	"/busy-later.gguf": (res, before) => (before ? send(res, 503, ERROR_PAGE) : send(res, 200, MODEL)),
	"/kept-before.gguf": (res) => send(res, 200, MODEL),
};

let server: Server;
let origin = "";

test.beforeAll(async () => {
	const app = await build({
		entryPoints: [path.join(import.meta.dirname, "model-download-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		logLevel: "silent",
		...specResolve(),
	});
	const asked = new Map<string, number>();
	server = createServer((req, res) => {
		const at = new URL(req.url ?? "/", "http://localhost").pathname;
		const js = (body: string | Buffer) => res.writeHead(200, { "content-type": "text/javascript" }).end(body);
		if (at === "/app.js") return js(app.outputFiles[0].text);
		if (at.startsWith("/wllama/")) return js(readFileSync(`public${at}`));
		if (at === "/") {
			const engine = 'import * as engine from "/wllama/wllama.esm.js"; window.engine = engine;';
			return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script src="/app.js"></script><script type="module">${engine}</script>`);
		}
		if (!MODELS[at]) return res.writeHead(500).end();
		const before = asked.get(at) ?? 0;
		if (req.method === "GET") asked.set(at, before + 1);
		return MODELS[at](res, before);
	});
	await new Promise<void>((done) => server.listen(0, "localhost", done));
	origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => new Promise<void>((done) => void server.close(() => done())));
test.beforeEach(async ({ page }) => void (await page.goto(origin)));

interface Loaded {
	app: { isGgufCached: (url: string) => Promise<boolean | null>; describeLoadError: (message: string, label: string) => string };
	engine: { ModelManager: new () => { downloadModel: (url: string) => Promise<unknown>; getModels: () => Promise<Array<{ url: string }>> } };
}

/** Load the model in the app's own worker, as the editor does; what the person then reads. */
const load = (page: Page, model: string) =>
	page.evaluate(async (url) => {
		const worker = new Worker("/wllama/llm-worker.js", { type: "module" });
		const message = await new Promise<string>((done) => {
			worker.onmessage = ({ data }) => {
				if (data.type === "error") done(data.message);
				if (data.type === "init-done") done("it is ready");
			};
			worker.postMessage({ type: "init", modelUrl: url, config: {} });
		});
		worker.terminate();
		return (window as unknown as Loaded).app.describeLoadError(message, "Test model");
	}, origin + model);

/** Download the model with the engine alone: these files begin as a model does, and hold none. */
const download = (page: Page, model: string) =>
	page.evaluate(async (url) => {
		const { engine } = window as unknown as Loaded;
		return new engine.ModelManager().downloadModel(url).then(
			() => "kept",
			(err: Error) => err.message,
		);
	}, origin + model);

/** The files in the engine's folder, and whether the engine and the app take the model to be here. */
const stored = (page: Page, model: string) =>
	page.evaluate(async (url) => {
		const { app, engine } = window as unknown as Loaded;
		const root = await navigator.storage.getDirectory();
		const folder = await root.getDirectoryHandle("cache", { create: true });
		const files: Record<string, string> = {};
		for await (const [name, handle] of (folder as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) {
			const file = await handle.getFile();
			const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
			const short = name.replace(/[0-9a-f]{40}_/, "");
			files[short] = short.startsWith("__metadata__") ? String(JSON.parse(await file.text()).originalSize) : [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
		}
		return { files, engine: (await new engine.ModelManager().getModels()).some((m) => m.url === url), app: await app.isGgufCached(url) };
	}, origin + model);

/** The good model, whole, with its size noted, and here for both. */
const whole = (name: string) => ({ files: { [name]: sha256(MODEL), [`__metadata__${name}`]: String(MODEL.length) }, engine: true, app: true });

for (const [what, model, words] of [
	["an error page", "/gone.gguf", "HOST no longer has the file (error 404). Choose another model."],
	["a page that asks to wait", "/busy.gguf", "HOST cannot send it right now (error 429). Try again in a few minutes."],
	["a sign-in page", "/sign-in.gguf", "HOST sent something else, not the model. If this network asks you to sign in, do that and try again."],
	["an empty answer", "/empty.gguf", "HOST sent something else, not the model. If this network asks you to sign in, do that and try again."],
] as const) {
	test(`${what} is not kept as the model, and the person reads why`, async ({ page }) => {
		expect(await load(page, model)).toBe(`Test model was not downloaded: ${words.replace("HOST", new URL(origin).host)}`);
		expect(await stored(page, model)).toEqual({ files: {}, engine: false, app: false });
	});
}

test("a part of the file does not count as the model", async ({ page }) => {
	// A connection that breaks off is an error of the browser's own. A body that ends early without one is not.
	await page.route("**/part.gguf", (route) => route.fulfill({ status: 200, headers: { "content-length": String(MODEL.length) }, body: MODEL.subarray(0, 100_000) }));
	expect(await load(page, "/part.gguf")).toBe(`Test model was not downloaded: the connection to ${new URL(origin).host} ended too early. Try again.`);
	expect(await stored(page, "/part.gguf")).toMatchObject({ engine: false, app: false });
});

test("a model is kept whole in whatever pieces it comes, also when the server does not say its size", async ({ page }) => {
	expect(await download(page, "/in-pieces.gguf")).toBe("kept");
	expect(await stored(page, "/in-pieces.gguf")).toEqual(whole("in-pieces.gguf"));
});

test("a refused download leaves the copy that is here as it was", async ({ page }) => {
	expect(await download(page, "/busy-later.gguf")).toBe("kept");
	expect(await download(page, "/busy-later.gguf")).toMatch(/^model download: HTTP 503 from /);
	expect(await stored(page, "/busy-later.gguf")).toEqual(whole("busy-later.gguf"));
});

test("an error page that was kept as the model counts for nothing, and the next download takes its place", async ({ page }) => {
	await page.evaluate(
		async ({ url, text }) => {
			const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(url)));
			const name = `${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}_${url.split("/").pop()}`;
			const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("cache", { create: true });
			for (const [file, body] of [[name, text], [`__metadata__${name}`, JSON.stringify({ originalURL: url, originalSize: text.length, etag: "" })]]) {
				const out = await (await folder.getFileHandle(file, { create: true })).createWritable();
				await out.write(body);
				await out.close();
			}
		},
		{ url: `${origin}/kept-before.gguf`, text: ERROR_PAGE.toString() },
	);
	const before = await stored(page, "/kept-before.gguf");
	expect(before).toMatchObject({ files: { "kept-before.gguf": sha256(ERROR_PAGE) }, engine: false, app: false });
	expect(await download(page, "/kept-before.gguf")).toBe("kept");
	expect(await stored(page, "/kept-before.gguf")).toEqual(whole("kept-before.gguf"));
});
