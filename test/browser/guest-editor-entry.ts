/**
 * Browser bundle entry for the guest editor test.
 *
 * The guest page itself needs the app's server, so this mounts the pieces
 * that make guest mode what it is and that only a real browser can prove:
 * the account panel (its first-visit open and its dismiss memory), the
 * local-sources store (IndexedDB) and the fetch guard, all with the editor's
 * session mode set to "guest".
 */

import React from "react";
import { IntlProvider } from "use-intl";
import messages from "../../lib/i18n/messages/en";
import { createRoot, type Root } from "react-dom/client";
import { installGuestFetchGuard } from "../../components/action-editor-backdrop/guest-fetch-guard";
import { AccountHub } from "../../packages/actioneditor-editor/editor/AccountHub";
import { ProjectSwitcher } from "../../packages/actioneditor-editor/editor/ProjectSwitcher";
import { autoSaveManager } from "../../packages/actioneditor-editor/services/auto-save";
import { exportLocalSourceBundle, importLocalSourceBundle } from "../../packages/actioneditor-editor/services/local-source-bundle";
import {
	addLocalFiles,
	deleteLocalSource,
	findLocalSourceForMedia,
	getLocalFile,
	type LocalVisionIndex,
	linkLocalSourceMedia,
	listLocalSources,
	localSourcesBlocked,
	localSourceUrl,
	localTranscriptWords,
	readLocalSource,
	readLocalSourceWithVectors,
	setLocalSourceTranscript,
	setLocalSourceTranscriptEdits,
	setLocalSourceVision,
	subscribeLocalSources,
	updateLocalSourceVision,
	whenLocalVectorsMoved,
} from "../../packages/actioneditor-editor/services/local-sources";
import { storeVision } from "../../packages/actioneditor-editor/services/local-vectors";
import {
	describeLocalVision,
	findSimilarLocal,
	type LocalSearchDeps,
	listLocalVisionStatuses,
	searchLocalLibrary,
} from "../../packages/actioneditor-editor/services/local-vision";
import {
	createLocalVoice,
	deleteLocalVoice,
	keepLocalVoiceBlob,
	listLocalVoices,
	readLocalVoice,
} from "../../packages/actioneditor-editor/services/local-voices";
import {
	accountPipelineBody,
	createLocalPipeline,
	deleteLocalPipeline,
	listLocalPipelines,
	patchLocalPipeline,
	readLocalPipeline,
} from "../../packages/actioneditor-editor/services/local-pipelines";
import {
	listLocalTemplates,
	readLocalTemplate,
	writeLocalTemplate,
} from "../../packages/actioneditor-editor/services/local-projects";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useUIStore } from "../../packages/actioneditor-editor/stores/ui-store";

let root: Root | null = null;

function unmount(): void {
	root?.unmount();
	root = null;
	document.getElementById("guest-host")?.remove();
}

/** The templates the editor's host was asked to open. */
const opened: string[] = [];

/** The project menu of a guest or an account, over an open project; `copies` are what the auto-save holds of others. */
async function mountProjectSwitcher(mode: "guest" | "account", copies: Array<{ id: string; name: string }>, refuses = false): Promise<void> {
	await autoSaveManager.initialize();
	for (const copy of copies) {
		useProjectStore.getState().createNewProject(copy.name);
		await autoSaveManager.forceSave({ ...useProjectStore.getState().project, id: copy.id });
	}
	useProjectStore.getState().createNewProject("The one open");
	(window as unknown as Record<string, unknown>).__mediaEditorOpenTemplate = async (id: string) => {
		if (refuses) throw new Error("Failed to load template (404)");
		opened.push(id);
	};
	(window as unknown as Record<string, unknown>).__mediaEditorListTemplates = async () => [
		{ id: "tpl-first", name: "First of the account" },
		{ id: "tpl-second", name: "Second of the account" },
	];
	await mountPart(mode, ProjectSwitcher);
}

