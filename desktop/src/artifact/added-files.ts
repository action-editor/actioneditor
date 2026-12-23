/**
 * Files the shared artifact cannot download, added by the person instead.
 *
 * A Claude artifact shared outside our organization has no network: a fetch to
 * another host fails. The on-device AI (Kokoro voices, Whisper transcription,
 * the vision index) loads its model files from Hugging Face, so in the artifact
 * it stopped at "Failed to fetch". This module catches such a request, lists
 * the file in a small panel with a link that downloads it in the person's own
 * browser, and takes the downloaded file back through a file picker. The file
 * is kept in this browser's Cache Storage under the address that was asked for
 * (Transformers.js's own "transformers-cache" for Hugging Face files, so its
 * cache check finds it next time), and the request that waited goes on with it.
 *
 * Only the browser mode of the artifact uses this (page-bridge.ts: tunnel): the
 * desktop helper fetches files itself.
 */

import { VISION_INDEX_FILES } from "../../../lib/source/vision/shared/models";
import { STANDALONE_DARK as D, STANDALONE_FONT } from "../../../lib/theme/standalone-page";

/** Hosts whose files are worth asking for: model weights and their configs. Other hosts fail as before. */
const ASKABLE_HOSTS = new Set(["huggingface.co", "cdn.jsdelivr.net", "raw.githubusercontent.com", "storage.googleapis.com"]);
/** Transformers.js keeps hub files here under their hub address (lib/browser-ai/model-downloads.ts). */
const HUB_CACHE = "transformers-cache";
const OTHER_CACHE = "ae-added-files";
/** The meaning search model (lib/text-embed/shared/multilingual.ts) and the cache its worker keeps it in (text-embed.worker.ts). */
const MEANING = "Snowflake/snowflake-arctic-embed-m-v2.0";
const MEANING_CACHE = "openreel-browser-ai-v1-text-embed";
/** The Vision Index's files (lib/source/vision/shared/models.ts) and the cache its worker keeps them in (browser-vision-index/index.worker.ts). */
const VISION_CACHE = "openreel-browser-ai-v1-vision-index";
const megabytes = (bytes: number) => (bytes >= 1_000_000 ? `${Math.round(bytes / 1_000_000)} MB` : undefined);
const VISION_FILES = new Map(VISION_INDEX_FILES.map((f) => [f.url, f.bytes]));
/** A Vision Index file's earlier addresses (models.ts `was`): one added under them is the same file. */
const VISION_WAS = new Map(VISION_INDEX_FILES.filter((f) => f.was?.length).map((f) => [f.url, f.was ?? []]));
/** The runtime the on-device models load once their files are in (services/browser-ai/ort-asyncify.ts). */
const RUNTIME = { path: "lib/ort-asyncify/ort-wasm-simd-threaded.asyncify.wasm", size: "24 MB" } as const;

/** Files that always go together: asked for at once, so the person downloads them in one go. */
const HUB = "https://huggingface.co";
const KOKORO = "onnx-community/Kokoro-82M-v1.0-ONNX";
/** A hub file, or with `app` a file the shared copy left out (its address is in ae-bridge/sources.json). */
const TOGETHER: Record<string, { path: string; size?: string; app?: true }[]> = {
	[KOKORO]: [
		{ path: "config.json" },
		{ path: "tokenizer.json" },
		{ path: "tokenizer_config.json" },
		{ path: "onnx/model_quantized.onnx", size: "92 MB" },
	],
	// Voice cloning (public/cfs-web/chatterbox-tts.worker.js): the parts every device loads.
	// The language model's build (q4 here, q4f16 on a GPU with f16) is asked for when it is loaded.
	"onnx-community/chatterbox-ONNX": [
		{ path: "onnx/speech_encoder.onnx", size: "1 MB" },
		{ path: "onnx/speech_encoder.onnx_data", size: "591 MB" },
		{ path: "onnx/embed_tokens.onnx" },
		{ path: "onnx/embed_tokens.onnx_data", size: "62 MB" },
		{ path: "onnx/conditional_decoder.onnx", size: "6 MB" },
		{ path: "onnx/conditional_decoder.onnx_data", size: "534 MB" },
		// The clone engine's own runtime, asked for once the files above load: listed now, so it is one round.
		{ path: "lib/chatterbox/ort-wasm-simd-threaded.asyncify.wasm", size: "24 MB", app: true },
	],
	// Meaning search: the tokenizer is too large to carry (17 MB), and the runtime is asked for
	// when the model loads: listed now, so it is one round.
	[MEANING]: [
		{ path: "tokenizer.json", size: "17 MB" },
		{ path: "onnx/model_quantized.onnx", size: "311 MB" },
		{ ...RUNTIME, app: true },
	],
	"onnx-community/whisper-small_timestamped": [
		{ path: "config.json" },
		{ path: "generation_config.json" },
		{ path: "preprocessor_config.json" },
		{ path: "tokenizer.json" },
		{ path: "tokenizer_config.json" },
	],
};

