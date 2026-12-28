/**
 * "Your own models" (Settings → AI Models): what a pasted link or a chosen
 * file is, before anything large is downloaded or copied.
 *
 * A Hugging Face page is asked for its list of files and its facts, a direct
 * link for its size and the first half megabyte of the file, where a GGUF says
 * what it is (lib/llm/backends/gguf-header.ts). All of it is asked by this
 * browser: our server reads nothing on the web for a person. A page that wants
 * a sign-in stays closed to us, and the way around it is said: download the
 * file there yourself, then choose it here.
 *
 * `OwnModelError.code` is what stands in the way, in one word; the card
 * (packages/actioneditor-editor/components/browser-ai/OwnModels.tsx) has the
 * sentence for each in the reader's language.
 */

import { type GgufFacts, ggufFacts, ggufKind, quantFromName, readGgufHeader } from "../llm/backends/gguf-header";
import { MODEL_CATALOG } from "../llm/backends/model-catalog";
import { DIRECTOR_CONTEXT, type OwnModel, ownContextSize, ownFileUrl, ownModelId } from "../llm/backends/own-models";
import { ggufFileUrls } from "./model-storage";
import { GB, MB } from "./types";

export type OwnModelProblem =
	/** The text is no address. */
	| "notALink"
	| "notFound"
	/** The page wants a sign-in or its terms accepted, or there is no such page: Hugging Face says the same for both. */
	| "private"
	/** A Hugging Face page without a GGUF file. `pages` may name some that have the same model as one. */
	| "noGguf"
	| "notGguf"
	/** Half of a picture model, an adapter, a word list. */
	| "part"
	/** Made for searching or sound: it never writes. */
	| "other"
	/** The site does not let another page read the file, or does not say how large it is. */
	| "blocked"
	| "offline"
	/** Some files of a split model are missing. */
	| "missingParts"
	/** More than the engine can hold without a graphics card. */
	| "tooBig"
	/** The very file is in the app's own list. */
	| "known";

export class OwnModelError extends Error {
	override readonly name = "OwnModelError";
	constructor(
		readonly code: OwnModelProblem,
		readonly detail: { label?: string; parts?: number; limitBytes?: number; pages?: string[] } = {},
	) {
		super(`own model: ${code}`);
	}
}

/** One file (or one split into parts) of what was found. */
export interface OwnModelVersion {
	/** What the engine loads: the first part of a split model stands for all of them. */
	url: string;
	fileName: string;
	bytes: number;
	quant: string | null;
	parts: number;
}

export interface FoundModel {
	source: "link" | "file";
	label: string;
	pageUrl: string | null;
	license: string | null;
	family: string | null;
	contextMax: number | null;
	billions: number | null;
	chat: boolean | null;
	/** Smallest first; one for a direct link or a file. */
	versions: OwnModelVersion[];
	/** The one to start with, an index into `versions`. */
	suggested: number;
	/** The person's own files, in the order of their parts, when they chose some. */
	files: File[] | null;
}

// ── What was pasted ──────────────────────────────────────────────────────────

export type OwnModelAddress =
	| { kind: "huggingface"; repo: string; revision: string; path: string | null; quant: string | null }
	| { kind: "link"; url: string };

const REPO_PART = "[A-Za-z0-9][A-Za-z0-9._-]*";
/** `owner/model`, or with the version after a colon, as Hugging Face's own "Use this model" writes it. */
const PLAIN_REPO = new RegExp(`^(${REPO_PART}/${REPO_PART})(?::([A-Za-z0-9_-]+))?$`);
const HUGGING_FACE = /^(?:www\.)?(?:huggingface\.co|hf\.co)$/i;
/** Pages of the site that are not a model's. */
const NOT_A_MODEL = new Set(["datasets", "spaces", "models", "docs", "blog", "papers", "collections", "api", "settings", "tasks"]);