async function mountAccountHub(mode: "guest" | "account"): Promise<void> {
	await mountPart(mode, AccountHub);
}

async function mountPart(mode: "guest" | "account", part: React.ComponentType): Promise<void> {
	unmount();
	useUIStore.getState().setSessionMode(mode);
	useUIStore.getState().setSurface("action-editor");
	// The panel waits for the editor to be up before it opens on its own.
	(useProjectStore.getState() as { setEditorInitialized?: (v: boolean) => void }).setEditorInitialized?.(true);
	const host = document.createElement("div");
	host.id = "guest-host";
	document.body.appendChild(host);
	root = createRoot(host);
	root.render(React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(part),
		));
	await new Promise((r) => setTimeout(r, 50));
}

async function addLocalFile(name: string, bytes: number, type: string): Promise<string[]> {
	const file = new File([new Uint8Array(bytes)], name, { type });
	const { added, skipped } = await addLocalFiles([file]);
	if (skipped.length) throw new Error(skipped.join("; "));
	return added.map((a) => a.id);
}

async function readBackLocalFile(id: string): Promise<{ name: string; size: number; url: string | null } | null> {
	const file = await getLocalFile(id);
	if (!file) return null;
	return { name: file.name, size: file.size, url: await localSourceUrl(id) };
}

async function transcriptWordsOf(id: string): Promise<string[]> {
	return localTranscriptWords(await readLocalSource(id)).map((w) => w.text);
}

async function sourceIdForMedia(mediaId: string | null, hint?: { name: string; size: number }): Promise<string | null> {
	return (await findLocalSourceForMedia(mediaId, hint))?.id ?? null;
}

/** A clone from two short "samples" (any bytes: Chatterbox is not run here). */
async function makeLocalVoice(name: string): Promise<{ id: string; referenceAudioUrl: string; sampleUrls: string[] }> {
	const sample = (n: number) => keepLocalVoiceBlob(new Blob([new Uint8Array(n)], { type: "audio/wav" }));
	const voice = await createLocalVoice({ name, referenceAudioUrl: sample(300), sampleUrls: [sample(100), sample(200)] });
	return { id: voice.id, referenceAudioUrl: voice.referenceAudioUrl, sampleUrls: voice.sampleUrls };
}

async function readBackLocalVoice(id: string): Promise<{ name: string; referenceBytes: number; sampleBytes: number[]; urls: string[] } | null> {
	const voice = await readLocalVoice(id);
	if (!voice) return null;
	const size = async (url: string) => (await (await fetch(url)).blob()).size;
	return {
		name: voice.name,
		referenceBytes: await size(voice.referenceAudioUrl),
		sampleBytes: await Promise.all(voice.sampleUrls.map(size)),
		urls: [voice.referenceAudioUrl, ...voice.sampleUrls],
	};
}

async function guardedFetchStatus(url: string): Promise<{ status: number; guest: boolean }> {
	const res = await fetch(url);
	const body = (await res.json().catch(() => null)) as { guest?: boolean } | null;
	return { status: res.status, guest: body?.guest === true };
}

// ── The vectors store, and the database as raw IndexedDB sees it ─────────────

const DB_NAME = "openreel-local-sources";

type Row = Record<string, unknown>;
type V1Clip = { model: string; dim: number; times: number[]; embeddings: number[] };
/** A file as the spec writes it: JSON, the clip's floats as numbers. */
type V1File = { id: string; name: string; type: string; addedAt: number; bytes: number; vision: (Row & { clip?: V1Clip | null }) | null };

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function committed(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onabort = () => reject(tx.error ?? new Error("aborted"));
	});
}

/** A connection of the test's own, past the code under test. No versionchange handler, as before the vectors store. */
function openRaw(version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = version ? indexedDB.open(DB_NAME, version) : indexedDB.open(DB_NAME);
		req.onupgradeneeded = () => upgrade?.(req.result);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
		req.onblocked = () => reject(new Error("blocked"));
	});
}

