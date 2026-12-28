/**
 * Models a person added themselves (Settings → AI Models → "Your own
 * models"): a GGUF file from a Hugging Face page, a direct link, or a file on
 * their computer.
 *
 * The list is kept in this browser (localStorage), as the files are: another
 * computer has neither, so the account is told nothing about them beyond the
 * id a saved choice names. model-catalog.ts reads the list, which makes an own
 * model a `ModelEntry` like any other to the pickers, the loader and the size
 * checks. Where there is no list (our server, another computer) an own id
 * resolves to nothing and the task's default model is used.
 *
 * Which jobs an own model is offered for comes from its quality test
 * (lib/browser-ai/own-model-test.ts) and not from its size, and the person may
 * switch a job on that went badly there (`allow`). One that was never tested
 * goes by the size rule the built-in models go by, and by how much it reads.
 *
 * Pure apart from localStorage, and safe to import where there is none.
 */

import type { ModelEntry } from "./model-catalog";

/** What the quality test tries, one short piece of the real work each. */
export const OWN_MODEL_JOBS = ["director", "clips", "posts", "drawing"] as const;
export type OwnModelJob = (typeof OWN_MODEL_JOBS)[number];

/** Raised when the test changes so much that an older result says nothing any more. */
export const OWN_MODEL_TEST_VERSION = 1;

/** What went wrong in a job of the test, the first thing seen. */
export const OWN_MODEL_MISSES = [
	/** Nothing that can be used came back. */
	"noAnswer",
	/** The answer took longer than anyone waits for one. */
	"slow",
	/** Director: read a request the wrong way. */
	"misread",
	/** Director: chose another edit, another clip or other words than the ones asked for. */
	"wrongEdit",
	/** Director: went on after the work was done. */
	"repeats",
	/** Director: a request does not fit into what it can read at once (`DIRECTOR_CONTEXT`). */
	"readsLittle",
	/** Clips: found none in a talk that has two. */
	"noClips",
	/** Clips: took the greeting, an interruption or the goodbye for a good moment. */
	"smallTalk",
	/** Posts: wrote in another language than the video's. */
	"language",
	/** Posts: left notes to itself in the post. */
	"chatter",
	/** Posts: gave a number nobody said. */
	"invented",
	/** Drawing: nothing that can be shown. */
	"noDrawing",
] as const;
export type OwnModelMiss = (typeof OWN_MODEL_MISSES)[number];

export interface OwnModelTest {
	v: number;
	/** When it ran, epoch ms. */
	at: number;
	/** Whether it did each job well enough to be offered for it. */
	jobs: Record<OwnModelJob, boolean>;
	/** The reason for each job it did not. */
	why: Partial<Record<OwnModelJob, OwnModelMiss>>;
	/** Tokens a second on this computer, reading the prompt and writing the answer. */
	readPerSec: number | null;
	writePerSec: number | null;
}

export interface OwnModel {
	/** `own-…`, the same again for the same link or file. */
	id: string;
	label: string;
	source: "link" | "file";
	/** What the engine loads: the link, or the made-up address a copied file is stored under (`ownFileUrl`). */
	url: string;
	/** The page a person can read about it on, when there is one. */
	pageUrl: string | null;
	/** All parts together. */
	bytes: number;
	/** The most the model was made to read at once, in tokens; null when its file does not say. */
	contextMax: number | null;
	/** The kind of model in llama.cpp's words ("llama", "qwen3", "gemma4"). */
	family: string | null;
	/** Parameters in billions. */
	billions: number;
	/** How the numbers are packed: "Q4_K_M". */
	quant: string | null;
	license: string | null;
	addedAt: number;
	test: OwnModelTest | null;
	/** Jobs the person switched on although the test went badly there: their word counts. */
	allow: OwnModelJob[];
}

const STORAGE_KEY = "ec.ownModels";
/** More than anyone's disk holds of these, and small enough to read on every render. */
const MAX_OWN_MODELS = 40;

const OWN_ID = /^own-[a-z0-9]{1,16}$/;

/** Whether an id names an own model, known in this browser or not. (Two signatures: a text that is none stays a text to TypeScript.) */
export function isOwnModelId(id: string): boolean;
export function isOwnModelId(id: unknown): id is string;
export function isOwnModelId(id: unknown): boolean {
	return typeof id === "string" && OWN_ID.test(id);
}