/** Sizes of hub files asked for on their own (not in TOGETHER), shown under their names. */
const SIZE_OF: Record<string, string> = {
	"onnx-community/chatterbox-ONNX/onnx/language_model_q4.onnx_data": "354 MB",
	"onnx-community/chatterbox-ONNX/onnx/language_model_q4f16.onnx_data": "305 MB",
};

/** What a file the shared copy left out is for, by its folder (shown under its name). */
const WHAT: Record<string, string> = {
	"lib/transformers": "On-device AI runtime",
	"lib/ffmpeg": "FFmpeg",
	"lib/ffmpeg-core": "FFmpeg",
	"lib/mediapipe": "Tracking and background removal",
	"lib/ort-asyncify": "On-device AI runtime",
	"lib/chatterbox": "Voice cloning",
	avatars: "3D avatar",
	"generated/speech-g2p": "Japanese speech",
	"pdfjs-dist/standard_fonts": "PDF font",
};
function whatFor(appPath: string): string | undefined {
	const parts = appPath.split("/");
	return WHAT[parts.slice(0, 2).join("/")] ?? WHAT[parts[0]];
}

/** The address a file is kept under: no query or fragment. */
function keyOf(url: string): string {
	const u = new URL(url);
	return `${u.origin}${u.pathname}`;
}

/** Where a file of that address is kept when nothing of its own keeps it. */
function plainCacheFor(key: string): string {
	return key.startsWith(`${HUB}/`) ? HUB_CACHE : OTHER_CACHE;
}

function cacheFor(key: string): string {
	// Kept once, where the model's own worker looks first: a second copy would be another 330 MB
	// (the meaning model) or 305 MB (the Vision Index).
	if (key.startsWith(`${HUB}/${MEANING}/`)) return MEANING_CACHE;
	if (VISION_FILES.has(key)) return VISION_CACHE;
	return plainCacheFor(key);
}

/** The hub repository an address is in ("owner/name"), or null. */
function hubRepo(key: string): { repo: string; revision: string } | null {
	const m = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/([^/]+)\//.exec(key);
	return m ? { repo: m[1], revision: m[2] } : null;
}

/** Whether a failed request is one to ask the person for. */
export function isAskable(url: string, method: string): boolean {
	if (method !== "GET") return false;
	try {
		const u = new URL(url);
		return u.protocol === "https:" && ASKABLE_HOSTS.has(u.hostname);
	} catch {
		return false;
	}
}

/**
 * Small hub files (configs, tokenizers) the shared copy carries itself (scripts/artifact/build.mjs:
 * hf-files.json). The hub serves a small file inline even with ?download=true, so a browser shows
 * it instead of saving it, and asking the person for it cannot work.
 */