/** The record version 1 kept: the vectors on the rows, the clip's as a Float32Array, the bytes as a blob. */
function v1Record(f: V1File): Row {
	const clip = f.vision?.clip;
	const vision = f.vision ? { ...f.vision, ...(clip ? { clip: { ...clip, embeddings: new Float32Array(clip.embeddings) } } : {}) } : null;
	return { id: f.id, name: f.name, size: f.bytes, type: f.type, addedAt: f.addedAt, lastModified: 1, blob: new Blob([new Uint8Array(f.bytes)], { type: f.type }), vision };
}

function filesStore(db: IDBDatabase): void {
	const store = db.createObjectStore("files", { keyPath: "id" });
	store.createIndex("addedAt", "addedAt", { unique: false });
}

/** A database as the code before the vectors store left it. */
async function makeV1Database(files: V1File[]): Promise<void> {
	const db = await openRaw(1, filesStore);
	const tx = db.transaction("files", "readwrite");
	for (const f of files) tx.objectStore("files").put(v1Record(f));
	await committed(tx);
	db.close();
}

/**
 * A version 2 database whose move stopped part-way: the `moved` files as the
 * move writes them, the rest still on their records, marked unless `unmarked`.
 */
async function makeInterruptedDatabase(files: V1File[], moved: string[], unmarked: string[]): Promise<void> {
	const db = await openRaw(2, (d) => {
		filesStore(d);
		d.createObjectStore("vectors", { keyPath: ["fileId", "kind"] });
		d.createObjectStore("vector-moves");
	});
	const tx = db.transaction(["files", "vectors", "vector-moves"], "readwrite");
	for (const f of files) {
		const record = v1Record(f);
		if (moved.includes(f.id)) {
			const plan = storeVision(record.vision as LocalVisionIndex | null, null, null);
			if (!plan.ok) throw new Error("the move would not write");
			for (const block of plan.put) tx.objectStore("vectors").put({ ...block, fileId: f.id });
			tx.objectStore("files").put({ ...record, vision: plan.vision });
		} else {
			tx.objectStore("files").put(record);
			if (!unmarked.includes(f.id)) tx.objectStore("vector-moves").put(Date.now(), f.id);
		}
	}
	await committed(tx);
	db.close();
}

/** What the stores hold: per record whether its rows carry vectors or point into a block, every block's bytes, the marks. */
async function rawState() {
	const db = await openRaw();
	const names = [...db.objectStoreNames].sort();
	const tx = db.transaction(names, "readonly");
	const [files, vectors, moves] = await Promise.all([
		request(tx.objectStore("files").getAll()) as Promise<Row[]>,
		names.includes("vectors") ? (request(tx.objectStore("vectors").getAll()) as Promise<Row[]>) : Promise.resolve([] as Row[]),
		names.includes("vector-moves") ? (request(tx.objectStore("vector-moves").getAllKeys()) as Promise<IDBValidKey[]>) : Promise.resolve([]),
	]);
	const version = db.version;
	db.close();
	const rowsOf = (vision: Row | null, kind: string) =>
		((vision?.[kind] as Row[] | undefined) ?? []).map((r) => ({
			vec: typeof r.vec === "number" ? r.vec : null,
			inline: Array.isArray(r.embedding) || ArrayBuffer.isView(r.embedding),
		}));
	return {
		version,
		stores: names,
		files: files
			.map((f) => {
				const vision = (f.vision ?? null) as Row | null;
				const clip = (vision?.clip ?? null) as Row | null;
				return {
					id: String(f.id),
					faces: rowsOf(vision, "faces"),
					appearance: rowsOf(vision, "appearance"),
					clipInline: !!clip?.embeddings,
					clipTimes: Array.isArray(clip?.times) ? clip.times.length : 0,
					vectors: (vision?.vectors ?? null) as Record<string, { stamp: string; model: string | null; dim: number; count: number }> | null,
				};
			})
			.sort((a, b) => a.id.localeCompare(b.id)),
		blocks: vectors
			.map((b) => ({
				fileId: String(b.fileId),
				kind: String(b.kind),
				stamp: String(b.stamp),
				model: (b.model ?? null) as string | null,
				dim: Number(b.dim),
				count: Number(b.count),
				bytes: Array.from(b.bytes as Uint8Array),
			}))
			.sort((a, b) => `${a.fileId}:${a.kind}`.localeCompare(`${b.fileId}:${b.kind}`)),
		moves: moves.map(String).sort(),
	};
}

