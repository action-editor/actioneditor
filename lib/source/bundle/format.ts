/**
 * The data bundle for one source file: its transcript, what the vision models
 * saw, its cards and clip ideas, as the entries of a zip.
 *
 * A guest's work lives only in this browser, so the bundle is their backup and
 * the way to carry it to another computer; importing one puts the data back
 * without transcribing or indexing again. People get files they can open
 * (SRT, VTT, text, CSV); the JSON and packed vectors beside them are the
 * lossless copy an import reads.
 *
 * Pure: no DOM, no zip library, no server. `buildBundleEntries` turns a file's
 * data into `path → text | bytes`, `readBundleEntries` turns those back.
 * `packages/actioneditor-editor/services/local-source-bundle.ts` zips and unzips.
 *
 * Vectors are packed as little-endian 32-bit floats, laid end to end; a row
 * names its vector by position (`vec`). As JSON text they are ten times the
 * size and do not compress.
 */

export const BUNDLE_FORMAT = "actioneditor.source-bundle";
export const BUNDLE_VERSION = 1;
/** Ends a bundle's file name, before `.zip`. */
export const BUNDLE_SUFFIX = ".actioneditor";

export const BUNDLE_STOPPED_ERROR = "Stopped before it finished. Finish indexing carries on from what was saved.";

export type BundleEntry = string | Uint8Array;
export type BundleEntries = Record<string, BundleEntry>;

export interface BundleWord {
	text: string;
	start: number;
	end: number;
}

export interface BundleFileInfo {
	name: string;
	size: number;
	type: string;
	lastModified?: number;
	durationSec?: number;
	/** Sampled content fingerprint (`fingerprint.ts`), so a renamed file still matches. */
	fingerprint?: string | null;
}

export interface BundleClip {
	model: string;
	dim: number;
	times: number[];
	embeddings: Float32Array;
}

/** The vision index as the browser keeps it (`LocalVisionIndex`), loosely typed: the bundle carries rows, it does not read them. */
export interface BundleVision {
	status: "running" | "done" | "failed";
	updatedAt: number;
	durationSec?: number;
	error?: string;
	faces?: unknown[];
	appearance?: unknown[];
	objects?: unknown[];
	text?: unknown[];
	partial?: unknown;
	labels?: string[];
	clusterId?: string | null;
	clip?: BundleClip | null;
	/**
	 * What made the face vectors (FACE_MODEL, lib/source/vision/shared/models.ts).
	 * An account keeps faces only of a named model it compares, so a move needs it.
	 */
	faceModel?: string | null;
	moments?: unknown[];
	momentsStatus?: string;
	momentsModel?: string | null;
	momentsError?: string;
}

export interface BundleData {
	file: BundleFileInfo;
	/** The transcript as the transcriber returned it. */
	transcript?: Record<string, unknown> | null;
	/** The person's own word edits over it. */
	transcriptEdits?: BundleWord[] | null;
	clipIdeas?: unknown[] | null;
	vision?: BundleVision | null;
	/** The speech cards as a model left them (`SavedCards`, lib/cards/tab-run.ts): what an import puts back. */
	cards?: unknown | null;
	/** Every card of the file as it is shown, of every kind, with the links between them. Written to read; an import builds these again. */
	cardList?: BundleCardList | null;
	/** The cards' meaning vectors (lib/cards/meaning.ts), so another computer can search them without making them again. */
	cardMeaning?: BundleCardMeaning | null;
}

/** One vector a card, in the rows' order. A row names its card by kind and time: an import gives it the id of the file it lands on. */
export interface BundleCardMeaning {
	model: string;
	dim: number;
	rows: Array<{ kind: "speech" | "scene"; t0: number; t1: number; textHash: string; snippet: string; /** A spoken card's second vector, of its sentence alone (lib/cards/meaning.ts). */ own?: true }>;
	vectors: Float32Array;
}

export interface BundleCardList {
	cards: unknown[];
	links: unknown[];
}