const COPY_BASE = typeof location === "undefined" ? "/" : location.pathname.replace(/[^/]*$/, "");
/** A carried file's place in the copy, or its parts in order for a file over the per-file limit. */
let carriedMap: Promise<Record<string, string | string[]>> | null = null;
function carried(): Promise<Record<string, string | string[]>> {
	if (!carriedMap) {
		carriedMap = fetch(`${COPY_BASE}ae-bridge/hf-files.json`)
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}));
	}
	return carriedMap;
}
async function carriedResponse(key: string): Promise<Response | null> {
	const rel = (await carried())[key];
	if (!rel) return null;
	try {
		let body: Blob;
		if (Array.isArray(rel)) {
			// Model weights carried in parts (build.mjs, 5a): fetched in order and joined.
			const parts: Blob[] = [];
			for (const part of rel) {
				const res = await fetch(`${COPY_BASE}${part}`);
				if (!res.ok) return null;
				parts.push(await res.blob());
			}
			body = new Blob(parts, { type: "application/octet-stream" });
			return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(body.size) } });
		}
		const res = await fetch(`${COPY_BASE}${rel}`);
		if (!res.ok) return null;
		body = await res.blob();
		// A file of a type the artifact does not serve is published as <file>.ae.wasm (build.mjs, 5a).
		const type = key.endsWith(".json") ? "application/json" : rel.endsWith(".ae.wasm") ? "application/octet-stream" : body.type || "application/octet-stream";
		return new Response(body, { status: 200, headers: { "content-type": type, "content-length": String(body.size) } });
	} catch {
		return null;
	}
}

/** Every file of each repository this copy knows (build.mjs, 5a: hf-trees.json), by "owner/name@revision". */
let treesMap: Promise<Record<string, string[]>> | null = null;
function trees(): Promise<Record<string, string[]>> {
	if (!treesMap) {
		treesMap = fetch(`${COPY_BASE}ae-bridge/hf-trees.json`)
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}));
	}
	return treesMap;
}

/**
 * Whether the hub has no such file, by the repository's file list this copy
 * carries. Transformers.js asks for optional files (Chatterbox: onnx/model.onnx)
 * and goes on when the hub says 404; asking the person for one would stall it.
 */
export async function hubFileMissing(url: string): Promise<boolean> {
	const key = keyOf(url);
	const hub = hubRepo(key);
	if (!hub) return false;
	const list = (await trees())[`${hub.repo}@${hub.revision}`];
	if (!list) return false;
	const path = key.slice(`${HUB}/${hub.repo}/resolve/${hub.revision}/`.length);
	return !list.includes(decodeURIComponent(path));
}

/** A file added earlier or carried by this copy, as the response the request expected; null when neither. */
export async function addedResponse(url: string): Promise<Response | null> {
	if (await hubFileMissing(url).catch(() => false)) return new Response("Entry not found", { status: 404, statusText: "Not Found" });
	if (typeof caches === "undefined") return carriedResponse(keyOf(url)).catch(() => null);
	try {
		const key = keyOf(url);
		const carriedHere = await carriedResponse(key);
		if (carriedHere) return carriedHere;
		const own = cacheFor(key);
		const plain = plainCacheFor(key);
		const hit = (await caches.open(own).then((c) => c.match(key))) ?? null;
		if (hit) {
			// A second copy from before the file had a cache of its own: dropped, the first is the one read.
			if (plain !== own) void caches.open(plain).then((c) => c.delete(key)).catch(() => {});
			return hit.clone();
		}
		// Added before the file had a cache of its own: still here, so it is not asked for again.
		const before = plain === own ? null : ((await caches.open(plain).then((c) => c.match(key))) ?? null);
		if (before) return before.clone();
		// Added when the file had another address: the same bytes, so it is not asked for again.
		for (const old of VISION_WAS.get(key) ?? []) {
			for (const name of new Set([own, plainCacheFor(old)])) {
				const earlier = (await caches.open(name).then((c) => c.match(old))) ?? null;
				if (earlier) return earlier.clone();
			}
		}
		return null;
	} catch {
		return null;
	}
}

async function keep(key: string, file: Blob): Promise<Response> {
	const type = file.type || (key.endsWith(".json") ? "application/json" : "application/octet-stream");
	const headers = { "content-type": type, "content-length": String(file.size) };
	await caches.open(cacheFor(key)).then((c) => c.put(key, new Response(file, { status: 200, headers })));
	return new Response(file, { status: 200, headers });
}