/** A short id that is the same again for the same `seed` (a link, or a file's name and size). */
export function ownModelId(seed: string): string {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < seed.length; i++) {
		const c = seed.charCodeAt(i);
		a = Math.imul(a ^ c, 2654435761);
		b = Math.imul(b ^ c, 1597334677);
	}
	a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
	b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
	return `own-${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

/**
 * Where a file from the person's own disk is stored in the engine's cache. The
 * cache is keyed by address, so the copy gets one that can never exist on the
 * network (`.invalid` is reserved for that): with the copy gone there is
 * nothing to download, and the person is asked for the file again.
 */
const OWN_FILE_HOST = "https://own-model.invalid/";

export function ownFileUrl(id: string, fileName: string): string {
	const clean = fileName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
	return `${OWN_FILE_HOST}${id}/${/\.gguf$/i.test(clean) ? clean.replace(/\.gguf$/i, ".gguf") : `${clean || "model"}.gguf`}`;
}

export function isOwnFileUrl(url: string | null | undefined): boolean {
	return typeof url === "string" && url.startsWith(OWN_FILE_HOST);
}

// ── The list ─────────────────────────────────────────────────────────────────

const NONE: readonly OwnModel[] = [];
let cachedRaw: string | null = null;
let cached: readonly OwnModel[] = NONE;
let cachedEntries: readonly ModelEntry[] = [];
const listeners = new Set<() => void>();

function storage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		// A page that may not keep anything (a blocked frame) throws on the read itself.
		return null;
	}
}

const text = (value: unknown, max: number): string | null =>
	typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
const positive = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

function readTest(raw: unknown): OwnModelTest | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (r.v !== OWN_MODEL_TEST_VERSION || !r.jobs || typeof r.jobs !== "object") return null;
	const jobs = r.jobs as Record<string, unknown>;
	const reasons = (r.why && typeof r.why === "object" ? r.why : {}) as Record<string, unknown>;
	const why: OwnModelTest["why"] = {};
	for (const job of OWN_MODEL_JOBS) {
		const miss = OWN_MODEL_MISSES.find((m) => m === reasons[job]);
		if (miss && jobs[job] !== true) why[job] = miss;
	}
	return {
		v: OWN_MODEL_TEST_VERSION,
		at: positive(r.at) ?? 0,
		jobs: Object.fromEntries(OWN_MODEL_JOBS.map((job) => [job, jobs[job] === true])) as Record<OwnModelJob, boolean>,
		why,
		readPerSec: positive(r.readPerSec),
		writePerSec: positive(r.writePerSec),
	};
}

/** A stored model, or null when it is not one: the list is a file a person can edit. */
function readModel(raw: unknown): OwnModel | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const url = text(r.url, 2000);
	const bytes = positive(r.bytes);
	if (!isOwnModelId(r.id) || !url || !bytes || !/^https?:\/\//i.test(url)) return null;
	const page = text(r.pageUrl, 2000);
	return {
		id: r.id,
		label: text(r.label, 80) ?? r.id,
		source: isOwnFileUrl(url) ? "file" : "link",
		url,
		pageUrl: page && /^https?:\/\//i.test(page) ? page : null,
		bytes,
		contextMax: positive(r.contextMax),
		family: text(r.family, 40),
		billions: positive(r.billions) ?? 0,
		quant: text(r.quant, 24),
		license: text(r.license, 60),
		addedAt: positive(r.addedAt) ?? 0,
		test: readTest(r.test),
		allow: OWN_MODEL_JOBS.filter((job) => Array.isArray(r.allow) && r.allow.includes(job)),
	};
}

/** Every own model of this browser, oldest first. The same array until the list changes. */
export function listOwnModels(): readonly OwnModel[] {
	let raw: string | null = null;
	try {
		raw = storage()?.getItem(STORAGE_KEY) ?? null;
	} catch {
		raw = null;
	}
	if (raw === cachedRaw) return cached;
	cachedRaw = raw;
	let models: OwnModel[] = [];
	try {
		const parsed = raw ? (JSON.parse(raw) as unknown) : null;
		if (Array.isArray(parsed)) {
			const seen = new Set<string>();
			models = parsed
				.map(readModel)
				.filter((m): m is OwnModel => !!m && !seen.has(m.id) && !!seen.add(m.id))
				.slice(0, MAX_OWN_MODELS);
		}
	} catch {
		models = [];
	}
	cached = models.length ? models : NONE;
	cachedEntries = cached.map(ownModelEntry);
	return cached;
}

/** The list where there is no browser (the first render on our server). */
export function noOwnModels(): readonly OwnModel[] {
	return NONE;
}

export function getOwnModel(id: string): OwnModel | undefined {
	return isOwnModelId(id) ? listOwnModels().find((m) => m.id === id) : undefined;
}

/** How a language model's id reads where people see it: the name of an own model, any other id as it is. */
export function llmIdLabel(id: string): string {
	return getOwnModel(id)?.label ?? id;
}

function write(models: readonly OwnModel[]): boolean {
	const store = storage();
	if (!store) return false;
	try {
		if (models.length) store.setItem(STORAGE_KEY, JSON.stringify(models));
		else store.removeItem(STORAGE_KEY);
	} catch {
		return false;
	}
	emit();
	return true;
}

/** Add a model, or replace the one with its id. False when this browser would not keep it. */
export function saveOwnModel(model: OwnModel): boolean {
	const clean = readModel(model);
	if (!clean) return false;
	const now = listOwnModels();
	const at = now.findIndex((m) => m.id === clean.id);
	if (at === -1 && now.length >= MAX_OWN_MODELS) return false;
	return write(at === -1 ? [...now, clean] : now.map((m) => (m.id === clean.id ? clean : m)));
}

/** Take a model off the list. Its file is `own-model-file.ts`'s to delete. */
export function forgetOwnModel(id: string): void {
	const now = listOwnModels();
	if (now.some((m) => m.id === id)) write(now.filter((m) => m.id !== id));
}

function emit(): void {
	for (const fn of [...listeners]) {
		try {
			fn();
		} catch {
			/* a listener's problem */
		}
	}
}

const onStorage = (ev: StorageEvent) => {
	if (ev.key === null || ev.key === STORAGE_KEY) emit();
};

/** Hear of every change to the list, another tab's included. */
export function subscribeOwnModels(fn: () => void): () => void {
	if (listeners.size === 0 && typeof window !== "undefined") window.addEventListener?.("storage", onStorage);
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
		if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener?.("storage", onStorage);
	};
}

// ── As a catalog entry ───────────────────────────────────────────────────────

/**
 * The context an own model runs with: the 8,192 tokens the app's longest
 * prompts are written for, less when the model was made for less. A file that
 * does not say gets 4,096, which every current model reads.
 */
export const OWN_MODEL_CONTEXT = 8192;

export function ownContextSize(contextMax: number | null): number {
	return Math.min(OWN_MODEL_CONTEXT, contextMax ?? 4096);
}

/** "~2.7 GB", as the catalog writes sizes (parseModelSizeMb reads it back). */
export function ownSizeLabel(bytes: number): string {
	const mb = bytes / (1024 * 1024);
	return mb >= 1000 ? `~${(mb / 1024).toFixed(1)} GB` : `~${Math.max(1, Math.round(mb))} MB`;
}

/** "7B", "0.6B", "270M", as the catalog writes them. */
export function ownParameterCount(billions: number): string {
	if (!(billions > 0)) return "?";
	if (billions < 0.5) return `${Math.max(1, Math.round(billions * 1000))}M`;
	const n = billions >= 10 ? Math.round(billions) : Math.round(billions * 10) / 10;
	return `${n}B`;
}

/** The size the built-in models need for real work (model-catalog.ts), used until a model is tested. */
const UNTESTED_MIN_BILLION = 3;

/**
 * Tokens a model has to read at once to be the Director. Its question with the
 * tools and a timeline of three clips is up to 4,000, the answer up to 1,200,
 * and a long timeline adds 3,000. Many models made for 4,096 are good writers.
 */
export const DIRECTOR_CONTEXT = 6000;

/** What decides which jobs a model is offered for. */
type OwnModelFacts = Pick<OwnModel, "test" | "allow" | "billions" | "contextMax">;

/** Whether a model may do a job: by the person's word, by its test, or by its size while it has none. */
export function ownModelMay(model: OwnModelFacts, job: OwnModelJob): boolean {
	if (model.allow.includes(job)) return true;
	if (model.test) return model.test.jobs[job];
	return model.billions >= UNTESTED_MIN_BILLION && (job !== "director" || ownContextSize(model.contextMax) >= DIRECTOR_CONTEXT);
}

/** The jobs a model is offered for. */
export function ownModelJobs(model: OwnModelFacts): Record<OwnModelJob, boolean> {
	return Object.fromEntries(OWN_MODEL_JOBS.map((job) => [job, ownModelMay(model, job)])) as Record<OwnModelJob, boolean>;
}

/** The model with a job switched on or off by the person. Their word is kept only where the test, or the size, says no. */
export function withOwnModelJob(model: OwnModel, job: OwnModelJob, on: boolean): OwnModel {
	const allow = model.allow.filter((j) => j !== job);
	return { ...model, allow: on && !ownModelMay({ ...model, allow: [] }, job) ? [...allow, job] : allow };
}

/**
 * Minutes a request to the Director takes at a model's pace, with little on the
 * timeline and with a lot: the timeline is in most of its questions. Measured
 * over all the questions of a request: 8,500 tokens read with four clips (24
 * requests, scripts/model-compare/) and 15,300 with 23 (in the editor), which a
 * 7B model read at three quarters of the pace it had on the test's short ones.
 */
export function directorMinutes(test: Pick<OwnModelTest, "readPerSec" | "writePerSec">): { from: number; to: number } | null {
	const { readPerSec, writePerSec } = test;
	if (!readPerSec || !writePerSec) return null;
	const minutes = (read: number) => Math.round((read / readPerSec + 130 / writePerSec) / 60);
	const from = minutes(8_500);
	return { from, to: Math.max(from + 1, minutes(20_000)) };
}

export function ownModelEntry(model: OwnModel): ModelEntry {
	const jobs = ownModelJobs(model);
	return {
		id: model.id,
		label: model.label,
		backend: "wllama",
		sizeLabel: ownSizeLabel(model.bytes),
		parameterCount: ownParameterCount(model.billions),
		contextSize: ownContextSize(model.contextMax),
		ggufUrl: model.url,
		svgCapable: jobs.drawing,
		own: { jobs },
		description: [model.quant, model.license].filter(Boolean).join(" · "),
	};
}

/** The own models as catalog entries. The same array until the list changes. */
export function ownModelEntries(): readonly ModelEntry[] {
	listOwnModels();
	return cachedEntries;
}

export function ownModelEntryById(id: string): ModelEntry | undefined {
	return isOwnModelId(id) ? ownModelEntries().find((m) => m.id === id) : undefined;
}