export interface BundleManifest {
	format: typeof BUNDLE_FORMAT;
	version: number;
	exportedAt: string;
	file: BundleFileInfo;
	sections: {
		transcript: boolean;
		vision: boolean;
		cards: boolean;
		clipIdeas: boolean;
	};
	/** Path of the video inside the zip, when it was included. */
	media: string | null;
}

export class BundleError extends Error {}

/** Every card as shown. Not read by an import, so it is not one of BUNDLE_PATHS. */
export const BUNDLE_CARD_LIST = "cards/all-cards.json";

export const BUNDLE_PATHS = {
	manifest: "manifest.json",
	readme: "README.txt",
	transcript: "transcript/transcript.json",
	visionIndex: "vision/index.json",
	faces: "vision/faces.json",
	appearance: "vision/appearance.json",
	objects: "vision/objects.json",
	text: "vision/text.json",
	moments: "vision/moments.json",
	vectorsIndex: "vision/vectors/index.json",
	faceVectors: "vision/vectors/faces.f32",
	appearanceVectors: "vision/vectors/appearance.f32",
	lookVectors: "vision/vectors/look.f32",
	cards: "cards/cards.json",
	cardMeaningIndex: "cards/meaning/index.json",
	cardMeaningVectors: "cards/meaning/vectors.f32",
	clipIdeas: "ideas/clip-ideas.json",
	mediaDir: "media/",
} as const;

/* ------------------------------------------------------------------ */
/*  Names                                                              */
/* ------------------------------------------------------------------ */

function withoutControls(text: string): string {
	return Array.from(text, (ch) => (ch.charCodeAt(0) < 32 ? "-" : ch)).join("");
}