/* ------------------------------------------------------------------ */
/* What is waiting                                                     */
/* ------------------------------------------------------------------ */

interface Needed {
	key: string;
	name: string;
	size?: string;
	/** Requests waiting for it; empty for a file listed only because it goes with one. */
	waiters: { ok: (r: Response) => void; no: (e: Error) => void }[];
	/** Its exact size where known: tells two listed files of one name apart. */
	bytes?: number;
	/**
	 * Listed beside others and sure to be asked for when they load (a model's own
	 * runtime): it stays listed once they are in, until it is added or Not now.
	 * Without this the panel closed on the last model file and came back for it later.
	 */
	stays?: true;
}
const needed = new Map<string, Needed>();

/**
 * Lists the file (and the files that go with it) in the panel, and resolves
 * with it once the person adds it. Rejects as a failed fetch when they choose
 * Not now.
 */
export function askForFile(url: string, appPath?: string, signal?: AbortSignal | null): Promise<Response> {
	const key = keyOf(url);
	return new Promise((ok, no) => {
		if (signal?.aborted) {
			no(new DOMException("The operation was aborted.", "AbortError"));
			return;
		}
		const hubAt = hubRepo(key);
		const sized = hubAt ? SIZE_OF[`${hubAt.repo}/${key.slice(`${HUB}/${hubAt.repo}/resolve/${hubAt.revision}/`.length)}`] : undefined;
		const entry = needed.get(key) ?? { key, name: key.split("/").pop() || key, size: appPath ? whatFor(appPath) : sized, waiters: [] };
		const waiter = { ok, no };
		entry.waiters.push(waiter);
		needed.set(key, entry);
		// Cancelled (the model download offer's Cancel): this request stops waiting, and
		// once nothing waits on any listed file the panel closes.
		signal?.addEventListener(
			"abort",
			() => {
				const at = needed.get(key);
				if (at) at.waiters = at.waiters.filter((w) => w !== waiter);
				no(new DOMException("The operation was aborted.", "AbortError"));
				if (![...needed.values()].some((e) => e.waiters.length)) needed.clear();
				render();
			},
			{ once: true },
		);
		const hub = hubRepo(key);
		const together = hub ? TOGETHER[hub.repo] : undefined;
		if (hub && together) {
			void (async () => {
				for (const f of together) {
					const k = f.app ? await leftOutSource(f.path) : `${HUB}/${hub.repo}/resolve/${hub.revision}/${f.path}`;
					if (!k) continue;
					if (needed.has(k)) {
						if (f.size) needed.get(k)!.size = f.size;
						continue;
					}
					if (await addedResponse(k)) continue;
					// Asked for meanwhile (its own request arrived during the check): that
					// entry holds the waiter, and replacing it lost the answer (2026-12-20).
					if (needed.has(k)) {
						if (f.size) needed.get(k)!.size = f.size;
						continue;
					}
					needed.set(k, { key: k, name: f.path.split("/").pop() || f.path, size: f.size, waiters: [], ...(f.app ? { stays: true as const } : {}) });
				}
				render();
			})();
		}
		// The Vision Index loads its nine files one after another: all listed at the first, so it is one round.
		if (VISION_FILES.has(key)) {
			entry.bytes = VISION_FILES.get(key);
			entry.size ??= megabytes(entry.bytes ?? 0);
			void (async () => {
				for (const [k, bytes] of VISION_FILES) {
					if (needed.has(k) || (await addedResponse(k)) || needed.has(k)) continue;
					needed.set(k, { key: k, name: k.split("/").pop() || k, size: megabytes(bytes), bytes, waiters: [] });
				}
				// Its worker loads the runtime after them: listed now, so it is one round.
				const k = await leftOutSource(RUNTIME.path);
				if (k && !needed.has(k) && !(await addedResponse(k)) && !needed.has(k)) {
					needed.set(k, { key: k, name: RUNTIME.path.split("/").pop() || RUNTIME.path, size: RUNTIME.size, waiters: [], stays: true });
				}
				render();
			})();
		}
		render();
	});
}