/** A file's vectors read back through the store's own reader. */
async function vectorsOf(id: string): Promise<{ faces: number[][]; appearance: number[][]; clip: number[] | null } | null> {
	const vision = (await readLocalSourceWithVectors(id))?.vision;
	if (!vision) return null;
	const embeddings = (rows: unknown[] | undefined) => (rows ?? []).map((r) => Array.from(((r as Row).embedding as number[] | undefined) ?? []));
	return { faces: embeddings(vision.faces), appearance: embeddings(vision.appearance), clip: vision.clip?.embeddings ? Array.from(vision.clip.embeddings) : null };
}

/** The version 1 vision of a file, its face and appearance numbers as packing keeps them when `round`. */
function inlineVision(f: V1File, round: boolean): LocalVisionIndex | null {
	const vision = v1Record(f).vision as LocalVisionIndex | null;
	if (!vision || !round) return vision;
	const r = (rows: unknown[]) =>
		rows.map((row) => {
			const e = (row as Row).embedding;
			return Array.isArray(e) && e.length ? { ...(row as Row), embedding: e.map((x: number) => Math.fround(x)) } : row;
		});
	return { ...vision, ...(vision.faces ? { faces: r(vision.faces) } : {}), ...(vision.appearance ? { appearance: r(vision.appearance) } : {}) };
}

/** The search deps over the files as version 1 kept them, no IndexedDB. */
function inlineDeps(files: V1File[], rounded: string[], query: number[] | null): Partial<LocalSearchDeps> {
	const visions = new Map(files.map((f) => [f.id, inlineVision(f, rounded.includes(f.id))]));
	return {
		listLocalSourceVision: async () => files.map((f) => ({ id: f.id, name: f.name, vision: visions.get(f.id) ?? null })),
		readLocalSource: async (id) => {
			const f = files.find((x) => x.id === id);
			return f ? { name: f.name, vision: visions.get(id) ?? null, transcript: null, transcriptEdits: null } : null;
		},
		embedQuery: async () => (query ? new Float32Array(query) : null),
		fileVectors: async () => {
			throw new Error("the inline files have no blocks to read");
		},
	};
}

/** Look-alikes and a looks-like search over the store, and over the same files kept inline: `rounded` as packing keeps them. */
async function searchedBothWays(files: V1File[], id: string, rounded: string[], query: number[]) {
	const inline = inlineDeps(files, rounded, query);
	const store: Partial<LocalSearchDeps> = { embedQuery: async () => new Float32Array(query) };
	const out: Array<{ store: unknown; inline: unknown }> = [];
	for (const tSec of [null, 1, 10]) out.push({ store: await findSimilarLocal(id, { tSec }), inline: await findSimilarLocal(id, { tSec }, inline) });
	out.push({ store: await searchLocalLibrary("anything at all", { visual: true }, store), inline: await searchLocalLibrary("anything at all", { visual: true }, inline) });
	return out;
}

/** The vision entries of the file's export zip: text, and the `.f32` blocks as byte arrays. */
async function exportVisionEntries(id: string): Promise<Record<string, string | number[]>> {
	const { blob } = await exportLocalSourceBundle(id, { includeFile: false });
	return visionEntriesOf(blob);
}