/** Read what a person pasted; null when it is no address at all. */
export function parseOwnModelAddress(input: string): OwnModelAddress | null {
	const text = input.trim();
	if (!text || /\s/.test(text)) return null;
	const plain = PLAIN_REPO.exec(text);
	if (plain && !/^(?:www\.)?(?:huggingface\.co|hf\.co)\//i.test(text) && !/\.gguf$/i.test(text)) {
		return { kind: "huggingface", repo: plain[1], revision: "main", path: null, quant: plain[2] ?? null };
	}
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
	} catch {
		return null;
	}
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (url.protocol === "http:" && !local) url.protocol = "https:";
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (!local && !url.hostname.includes(".")) return null;
	if (HUGGING_FACE.test(url.hostname)) {
		const [owner, name, view, revision, ...path] = url.pathname.split("/").filter(Boolean).map(decodePart);
		if (!owner || !name || NOT_A_MODEL.has(owner)) return null;
		const [repo, quant] = PLAIN_REPO.exec(`${owner}/${name}`)?.slice(1) ?? [];
		if (!repo) return null;
		const file = (view === "blob" || view === "resolve") && path.length > 0 ? path.join("/") : null;
		return {
			kind: "huggingface",
			repo,
			revision: revision && (view === "tree" || file) ? revision : "main",
			path: file,
			quant: quant ?? null,
		};
	}
	return { kind: "link", url: storableLink(url) };
}

function decodePart(part: string): string {
	try {
		return decodeURIComponent(part);
	} catch {
		return part;
	}
}

/**
 * The link as the engine can keep it: it stores a download under the last part
 * of its address, which has to be a short `….gguf`. A link that ends in
 * anything else gets such a name after a `#`, which no server ever sees.
 */
function storableLink(url: URL): string {
	url.hash = "";
	const last = url.href.split("/").pop() ?? "";
	if (/^[A-Za-z0-9._%-]{1,140}\.gguf$/i.test(last) || /-\d{5}-of-\d{5}\.gguf(?:\?.*)?$/.test(last)) return url.href;
	const name = decodePart(url.pathname.split("/").pop() ?? "").replace(/\.gguf$/i, "");
	return `${url.href}#/${name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 100) || "model"}.gguf`;
}

// ── Asking the web ───────────────────────────────────────────────────────────

export interface CheckDeps {
	fetch: typeof fetch;
	online: () => boolean;
}

const defaultDeps: CheckDeps = {
	fetch: (input, init) => fetch(input, init),
	online: () => typeof navigator === "undefined" || navigator.onLine !== false,
};

/** Nothing about the person or the page goes along. */
const PLAIN_REQUEST: RequestInit = { credentials: "omit", referrerPolicy: "no-referrer" };

async function ask(url: string, init: RequestInit, deps: CheckDeps): Promise<Response> {
	let res: Response;
	try {
		res = await deps.fetch(url, { ...PLAIN_REQUEST, ...init });
	} catch (err) {
		if (init.signal?.aborted) throw new Error("Stopped");
		// A browser says no more than "failed" for a site that keeps other pages out.
		throw new OwnModelError(deps.online() ? "blocked" : "offline", { label: err instanceof Error ? err.message : undefined });
	}
	if (res.status === 401 || res.status === 403) throw new OwnModelError("private");
	if (res.status === 404 || res.status === 410) throw new OwnModelError("notFound");
	return res;
}

/** How much of a file's front is read: every fact but the tokenizer's words comes in the first few kilobytes. */
const FRONT_BYTES = 512 * 1024;