/** Where a file the shared copy left out downloads from (build.mjs: ae-bridge/sources.json), without query. */
let sourcesMap: Promise<Record<string, string>> | null = null;
async function leftOutSource(appPath: string): Promise<string | null> {
	if (!sourcesMap) {
		sourcesMap = fetch(`${COPY_BASE}ae-bridge/sources.json`)
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}));
	}
	const url = (await sourcesMap)[appPath];
	return url ? keyOf(url) : null;
}

/** The name a browser saved a download under, without the " (1)" it adds to a repeat. */
function plainName(name: string): string {
	return name.replace(/ \(\d+\)(?=(\.[^.]*)?$)/, "");
}

/** Keeps a file as the one a listed entry waits for, and lets the requests waiting for it go on. */
async function fill(entry: Needed, file: File): Promise<boolean> {
	try {
		const res = await keep(entry.key, file);
		needed.delete(entry.key);
		entry.waiters.forEach((w, i) => w.ok(i === 0 ? res : res.clone()));
		return true;
	} catch (err) {
		note = `${file.name} could not be kept in this browser: ${err instanceof Error ? err.message : String(err)}`;
		return false;
	}
}

/** Files picked with "Add downloaded files…": each goes to the listed file of its name. */
async function addFiles(files: FileList): Promise<void> {
	const unmatched: string[] = [];
	const ambiguous: string[] = [];
	note = "";
	for (const file of Array.from(files)) {
		const name = plainName(file.name);
		const entries = [...needed.values()].filter((e) => e.name === name);
		if (!entries.length) unmatched.push(file.name);
		// Two listed files of one name (two models' model_quantized.onnx): the one of exactly this size,
		// and where no size settles it only the row's own Add knows which.
		else if (entries.length > 1) {
			const sized = entries.filter((e) => e.bytes === file.size);
			if (sized.length !== 1) ambiguous.push(name);
			else if (!(await fill(sized[0], file))) break;
		} else if (!(await fill(entries[0], file))) break;
	}
	if (!note) {
		const notes = [];
		if (ambiguous.length) notes.push(`More than one listed file is named ${[...new Set(ambiguous)].join(", ")}: use Add beside the one it is.`);
		if (unmatched.length) notes.push(`Not one of the files listed: ${unmatched.join(", ")}`);
		note = notes.join(" ");
	}
	settle();
}

/** A file picked with a row's own Add, whatever it is named. */
async function addOne(entry: Needed, file: File): Promise<void> {
	note = "";
	await fill(entry, file);
	settle();
}

function settle(): void {
	// Files listed only beside others stay listed while something still waits, and a runtime until it is added.
	if (![...needed.values()].some((e) => e.waiters.length || e.stays)) needed.clear();
	render();
}

function notNow(): void {
	for (const e of needed.values()) for (const w of e.waiters) w.no(new TypeError("Failed to fetch"));
	needed.clear();
	note = "";
	render();
}

/* ------------------------------------------------------------------ */
/* The panel                                                           */
/* ------------------------------------------------------------------ */

let host: HTMLElement | null = null;
let root: ShadowRoot | null = null;
let note = "";