async function visionEntriesOf(blob: Blob): Promise<Record<string, string | number[]>> {
	const { default: JSZip } = await import("jszip");
	const zip = await JSZip.loadAsync(blob);
	const out: Record<string, string | number[]> = {};
	for (const [name, entry] of Object.entries(zip.files)) {
		if (entry.dir || !name.startsWith("vision/")) continue;
		out[name] = name.endsWith(".f32") ? Array.from(await entry.async("uint8array")) : await entry.async("string");
	}
	return out;
}

/** Export a file with its video, remove it, and import the zip: the file comes back with its data as a new file. */
async function exportRemoveImport(id: string) {
	const { blob, fileName } = await exportLocalSourceBundle(id, { includeFile: true });
	const exported = await visionEntriesOf(blob);
	await deleteLocalSource(id);
	const imported = await importLocalSourceBundle(new File([blob], fileName, { type: "application/zip" }));
	const state = await rawState();
	return {
		imported,
		exported,
		blocks: state.blocks.filter((b) => b.fileId === imported.fileId),
		record: state.files.find((f) => f.id === imported.fileId) ?? null,
		again: await exportVisionEntries(imported.fileId),
	};
}

/** The file's vision as stored: rows point into the vectors store. */
async function readStoredVision(id: string): Promise<LocalVisionIndex | null> {
	return (await readLocalSource(id))?.vision ?? null;
}

/** A resumed run's save: the rows stored now and a few more with their vectors on them, in one write. */
async function appendFaces(id: string, more: Row[], model: string | null): Promise<boolean> {
	const stored = await updateLocalSourceVision(id, (vision) => (vision ? { ...vision, faces: [...(vision.faces ?? []), ...more] } : undefined), {
		models: { faces: model },
	});
	return stored !== undefined;
}

let heldVersion1: IDBDatabase | null = null;
let emits = 0;

Object.assign(window, {
	__guest: {
		mountAccountHub,
		mountProjectSwitcher,
		opened: () => ({ templates: opened, project: useProjectStore.getState().project.name }),
		unmount,
		addLocalFile,
		listLocalSources: () => listLocalSources(),
		deleteLocalSource,
		readBackLocalFile,
		writeLocalTemplate,
		readLocalTemplate,
		listLocalTemplates,
		createLocalPipeline,
		patchLocalPipeline,
		readLocalPipeline,
		listLocalPipelines,
		deleteLocalPipeline,
		accountPipelineBody,
		installGuard: () => {
			const uninstall = installGuestFetchGuard();
			(window as unknown as { __guestUninstall?: () => void }).__guestUninstall = uninstall;
		},
		uninstallGuard: () => (window as unknown as { __guestUninstall?: () => void }).__guestUninstall?.(),
		guardedFetchStatus,
		setLocalSourceTranscript,
		setLocalSourceTranscriptEdits,
		transcriptWordsOf,
		linkLocalSourceMedia,
		sourceIdForMedia,
		setLocalSourceVision,
		listLocalVisionStatuses,
		makeLocalVoice,
		readBackLocalVoice,
		listLocalVoices,
		deleteLocalVoice,
		makeV1Database,
		makeInterruptedDatabase,
		rawState,
		whenLocalVectorsMoved,
		vectorsOf,
		describeLocalVision,
		searchedBothWays,
		exportVisionEntries,
		exportRemoveImport,
		readStoredVision,
		appendFaces,
		localSourcesBlocked,
		/** A tab on the code before the vectors store: version 1 open, never let go. */
		holdVersion1: async () => {
			heldVersion1 = await openRaw(1);
		},
		releaseVersion1: () => {
			heldVersion1?.close();
			heldVersion1 = null;
		},
		watchLocalSources: () => {
			subscribeLocalSources(() => {
				emits += 1;
			});
		},
		localSourceEmits: () => emits,
		/** A newer version opening in another tab: resolves with its version unless this page's connection holds it back. */
		openNewerVersion: async () => {
			const db = await openRaw(3);
			const version = db.version;
			db.close();
			return version;
		},
	},
});