/** "talk.mp4" → "talk". Safe as a file name on any system. */
export function bundleBaseName(fileName: string): string {
	const base = fileName.replace(/\.[a-z0-9]{1,5}$/i, "");
	const clean = withoutControls(base).replace(/[\\/:*?"<>|]+/g, "-").trim();
	return clean && !/^\.+$/.test(clean) ? clean : "source";
}

export function bundleZipName(fileName: string): string {
	return `${bundleBaseName(fileName)}${BUNDLE_SUFFIX}.zip`;
}

function mediaEntryName(fileName: string): string {
	const clean = withoutControls(fileName).replace(/[\\/]+/g, "-").trim();
	return `${BUNDLE_PATHS.mediaDir}${clean && !/^\.+$/.test(clean) ? clean : "source"}`;
}

/* ------------------------------------------------------------------ */
/*  Transcript text files                                              */
/* ------------------------------------------------------------------ */

/** The words a person reads: their edits when they made any, else the transcriber's. */
export function bundleWords(data: Pick<BundleData, "transcript" | "transcriptEdits">): BundleWord[] {
	if (Array.isArray(data.transcriptEdits) && data.transcriptEdits.length) {
		return data.transcriptEdits.filter((w) => w && typeof w.text === "string" && Number.isFinite(w.start) && Number.isFinite(w.end));
	}
	const raw = (data.transcript as { words?: unknown } | null | undefined)?.words;
	if (!Array.isArray(raw)) return [];
	const out: BundleWord[] = [];
	for (const item of raw) {
		const w = (item ?? {}) as { text?: unknown; word?: unknown; start?: unknown; end?: unknown };
		const text = typeof w.text === "string" ? w.text : typeof w.word === "string" ? w.word : "";
		if (!text.trim() || typeof w.start !== "number" || typeof w.end !== "number") continue;
		out.push({ text, start: w.start, end: w.end });
	}
	return out;
}

export interface BundleCue {
	start: number;
	end: number;
	text: string;
}

const CUE_MAX_CHARS = 42;
const CUE_MAX_WORDS = 8;
const CUE_GAP_SEC = 0.8;

/** Words into caption lines: a line ends at a sentence end, a pause, or when it is long enough. */
export function wordsToCues(words: readonly BundleWord[]): BundleCue[] {
	const cues: BundleCue[] = [];
	let line: BundleWord[] = [];
	const flush = () => {
		if (!line.length) return;
		const start = line[0].start;
		const last = line[line.length - 1];
		cues.push({
			start,
			end: Math.max(last.end, start + 0.05),
			text: line.map((w) => w.text.trim()).join(" ").replace(/\s+/g, " ").trim(),
		});
		line = [];
	};
	for (const word of words) {
		const text = word.text.trim();
		if (!text) continue;
		const prev = line[line.length - 1];
		if (prev) {
			const chars = line.reduce((n, w) => n + w.text.trim().length + 1, 0) + text.length;
			if (word.start - prev.end > CUE_GAP_SEC || chars > CUE_MAX_CHARS || line.length >= CUE_MAX_WORDS) flush();
		}
		line.push(word);
		if (/[.!?…]["')\]]?$/.test(text)) flush();
	}
	flush();
	return cues;
}

function stamp(sec: number, ms: "," | "."): string {
	const total = Math.max(0, Math.round((Number.isFinite(sec) ? sec : 0) * 1000));
	const pad = (n: number, len = 2) => String(n).padStart(len, "0");
	const h = Math.floor(total / 3_600_000);
	const m = Math.floor((total % 3_600_000) / 60_000);
	const s = Math.floor((total % 60_000) / 1000);
	return `${pad(h)}:${pad(m)}:${pad(s)}${ms}${pad(total % 1000, 3)}`;
}

export function cuesToSrt(cues: readonly BundleCue[]): string {
	return cues.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${c.text}\n`).join("\n");
}

export function cuesToVtt(cues: readonly BundleCue[]): string {
	return `WEBVTT\n\n${cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${c.text}\n`).join("\n")}`;
}

function plainText(data: Pick<BundleData, "transcript" | "transcriptEdits">, cues: readonly BundleCue[]): string {
	if (cues.length) return `${cues.map((c) => c.text).join("\n")}\n`;
	const text = (data.transcript as { text?: unknown } | null | undefined)?.text;
	return typeof text === "string" && text.trim() ? `${text.trim()}\n` : "";
}

/* ------------------------------------------------------------------ */
/*  CSV                                                                */
/* ------------------------------------------------------------------ */

function csvCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	const text = typeof value === "number" ? String(Math.round(value * 1000) / 1000) : String(value);
	return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string {
	return `${[header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n")}\n`;
}

type Row = Record<string, unknown>;
const asRows = (rows: unknown[] | undefined): Row[] => (Array.isArray(rows) ? rows.filter((r): r is Row => !!r && typeof r === "object") : []);
const boxCells = (row: Row): unknown[] => {
	const box = (row.box ?? {}) as Row;
	return [box.x, box.y, box.w ?? box.width, box.h ?? box.height];
};

function visionCsvs(base: string, vision: BundleVision): BundleEntries {
	const out: BundleEntries = {};
	const moments = asRows(vision.moments);
	if (moments.length) {
		out[`vision/${base}.scenes.csv`] = toCsv(
			["start_sec", "end_sec", "kind", "caption", "setting", "action", "mood", "camera"],
			moments.map((m) => [m.tSec, m.tEndSec, m.kind, m.caption, m.setting, m.action, m.mood, m.camera]),
		);
	}
	const text = asRows(vision.text);
	if (text.length) {
		out[`vision/${base}.on-screen-text.csv`] = toCsv(
			["start_sec", "end_sec", "text", "score", "x", "y", "w", "h"],
			text.map((t) => [t.tSec, t.tEndSec, t.text, t.textScore ?? t.score, ...boxCells(t)]),
		);
	}
	const objects = asRows(vision.objects);
	if (objects.length) {
		out[`vision/${base}.objects.csv`] = toCsv(
			["time_sec", "label", "score", "x", "y", "w", "h"],
			objects.map((o) => [o.tSec, o.label, o.score, ...boxCells(o)]),
		);
	}
	const faces = asRows(vision.faces);
	if (faces.length) {
		out[`vision/${base}.faces.csv`] = toCsv(
			["time_sec", "x", "y", "w", "h", "frame_width", "frame_height"],
			faces.map((f) => [f.tSec, ...boxCells(f), f.frameWidth, f.frameHeight]),
		);
	}
	return out;
}

/* ------------------------------------------------------------------ */
/*  Vectors                                                            */
/* ------------------------------------------------------------------ */

export interface PackedRows {
	rows: Row[];
	dim: number;
	count: number;
	bytes: Uint8Array | null;
}

/** Floats as little-endian bytes, the `.f32` layout. The browser's own vector store keeps the same bytes (packages/actioneditor-editor/services/local-vectors.ts). */
export function floatsToBytes(floats: Float32Array): Uint8Array {
	const bytes = new Uint8Array(floats.length * 4);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < floats.length; i++) view.setFloat32(i * 4, floats[i], true);
	return bytes;
}

/** Little-endian bytes back to floats; a trailing partial float is left out. */
export function bytesToFloats(bytes: Uint8Array): Float32Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength - (bytes.byteLength % 4));
	const floats = new Float32Array(view.byteLength / 4);
	for (let i = 0; i < floats.length; i++) floats[i] = view.getFloat32(i * 4, true);
	return floats;
}

/** Take each row's `embedding` out into one block; the row keeps its position as `vec`. */
export function packRowVectors(input: unknown[] | undefined): PackedRows {
	const source = asRows(input);
	let dim = 0;
	for (const row of source) {
		if (Array.isArray(row.embedding) && row.embedding.length) {
			dim = row.embedding.length;
			break;
		}
	}
	const rows: Row[] = [];
	const vectors: number[][] = [];
	for (const row of source) {
		const { embedding, ...rest } = row;
		if (dim && Array.isArray(embedding) && embedding.length === dim) {
			rows.push({ ...rest, vec: vectors.length });
			vectors.push(embedding as number[]);
		} else {
			rows.push(rest);
		}
	}
	if (!vectors.length) return { rows, dim: 0, count: 0, bytes: null };
	const floats = new Float32Array(vectors.length * dim);
	vectors.forEach((v, i) => floats.set(v, i * dim));
	return { rows, dim, count: vectors.length, bytes: floatsToBytes(floats) };
}

/** Put each row's vector back from the block. */
export function unpackRowVectors(rows: unknown, bytes: Uint8Array | undefined, dim: number, count: number, what: string): Row[] {
	if (!dim || !count) return unpackRowFloats(rows, undefined, dim, count, what);
	if (!bytes || bytes.byteLength !== dim * count * 4) {
		throw new BundleError(`This file's ${what} data is incomplete, so it cannot be imported.`);
	}
	return unpackRowFloats(rows, bytesToFloats(bytes), dim, count, what);
}

/** unpackRowVectors over a block already read as floats: a row's `vec` becomes its `embedding` again, a row without one keeps what it has. */
export function unpackRowFloats(rows: unknown, floats: Float32Array | undefined, dim: number, count: number, what: string): Row[] {
	const list = asRows(Array.isArray(rows) ? rows : []);
	if (!dim || !count) return list.map(({ vec: _vec, ...rest }) => rest);
	if (!floats || floats.length !== dim * count) {
		throw new BundleError(`This file's ${what} data is incomplete, so it cannot be imported.`);
	}
	return list.map((row) => {
		const { vec, ...rest } = row;
		if (typeof vec !== "number" || !Number.isInteger(vec) || vec < 0 || vec >= count) return rest;
		return { ...rest, embedding: Array.from(floats.subarray(vec * dim, (vec + 1) * dim)) };
	});
}

/* ------------------------------------------------------------------ */
/*  Build                                                              */
/* ------------------------------------------------------------------ */

/** A bundle is read later, by a tab that is not running the pass: "running" is saved as a stop the next press finishes. */
function settledVision(vision: BundleVision): BundleVision {
	const next: BundleVision = { ...vision };
	if (next.status === "running") {
		next.status = "failed";
		next.error = BUNDLE_STOPPED_ERROR;
	}
	if (next.momentsStatus === "running") {
		next.momentsStatus = "failed";
		next.momentsError = BUNDLE_STOPPED_ERROR;
	}
	return next;
}

const json = (value: unknown): string => JSON.stringify(value);

function readme(manifest: BundleManifest, base: string, cardList = false): string {
	const lines = [
		`Action Editor data for ${manifest.file.name}`,
		`Exported ${manifest.exportedAt}`,
		"",
		"To put this back into Action Editor: Sources, This computer, Import data, and choose this zip.",
		manifest.media
			? "The video is inside, so it is added with its data."
			: "The video is not inside. Add the video first; the data is matched to it by its content, so a renamed copy still matches.",
		"",
		"Files you can open:",
	];
	if (manifest.sections.transcript) {
		lines.push(`  transcript/${base}.srt and .vtt  captions`, `  transcript/${base}.txt           the words as text`);
	}
	if (manifest.sections.vision) {
		lines.push(`  vision/${base}.*.csv             scenes, on-screen text, objects and faces by time (spreadsheet)`);
	}
	if (cardList) {
		lines.push(`  cards/${base}.cards.csv            every card cut from the file, by time (spreadsheet)`);
	}
	lines.push(
		"",
		"The .json and .f32 files are the complete copy the import reads.",
		"vision/vectors holds face and appearance data that can recognise a person. Share this zip with that in mind.",
		"",
	);
	return lines.join("\n");
}

export interface BuildBundleOptions {
	/** Include the video itself; the caller adds the bytes at the returned `mediaPath`. */
	includeMedia?: boolean;
	now?: Date;
}

export interface BuiltBundle {
	entries: BundleEntries;
	manifest: BundleManifest;
	/** Where the video goes in the zip, when it was asked for. */
	mediaPath: string | null;
}

/** Whether there is anything to export besides the video. */
export function bundleHasData(data: BundleData): boolean {
	return !!(data.transcript || data.transcriptEdits?.length || data.vision || data.cards || data.clipIdeas?.length);
}

export function buildBundleEntries(data: BundleData, opts: BuildBundleOptions = {}): BuiltBundle {
	const base = bundleBaseName(data.file.name);
	const entries: BundleEntries = {};
	const mediaPath = opts.includeMedia ? mediaEntryName(data.file.name) : null;
	const hasTranscript = !!(data.transcript || data.transcriptEdits?.length);
	const vision = data.vision ? settledVision(data.vision) : null;

	const manifest: BundleManifest = {
		format: BUNDLE_FORMAT,
		version: BUNDLE_VERSION,
		exportedAt: (opts.now ?? new Date()).toISOString(),
		file: {
			name: data.file.name,
			size: data.file.size,
			type: data.file.type,
			...(data.file.lastModified ? { lastModified: data.file.lastModified } : {}),
			...(data.file.durationSec ?? vision?.durationSec ? { durationSec: data.file.durationSec ?? vision?.durationSec } : {}),
			fingerprint: data.file.fingerprint ?? null,
		},
		sections: {
			transcript: hasTranscript,
			vision: !!vision,
			cards: !!data.cards,
			clipIdeas: !!data.clipIdeas?.length,
		},
		media: mediaPath,
	};
	entries[BUNDLE_PATHS.manifest] = JSON.stringify(manifest, null, 2);
	const listed = (data.cardList?.cards ?? []).filter((c): c is Record<string, unknown> => !!c && typeof c === "object");
	entries[BUNDLE_PATHS.readme] = readme(manifest, base, listed.length > 0);

	if (hasTranscript) {
		const words = bundleWords(data);
		const cues = wordsToCues(words);
		entries[BUNDLE_PATHS.transcript] = json({ transcript: data.transcript ?? null, edits: data.transcriptEdits ?? null });
		if (cues.length) {
			entries[`transcript/${base}.srt`] = cuesToSrt(cues);
			entries[`transcript/${base}.vtt`] = cuesToVtt(cues);
		}
		const text = plainText(data, cues);
		if (text) entries[`transcript/${base}.txt`] = text;
	}

	if (vision) {
		const { faces, appearance, objects, text, moments, clip, clusterId: _cluster, ...rest } = vision;
		const packedFaces = packRowVectors(faces);
		const packedLooks = packRowVectors(appearance);
		entries[BUNDLE_PATHS.visionIndex] = json(rest);
		entries[BUNDLE_PATHS.faces] = json(packedFaces.rows);
		entries[BUNDLE_PATHS.appearance] = json(packedLooks.rows);
		entries[BUNDLE_PATHS.objects] = json(asRows(objects));
		entries[BUNDLE_PATHS.text] = json(asRows(text));
		// A still kept as a blob: address means nothing in another tab.
		entries[BUNDLE_PATHS.moments] = json(
			asRows(moments).map((m) => (typeof m.stillUrl === "string" && m.stillUrl.startsWith("blob:") ? { ...m, stillUrl: null } : m)),
		);
		if (packedFaces.bytes) entries[BUNDLE_PATHS.faceVectors] = packedFaces.bytes;
		if (packedLooks.bytes) entries[BUNDLE_PATHS.appearanceVectors] = packedLooks.bytes;
		const look = clip && clip.dim > 0 && clip.times.length && clip.embeddings.length === clip.dim * clip.times.length ? clip : null;
		if (look) entries[BUNDLE_PATHS.lookVectors] = floatsToBytes(look.embeddings);
		entries[BUNDLE_PATHS.vectorsIndex] = json({
			faces: { dim: packedFaces.dim, count: packedFaces.count },
			appearance: { dim: packedLooks.dim, count: packedLooks.count },
			look: look ? { model: look.model, dim: look.dim, times: look.times } : null,
		});
		Object.assign(entries, visionCsvs(base, vision));
	}

	if (data.cards) entries[BUNDLE_PATHS.cards] = json(data.cards);
	const meaning = data.cardMeaning;
	if (meaning && meaning.dim > 0 && meaning.rows.length && meaning.vectors.length === meaning.rows.length * meaning.dim) {
		entries[BUNDLE_PATHS.cardMeaningIndex] = json({ model: meaning.model, dim: meaning.dim, rows: meaning.rows });
		entries[BUNDLE_PATHS.cardMeaningVectors] = floatsToBytes(meaning.vectors);
	}
	if (listed.length) {
		entries[BUNDLE_CARD_LIST] = json({ cards: listed, links: data.cardList?.links ?? [] });
		entries[`cards/${base}.cards.csv`] = toCsv(
			["start_sec", "end_sec", "kind", "speaker", "label", "role", "summary", "text"],
			listed.map((c) => [c.t0, c.t1, c.kind, c.speaker, c.label, c.role, c.summary, c.text]),
		);
	}
	if (data.clipIdeas?.length) entries[BUNDLE_PATHS.clipIdeas] = json(data.clipIdeas);

	return { entries, manifest, mediaPath };
}

/* ------------------------------------------------------------------ */
/*  Read                                                               */
/* ------------------------------------------------------------------ */

function entryText(entry: BundleEntry | undefined): string | null {
	if (entry === undefined) return null;
	return typeof entry === "string" ? entry : new TextDecoder().decode(entry);
}

function entryBytes(entry: BundleEntry | undefined): Uint8Array | undefined {
	if (entry === undefined) return undefined;
	return typeof entry === "string" ? new TextEncoder().encode(entry) : entry;
}

function parse<T>(entries: BundleEntries, path: string, what: string): T | null {
	const text = entryText(entries[path]);
	if (text === null) return null;
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new BundleError(`This file's ${what} could not be read.`);
	}
}

/** Read and check a manifest. Throws a sentence a person can act on. */
export function readBundleManifest(text: string | null): BundleManifest {
	if (text === null) throw new BundleError("This zip is not an Action Editor data export.");
	let manifest: BundleManifest;
	try {
		manifest = JSON.parse(text) as BundleManifest;
	} catch {
		throw new BundleError("This zip is not an Action Editor data export.");
	}
	if (!manifest || manifest.format !== BUNDLE_FORMAT || typeof manifest.version !== "number") {
		throw new BundleError("This zip is not an Action Editor data export.");
	}
	if (manifest.version > BUNDLE_VERSION) {
		throw new BundleError("This export was made by a newer version of Action Editor. Reload the editor and try again.");
	}
	if (!manifest.file || typeof manifest.file.name !== "string" || !manifest.file.name) {
		throw new BundleError("This export does not say which file it belongs to.");
	}
	if (manifest.media !== null && (typeof manifest.media !== "string" || !manifest.media.startsWith(BUNDLE_PATHS.mediaDir) || manifest.media.includes(".."))) {
		throw new BundleError("This export names a video outside its own folder, so it was not opened.");
	}
	return manifest;
}

export interface ReadBundle {
	manifest: BundleManifest;
	/** Only the sections the bundle holds; an absent key leaves what the file already has. */
	data: Omit<BundleData, "file">;
}

/** The JSON and vector entries an import needs, so a caller can leave the video and the CSVs unread. */
export function bundleDataPaths(): string[] {
	const { manifest: _m, readme: _r, mediaDir: _d, ...rest } = BUNDLE_PATHS;
	return Object.values(rest);
}

export function readBundleEntries(entries: BundleEntries): ReadBundle {
	const manifest = readBundleManifest(entryText(entries[BUNDLE_PATHS.manifest]));
	const data: ReadBundle["data"] = {};

	const transcript = parse<{ transcript?: unknown; edits?: unknown }>(entries, BUNDLE_PATHS.transcript, "transcript");
	if (transcript) {
		data.transcript = transcript.transcript && typeof transcript.transcript === "object" ? (transcript.transcript as Record<string, unknown>) : null;
		data.transcriptEdits = Array.isArray(transcript.edits)
			? (transcript.edits as BundleWord[]).filter((w) => w && typeof w.text === "string" && typeof w.start === "number" && typeof w.end === "number")
			: null;
	}

	const index = parse<Omit<BundleVision, "faces" | "appearance" | "objects" | "text" | "moments" | "clip">>(entries, BUNDLE_PATHS.visionIndex, "vision index");
	if (index) {
		if (index.status !== "done" && index.status !== "failed") {
			throw new BundleError("This file's vision index could not be read.");
		}
		type VectorsIndex = {
			faces?: { dim?: number; count?: number };
			appearance?: { dim?: number; count?: number };
			look?: { model?: string; dim?: number; times?: number[] } | null;
		};
		const vectors = parse<VectorsIndex>(entries, BUNDLE_PATHS.vectorsIndex, "search data") ?? {};
		const faces = unpackRowVectors(
			parse(entries, BUNDLE_PATHS.faces, "faces"),
			entryBytes(entries[BUNDLE_PATHS.faceVectors]),
			vectors.faces?.dim ?? 0,
			vectors.faces?.count ?? 0,
			"face",
		);
		const appearance = unpackRowVectors(
			parse(entries, BUNDLE_PATHS.appearance, "appearance"),
			entryBytes(entries[BUNDLE_PATHS.appearanceVectors]),
			vectors.appearance?.dim ?? 0,
			vectors.appearance?.count ?? 0,
			"appearance",
		);
		let clip: BundleClip | null = null;
		const look = vectors.look;
		if (look && typeof look.dim === "number" && look.dim > 0 && Array.isArray(look.times) && look.times.length) {
			const bytes = entryBytes(entries[BUNDLE_PATHS.lookVectors]);
			if (!bytes || bytes.byteLength !== look.dim * look.times.length * 4) {
				throw new BundleError("This file's look-alike data is incomplete, so it cannot be imported.");
			}
			clip = { model: String(look.model ?? ""), dim: look.dim, times: look.times, embeddings: bytesToFloats(bytes) };
		}
		data.vision = {
			...index,
			faces,
			appearance,
			objects: asRows(parse<unknown[]>(entries, BUNDLE_PATHS.objects, "objects") ?? []),
			text: asRows(parse<unknown[]>(entries, BUNDLE_PATHS.text, "on-screen text") ?? []),
			moments: asRows(parse<unknown[]>(entries, BUNDLE_PATHS.moments, "scenes") ?? []),
			clip,
			clusterId: null,
		};
	}

	const cards = parse<unknown>(entries, BUNDLE_PATHS.cards, "cards");
	if (cards && typeof cards === "object") data.cards = cards;
	// Vectors that do not fit their rows are left out, not refused: the cards import without them and can be made searchable again.
	const meaning = parse<{ model?: unknown; dim?: unknown; rows?: unknown }>(entries, BUNDLE_PATHS.cardMeaningIndex, "card search data");
	const meaningBytes = entryBytes(entries[BUNDLE_PATHS.cardMeaningVectors]);
	if (meaning && meaningBytes && typeof meaning.model === "string" && typeof meaning.dim === "number" && meaning.dim > 0 && Array.isArray(meaning.rows)) {
		const rows = (meaning.rows as Array<Record<string, unknown>>).filter(
			(r) => r && (r.kind === "speech" || r.kind === "scene") && typeof r.t0 === "number" && typeof r.t1 === "number" && typeof r.textHash === "string",
		);
		if (rows.length === meaning.rows.length && meaningBytes.byteLength === rows.length * meaning.dim * 4) {
			data.cardMeaning = {
				model: meaning.model,
				dim: meaning.dim,
				rows: rows.map((r) => ({ kind: r.kind as "speech" | "scene", t0: r.t0 as number, t1: r.t1 as number, textHash: r.textHash as string, snippet: typeof r.snippet === "string" ? r.snippet : "", ...(r.own === true ? { own: true as const } : {}) })),
				vectors: bytesToFloats(meaningBytes),
			};
		}
	}
	const ideas = parse<unknown>(entries, BUNDLE_PATHS.clipIdeas, "clip ideas");
	if (Array.isArray(ideas)) data.clipIdeas = ideas;

	return { manifest, data };
}

/* ------------------------------------------------------------------ */
/*  Matching an export to a file already here                          */
/* ------------------------------------------------------------------ */

export interface BundleMatchCandidate {
	id: string;
	name: string;
	size: number;
	/** Worked out only for files of the right size. */
	fingerprint?: string | null;
}

/**
 * Which file here an export belongs to. Content first: the same size and
 * fingerprint, whatever the name. Without a fingerprint on either side, the
 * one file with the same name and size. Null when nothing, or more than one
 * file, fits.
 */
export function matchBundleFile(file: BundleFileInfo, candidates: readonly BundleMatchCandidate[]): string | null {
	const sameSize = candidates.filter((c) => c.size === file.size);
	if (file.fingerprint) {
		const same = sameSize.filter((c) => c.fingerprint === file.fingerprint);
		if (same.length) return (same.find((c) => c.name === file.name) ?? same[0]).id;
		// A fingerprint that matched nothing rules out every file it was compared with.
		const unknown = sameSize.filter((c) => !c.fingerprint);
		const named = unknown.filter((c) => c.name === file.name);
		return named.length === 1 ? named[0].id : null;
	}
	const named = sameSize.filter((c) => c.name === file.name);
	return named.length === 1 ? named[0].id : null;
}