/** The first bytes of a link, and the whole file's size when the site says it. */
async function readFront(url: string, deps: CheckDeps, signal?: AbortSignal, want = FRONT_BYTES): Promise<{ bytes: Uint8Array; size: number | null }> {
	const stop = new AbortController();
	const onAbort = () => stop.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const res = await ask(url, { headers: { Range: `bytes=0-${want - 1}` }, signal: stop.signal }, deps);
		if (!res.ok || !res.body) throw new OwnModelError("blocked");
		const total = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1];
		const size = total ? Number(total) : res.status === 200 ? sizeFrom(res) : null;
		// A site that ignores the range sends the whole model: take the front and hang up.
		const bytes = new Uint8Array(want);
		let have = 0;
		const reader = res.body.getReader();
		while (have < want) {
			const { value, done } = await reader.read();
			if (done) break;
			const piece = value.subarray(0, want - have);
			bytes.set(piece, have);
			have += piece.length;
		}
		stop.abort();
		return { bytes: bytes.subarray(0, have), size };
	} catch (err) {
		if (signal?.aborted) throw new Error("Stopped");
		if (err instanceof OwnModelError) throw err;
		throw new OwnModelError("blocked");
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

function sizeFrom(res: Response): number | null {
	const n = Number(res.headers.get("content-length"));
	return Number.isFinite(n) && n > 0 ? n : null;
}

/** The facts in a file's front, or the reason it is no model to add. */
function factsOf(front: Uint8Array): GgufFacts {
	const header = readGgufHeader(front);
	if (!header) throw new OwnModelError("notGguf");
	const facts = ggufFacts(header);
	refuseKind(facts);
	return facts;
}

function refuseKind(facts: Pick<GgufFacts, "family" | "type">): void {
	const kind = ggufKind(facts);
	if (kind === "part") throw new OwnModelError("part");
	if (kind === "other") throw new OwnModelError("other");
}

// ── Hugging Face ─────────────────────────────────────────────────────────────

const HF = "https://huggingface.co";

interface HfModel {
	gated?: boolean | string;
	private?: boolean;
	tags?: string[];
	cardData?: { license?: string; license_name?: string } | null;
	gguf?: { total?: number; architecture?: string; context_length?: number; chat_template?: string } | null;
}

interface HfFile {
	type?: string;
	path?: string;
	size?: number;
}

/** GGUF files beside the model that are not one: the picture half, the table a quantiser used. */
const NOT_THE_MODEL = /mmproj|imatrix/i;
const PART_NAME = /-(\d{5})-of-(\d{5})\.gguf$/i;

/** The files of a repository as versions to choose from: parts joined, the wrong ones left out, smallest first. */
export function versionsFrom(repo: string, revision: string, files: readonly HfFile[]): OwnModelVersion[] {
	const address = (path: string) => `${HF}/${repo}/resolve/${encodeURIComponent(revision)}/${path.split("/").map(encodeURIComponent).join("/")}`;
	const sizes = new Map<string, number>();
	for (const f of files) {
		if (f.path && /\.gguf$/i.test(f.path) && !NOT_THE_MODEL.test(f.path)) sizes.set(f.path, f.size ?? 0);
	}
	const out: OwnModelVersion[] = [];
	for (const [path, size] of sizes) {
		const part = PART_NAME.exec(path);
		if (part && Number(part[1]) !== 1) continue;
		const all = ggufFileUrls(path);
		// A split model with a part missing cannot be loaded from here.
		if (!all.every((p) => sizes.has(p))) continue;
		const bytes = all.length > 1 ? all.reduce((sum, p) => sum + (sizes.get(p) ?? 0), 0) : size;
		if (bytes <= 0) continue;
		const fileName = path.split("/").pop() ?? path;
		out.push({ url: address(path), fileName, bytes, quant: quantFromName(fileName) ?? quantFromName(`${path.split("/").at(-2) ?? ""}.gguf`), parts: all.length });
	}
	return out.sort((a, b) => a.bytes - b.bytes);
}

/** The packings that keep a model's sense at about half a byte a weight, best first. */
const GOOD_QUANTS = ["Q4_K_M", "UD-Q4_K_M", "UD-Q4_K_XL", "Q4_K_S", "Q4_K_L", "IQ4_XS", "Q4_0", "Q5_K_M", "Q5_K_S", "Q6_K", "Q8_0"];

/** The version to offer first: the one asked for, else the usual middle ground. */
export function suggestVersion(versions: readonly OwnModelVersion[], wanted: { path?: string | null; quant?: string | null }): number {
	if (wanted.path) {
		const name = wanted.path.split("/").pop();
		const at = versions.findIndex((v) => v.fileName === name);
		if (at !== -1) return at;
	}
	if (wanted.quant) {
		const at = versions.findIndex((v) => v.quant === wanted.quant?.toUpperCase());
		if (at !== -1) return at;
	}
	for (const quant of GOOD_QUANTS) {
		const at = versions.findIndex((v) => v.quant === quant);
		if (at !== -1) return at;
	}
	return 0;
}

/** "Qwen3-4B-Instruct-GGUF" → "Qwen3 4B Instruct". */
export function labelFromName(name: string): string {
	return (
		name
			.replace(/\.gguf$/i, "")
			.replace(/-\d{5}-of-\d{5}$/, "")
			.replace(/[-_. ]+(?:gguf|i1)(?=$|[-_. ])/gi, "")
			.replace(/[-_]+/g, " ")
			.trim()
			.slice(0, 60) || name.slice(0, 60)
	);
}

/** Pages with GGUF files of a model whose own page has none, most downloaded first. */
async function ggufPagesFor(repo: string, deps: CheckDeps, signal?: AbortSignal): Promise<string[]> {
	try {
		const filter = encodeURIComponent(`gguf,base_model:quantized:${repo}`);
		const res = await ask(`${HF}/api/models?filter=${filter}&sort=downloads&direction=-1&limit=4`, { signal }, deps);
		const list = (await res.json()) as Array<{ id?: unknown; private?: boolean }>;
		return list.map((m) => m.id).filter((id): id is string => typeof id === "string" && PLAIN_REPO.test(id));
	} catch {
		return [];
	}
}

/** The license a file states itself, for a page that has none. Whatever else is wrong with the file is said before its download. */
async function licenseInside(url: string, deps: CheckDeps, signal?: AbortSignal): Promise<string | null> {
	try {
		return factsOf((await readFront(url, deps, signal)).bytes).license;
	} catch (err) {
		if (signal?.aborted) throw err;
		return null;
	}
}

async function findOnHuggingFace(address: Extract<OwnModelAddress, { kind: "huggingface" }>, deps: CheckDeps, signal?: AbortSignal): Promise<FoundModel> {
	const { repo, revision } = address;
	const at = revision === "main" ? "" : `/revision/${encodeURIComponent(revision)}`;
	const [info, tree] = await Promise.all([
		ask(`${HF}/api/models/${repo}${at}`, { signal }, deps).then((r) => (r.ok ? (r.json() as Promise<HfModel>) : null)),
		ask(`${HF}/api/models/${repo}/tree/${encodeURIComponent(revision)}?recursive=true`, { signal }, deps).then((r) => (r.ok ? (r.json() as Promise<HfFile[]>) : null)),
	]);
	if (!info || !Array.isArray(tree)) throw new OwnModelError("notFound");
	const versions = versionsFrom(repo, revision, tree);
	if (versions.length === 0) throw new OwnModelError("noGguf", { pages: await ggufPagesFor(repo, deps, signal) });
	// Its page is open and its files are not: the person accepts its terms there and brings the file.
	if (info.private || info.gated) throw new OwnModelError("private");
	const family = info.gguf?.architecture ?? null;
	refuseKind({ family, type: null });
	const suggested = suggestVersion(versions, address);
	const license = info.cardData?.license_name ?? info.cardData?.license ?? info.tags?.find((t) => t.startsWith("license:"))?.slice(8);
	return {
		source: "link",
		label: labelFromName(repo.split("/")[1]),
		pageUrl: `${HF}/${repo}`,
		license: typeof license === "string" && license !== "unknown" ? license : await licenseInside(versions[suggested].url, deps, signal),
		family,
		contextMax: info.gguf?.context_length ?? null,
		billions: info.gguf?.total ? info.gguf.total / 1e9 : null,
		chat: info.gguf ? !!info.gguf.chat_template : null,
		versions,
		suggested,
		files: null,
	};
}

// ── A direct link ────────────────────────────────────────────────────────────

/** Bytes a weight takes in a packing: 0.6 for Q4, 1.1 for Q8. */
function bytesPerWeight(quant: string | null): number {
	if (!quant) return 0.6;
	if (/F32/.test(quant)) return 4;
	if (/F16/.test(quant)) return 2;
	const bits = Number(/(\d)/.exec(quant)?.[1] ?? 4);
	return (bits + 0.8) / 8;
}

/** Parameters in billions: as the file says, else worked out from its size. */
function billionsFor(facts: { billions: number | null }, bytes: number, quant: string | null): number {
	return facts.billions ?? bytes / bytesPerWeight(quant) / 1e9;
}

/**
 * How large one file is. The engine asks for every part's head before it
 * downloads and gives up when the site lets no answer through, so the same is
 * tried here. An answer that says no (a signed link is made for reading only)
 * does not stop the engine; the size then comes from the file's own first bytes.
 */
async function sizeOfPart(url: string, known: number | null, deps: CheckDeps, signal?: AbortSignal): Promise<number | null> {
	let head: Response;
	try {
		head = await deps.fetch(url, { ...PLAIN_REQUEST, method: "HEAD", signal });
	} catch {
		if (signal?.aborted) throw new Error("Stopped");
		throw new OwnModelError(deps.online() ? "blocked" : "offline");
	}
	return (head.ok ? sizeFrom(head) : null) ?? known ?? (await readFront(url, deps, signal, 1024)).size;
}

async function findAtLink(url: string, deps: CheckDeps, signal?: AbortSignal): Promise<FoundModel> {
	const parts = ggufFileUrls(url);
	const front = await readFront(url, deps, signal);
	const facts = factsOf(front.bytes);
	const sizes = await Promise.all(parts.map((part, i) => sizeOfPart(part, i === 0 ? front.size : null, deps, signal)));
	// The size is what the person agrees to, and the engine needs it to know a finished download.
	if (sizes.some((n) => !n)) throw new OwnModelError("blocked");
	const bytes = sizes.reduce<number>((sum, n) => sum + (n ?? 0), 0);
	const address = new URL(url);
	const fileName = decodePart((address.hash ? address.hash.slice(2) : address.pathname.split("/").pop()) ?? "model.gguf");
	const quant = facts.quant ?? quantFromName(fileName);
	return {
		source: "link",
		label: labelFromName(facts.name ?? fileName),
		pageUrl: null,
		license: facts.license,
		family: facts.family,
		contextMax: facts.contextMax,
		billions: billionsFor(facts, bytes, quant),
		chat: facts.chat,
		versions: [{ url, fileName, bytes, quant, parts: parts.length }],
		suggested: 0,
		files: null,
	};
}

// ── Files from the computer ──────────────────────────────────────────────────

/** Read this much of a chosen file: past the tokenizer's words, where the chat wording and the tensor list are. */
const LOCAL_FRONT_BYTES = 48 * MB;

/** The chosen files in the order of their parts, or the reason they are not one whole model. */
export function orderParts<T extends { name: string }>(files: readonly T[]): T[] {
	const models = files.filter((f) => /\.gguf$/i.test(f.name));
	if (models.length === 0) throw new OwnModelError("notGguf");
	const first = models.map((f) => PART_NAME.exec(f.name)).find(Boolean);
	if (!first) return [models[0]];
	const total = Number(first[2]);
	const base = models.find((f) => PART_NAME.test(f.name))?.name.replace(PART_NAME, "");
	const byNumber = new Map(models.filter((f) => f.name.replace(PART_NAME, "") === base).map((f) => [Number(PART_NAME.exec(f.name)?.[1]), f]));
	const ordered = Array.from({ length: total }, (_, i) => byNumber.get(i + 1));
	if (ordered.some((f) => !f)) throw new OwnModelError("missingParts", { parts: total });
	return ordered as T[];
}

/** What the person chose from their computer. Nothing is copied yet (own-model-file.ts does that). */
export async function findOwnFile(chosen: readonly File[]): Promise<FoundModel> {
	const files = orderParts(chosen);
	const front = new Uint8Array(await files[0].slice(0, LOCAL_FRONT_BYTES).arrayBuffer());
	const facts = factsOf(front);
	const parts = Number(readGgufHeader(front)?.values.get("split.count") ?? 0);
	if (parts > 1 && files.length !== parts) throw new OwnModelError("missingParts", { parts });
	const bytes = files.reduce((sum, f) => sum + f.size, 0);
	const quant = facts.quant ?? quantFromName(files[0].name);
	// The same file chosen again is the same model: what named it finds it back.
	const id = ownModelId(`${files[0].name}|${bytes}`);
	return {
		source: "file",
		label: labelFromName(facts.name ?? files[0].name),
		pageUrl: null,
		license: facts.license,
		family: facts.family,
		contextMax: facts.contextMax,
		// A split model lists only its first part's weights there.
		billions: billionsFor(files.length > 1 ? { billions: null } : facts, bytes, quant),
		chat: facts.chat,
		versions: [{ url: ownFileUrl(id, files[0].name), fileName: files[0].name, bytes, quant, parts: files.length }],
		suggested: 0,
		files,
	};
}

// ── Together ─────────────────────────────────────────────────────────────────

/** What is at a pasted address. Throws `OwnModelError` with the reason when it is nothing to add. */
export async function findOwnModel(input: string, opts: { signal?: AbortSignal; deps?: Partial<CheckDeps> } = {}): Promise<FoundModel> {
	const deps = { ...defaultDeps, ...opts.deps };
	const address = parseOwnModelAddress(input);
	if (!address) throw new OwnModelError("notALink");
	return address.kind === "huggingface" ? findOnHuggingFace(address, deps, opts.signal) : findAtLink(address.url, deps, opts.signal);
}

/**
 * The last look before the download of a Hugging Face file: the page's facts
 * are about one of its files, and this is about the one that was chosen.
 */
export async function lookInsideVersion(found: FoundModel, version: OwnModelVersion, opts: { signal?: AbortSignal; deps?: Partial<CheckDeps> } = {}): Promise<FoundModel> {
	if (found.source === "file" || !version.url.startsWith(`${HF}/`)) return found;
	const facts = factsOf((await readFront(version.url, { ...defaultDeps, ...opts.deps }, opts.signal)).bytes);
	return { ...found, family: facts.family ?? found.family, contextMax: facts.contextMax ?? found.contextMax, billions: found.billions ?? facts.billions, license: found.license ?? facts.license };
}

/** What this computer can do, as far as adding a model goes. */
export interface OwnModelDevice {
	/** The engine runs models on the graphics card here (WebGPU and the two WebAssembly features it needs). */
	gpu: boolean;
	/** Memory the browser may use for models; null when it is not known. */
	memoryBytes: number | null;
	/** Storage left for this site; null when the browser does not say. */
	freeBytes: number | null;
}

/** Without a graphics card everything sits in the engine's own 4 GB, the text it reads included. */
export const CPU_MODEL_LIMIT = 3 * GB;

export type OwnModelWarning = "unknownFamily" | "memory" | "room" | "small" | "base" | "readsLittle" | "slow" | "nonCommercial";

/** "cc-by-nc-4.0", "mrl", "…-research-license", "…-non-commercial-license": what is made here is mostly meant to sell something. */
const NOT_FOR_BUSINESS = /(?:^|[^a-z])(?:nc|mrl|mnpl)(?:[^a-z]|$)|non-?commercial|research/i;

/** Refuse the version when it can never load here or is in the app's list already. */
export function refuseVersion(version: OwnModelVersion, device: OwnModelDevice): void {
	const known = MODEL_CATALOG.find((m) => m.ggufUrl === version.url && !m.workerOnly);
	if (known) throw new OwnModelError("known", { label: known.label });
	if (!device.gpu && version.bytes > CPU_MODEL_LIMIT) throw new OwnModelError("tooBig", { limitBytes: CPU_MODEL_LIMIT });
}

/** What to say before the person goes on; none of it stops them. */
export function warningsFor(found: FoundModel, version: OwnModelVersion, device: OwnModelDevice): OwnModelWarning[] {
	const out: OwnModelWarning[] = [];
	const billions = billionsFor(found, version.bytes, version.quant);
	if (ggufKind({ family: found.family, type: null }) === "unknown") out.push("unknownFamily");
	if (device.memoryBytes !== null && memoryFor(found, version) > device.memoryBytes) out.push("memory");
	// A file is copied into the browser's own storage, a download is written there.
	if (device.freeBytes !== null && version.bytes * 1.05 > device.freeBytes) out.push("room");
	if (billions < 2.5) out.push("small");
	if (found.chat === false) out.push("base");
	if (found.contextMax !== null && ownContextSize(found.contextMax) < DIRECTOR_CONTEXT) out.push("readsLittle");
	if (!device.gpu) out.push("slow");
	if (found.license && NOT_FOR_BUSINESS.test(found.license)) out.push("nonCommercial");
	return out;
}

/** Bytes the model holds while it runs: its weights, what it is reading, and the engine (model-sizes.ts counts the same way). */
export function memoryFor(found: FoundModel, version: OwnModelVersion): number {
	const billions = billionsFor(found, version.bytes, version.quant);
	return version.bytes + billions * 24 * 1024 * ownContextSize(found.contextMax) + 256 * MB;
}

/** The record to keep for a version (own-models.ts), not tested yet. */
export function toOwnModel(found: FoundModel, version: OwnModelVersion, opts: { now: number; taken?: readonly string[] }): OwnModel {
	const label = opts.taken?.includes(found.label) && version.quant ? `${found.label} ${version.quant}` : found.label;
	return {
		id: found.source === "file" ? (/\/(own-[a-z0-9]+)\//.exec(version.url)?.[1] ?? ownModelId(version.url)) : ownModelId(version.url),
		label,
		source: found.source,
		url: version.url,
		pageUrl: found.pageUrl,
		bytes: version.bytes,
		contextMax: found.contextMax,
		family: found.family,
		billions: billionsFor(found, version.bytes, version.quant),
		quant: version.quant,
		license: found.license,
		addedAt: opts.now,
		test: null,
		allow: [],
	};
}