const CSS = `
:host{all:initial}
.card{box-sizing:border-box;position:fixed;right:16px;top:72px;z-index:2147483646;width:min(calc(100vw - 32px),440px);max-height:min(80vh,560px);overflow:auto;
  background:${D.surface};color:${D.text};border:1px solid ${D.border};border-radius:14px;padding:16px;font:14px/1.45 ${STANDALONE_FONT};box-shadow:0 8px 30px rgba(0,0,0,.45)}
h2{font-size:15px;margin:0 0 6px}
p{margin:0 0 10px;color:${D.muted}}
ol{margin:0 0 12px;padding:0;list-style:none;display:grid;grid-template-columns:minmax(0,1fr);gap:6px}
li{min-width:0;display:flex;gap:8px;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid ${D.border};border-radius:10px}
li span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
li small{display:block;color:${D.muted};font-size:12px}
a{color:${D.accent};font-weight:600;text-decoration:none;white-space:nowrap}
a:focus-visible,button:focus-visible{outline:2px solid ${D.accent};outline-offset:2px}
.row{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
button{font:600 14px ${STANDALONE_FONT};min-height:36px;padding:0 14px;border-radius:9px;border:0;background:${D.accent};color:${D.onAccent};cursor:pointer}
button.ghost{background:transparent;color:${D.muted};border:1px solid ${D.borderStrong}}
.note{color:${D.text};font-size:13px}
.acts{display:flex;gap:8px;align-items:center;flex-shrink:0}
button.small{min-height:28px;padding:0 10px;font-size:13px}`;

/** The address that downloads the file in a browser tab. */
function downloadHref(key: string): string {
	return key.startsWith(`${HUB}/`) ? `${key}?download=true` : key;
}

function render(): void {
	if (!needed.size) {
		host?.remove();
		host = null;
		root = null;
		return;
	}
	if (!root) {
		host = document.createElement("action-editor-files");
		// Open, so a browser test can reach its file input.
		root = host.attachShadow({ mode: "open" });
		(document.body || document.documentElement).append(host);
	}
	root.replaceChildren();
	const style = document.createElement("style");
	style.textContent = CSS;
	const card = document.createElement("div");
	card.className = "card";
	card.setAttribute("role", "dialog");
	card.setAttribute("aria-label", "Files Action Editor needs");
	const h = document.createElement("h2");
	h.textContent = needed.size === 1 ? "Action Editor needs a file" : `Action Editor needs ${needed.size} files`;
	const p = document.createElement("p");
	p.textContent =
		"Claude artifacts cannot download from the internet. Download each file in your browser, then add it here. It stays in this browser, so you only do this once.";
	const list = document.createElement("ol");
	for (const e of needed.values()) {
		const li = document.createElement("li");
		const label = document.createElement("span");
		label.textContent = e.name;
		const small = document.createElement("small");
		const u = new URL(e.key);
		// A text file can open as a page instead of downloading (the hub serves small files inline).
		const asPage = /\.(json|txt)$/i.test(e.name) ? `if it opens as a page, save it with ${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘S" : "Ctrl+S"}` : undefined;
		small.textContent = [hubRepo(e.key)?.repo ?? u.hostname, e.size, asPage].filter(Boolean).join(" · ");
		label.append(small);
		const a = document.createElement("a");
		a.href = downloadHref(e.key);
		a.target = "_blank";
		a.rel = "noopener";
		a.textContent = "Download";
		a.setAttribute("aria-label", `Download ${e.name}`);
		const pick = document.createElement("input");
		pick.type = "file";
		pick.hidden = true;
		pick.onchange = () => {
			const f = pick.files?.[0];
			if (f) void addOne(e, f);
		};
		const one = document.createElement("button");
		one.className = "ghost small";
		one.textContent = "Add…";
		one.setAttribute("aria-label", `Add ${e.name}`);
		one.onclick = () => pick.click();
		const actions = document.createElement("div");
		actions.className = "acts";
		actions.append(a, one, pick);
		li.append(label, actions);
		list.append(li);
	}
	const input = document.createElement("input");
	input.type = "file";
	input.multiple = true;
	input.hidden = true;
	input.onchange = () => {
		if (input.files?.length) void addFiles(input.files);
	};
	const row = document.createElement("div");
	row.className = "row";
	const later = document.createElement("button");
	later.className = "ghost";
	later.textContent = "Not now";
	later.onclick = notNow;
	const add = document.createElement("button");
	add.textContent = "Add downloaded files…";
	add.onclick = () => input.click();
	row.append(later, add);
	card.append(h, p, list);
	if (note) {
		const n = document.createElement("p");
		n.className = "note";
		n.setAttribute("role", "status");
		n.textContent = note;
		card.append(n);
	}
	card.append(row, input);
	root.append(style, card);
}
