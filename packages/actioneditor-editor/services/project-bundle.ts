/**
 * project-bundle.ts: save a project with its media as one file
 * (`<name>.aeproject.zip`, lib/project-bundle/format.ts) and open one.
 *
 * Export gathers the bytes behind every `src` in the edit: a `local://` item
 * from this browser's store, a `disk://` file from where it sits (desktop
 * app), anything else by its address. Import gives each file with bytes a new
 * home in the store it is handed and rewrites the edit to match; a file
 * listed without bytes keeps its src, so it opens as a placeholder.
 *
 * Where the bytes come from and go to is passed in (`ProjectBundleSource`,
 * `ProjectBundleStore`): the browser's own store by default, the desktop
 * app's library when the app hands that over, and a plain object in tests.
 */

import { localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import { diskMediaIdOf, resolveDiskMedia } from "@/lib/desktop/library-client";
import {
	buildProjectBundle,
	editAssetSrcs,
	PROJECT_BUNDLE_MAX_BYTES,
	type ProjectBundleEntries,
	ProjectBundleError,
	type ProjectBundleMediaInput,
	type ProjectBundleMediaRow,
	projectBundleZipName,
	readProjectBundle,
	rewriteEditSrcs,
} from "@/lib/project-bundle/format";

export interface ProjectBundleFile {
	blob: Blob;
	name: string;
	metadata?: Record<string, unknown> | null;
}

/** Where an export reads a src's bytes. Null means they could not be had. */
export type ProjectBundleSource = (src: string) => Promise<ProjectBundleFile | null>;

export interface ProjectBundleStore {
	newProjectId(): string;
	newMediaId(): string;
	/** Called first with the edit as it came, and again once every file has its new src. */
	writeProject(row: { id: string; name: string; edit: Record<string, unknown> }): Promise<void>;
	/** Keep one media file for the project; false when it could not be kept. */
	saveMedia(projectId: string, mediaId: string, file: ProjectBundleFile): Promise<boolean>;
}

function nameFromSrc(src: string): string {
	try {
		const last = decodeURIComponent(new URL(src).pathname.split("/").filter(Boolean).pop() ?? "");
		if (last) return last;
	} catch {
		/* not an address */
	}
	return src.replace(/^[a-z]+:\/\//i, "").slice(-60) || "file";
}

/** The browser's own answers: `local://` from IndexedDB, `disk://` through the desktop app, the rest by fetching. */
export const defaultProjectBundleSource: ProjectBundleSource = async (src) => {
	const localId = localMediaIdOf(src);
	if (localId) {
		const { loadMediaRecord } = await import("./media-storage");
		const record = await loadMediaRecord(localId).catch(() => null);
		if (!record?.blob) return null;
		const named = record.blob as Blob & { name?: string };
		return { blob: record.blob, name: named.name || localId, metadata: record.metadata as unknown as Record<string, unknown> };
	}
	if (diskMediaIdOf(src)) {
		const link = await resolveDiskMedia(src);
		if (!link || link.missing) return null;
		const res = await fetch(link.url).catch(() => null);
		return res?.ok ? { blob: await res.blob(), name: link.name } : null;
	}
	if (!/^(https?:|blob:|data:)/i.test(src)) return null;
	const res = await fetch(src).catch(() => null);
	return res?.ok ? { blob: await res.blob(), name: nameFromSrc(src) } : null;
};

export interface ProjectExportResult {
	blob: Blob;
	fileName: string;
	/** Files listed without their bytes (too large for the file, or not readable now). */
	withoutBytes: ProjectBundleMediaRow[];
}

export async function exportProjectBundle(
	project: { name: string; edit: Record<string, unknown> },
	opts: { source?: ProjectBundleSource; maxBytes?: number; now?: number } = {},
): Promise<ProjectExportResult> {
	const source = opts.source ?? defaultProjectBundleSource;
	const cap = opts.maxBytes ?? PROJECT_BUNDLE_MAX_BYTES;
	const media: ProjectBundleMediaInput[] = [];
	let total = 0;
	for (const src of editAssetSrcs(project.edit)) {
		const file = await source(src).catch(() => null);
		if (!file) {
			media.push({ src, name: nameFromSrc(src), type: "", size: 0, bytes: null });
			continue;
		}
		const base = { src, name: file.name, type: file.blob.type, size: file.blob.size, metadata: file.metadata ?? null };
		// Past the limit a file is listed, not read: its bytes never enter memory.
		if (total + file.blob.size > cap) {
			media.push({ ...base, bytes: null, missing: "too-large" });
			continue;
		}
		total += file.blob.size;
		media.push({ ...base, bytes: new Uint8Array(await file.blob.arrayBuffer()) });
	}
	const built = buildProjectBundle({ name: project.name, edit: project.edit, media, now: opts.now, maxBytes: cap });
	const { default: JSZip } = await import("jszip");
	const zip = new JSZip();
	for (const [path, entry] of Object.entries(built.entries)) {
		// Video and audio are compressed already: storing them is as small and far quicker.
		zip.file(path, entry, path.startsWith("media/") ? { compression: "STORE" } : { compression: "DEFLATE" });
	}
	const blob = await zip.generateAsync({ type: "blob", streamFiles: true });
	return { blob, fileName: projectBundleZipName(project.name), withoutBytes: built.withoutBytes };
}

export interface ProjectImportResult {
	id: string;
	name: string;
	/** How many media files came with their bytes and were kept. */
	mediaKept: number;
	/** Files the project uses that the file did not hold, or that could not be kept here. */
	withoutBytes: Array<{ src: string; name: string }>;
}

/** The browser's own store: device projects and their media in IndexedDB. */
export async function browserProjectBundleStore(): Promise<ProjectBundleStore> {
	const [{ newLocalTemplateId, writeLocalTemplate }, { saveMediaBlob }] = await Promise.all([import("./local-projects"), import("./media-storage")]);
	return {
		newProjectId: newLocalTemplateId,
		newMediaId: () => crypto.randomUUID(),
		writeProject: async (row) => {
			await writeLocalTemplate(row);
		},
		saveMedia: async (projectId, mediaId, file) => {
			const given = file.metadata ?? {};
			const num = (key: string) => (typeof given[key] === "number" ? (given[key] as number) : 0);
			try {
				await saveMediaBlob(projectId, mediaId, file.blob, {
					duration: num("duration"),
					width: num("width"),
					height: num("height"),
					frameRate: num("frameRate"),
					codec: typeof given.codec === "string" ? given.codec : "",
					sampleRate: num("sampleRate"),
					channels: num("channels"),
					fileSize: file.blob.size,
				});
				return true;
			} catch {
				return false;
			}
		},
	};
}

/** Open a project file as a new project. Throws a sentence for the person when the file is not one. */
export async function importProjectBundle(zipFile: Blob, opts: { store?: ProjectBundleStore } = {}): Promise<ProjectImportResult> {
	const { default: JSZip } = await import("jszip");
	let zip: InstanceType<typeof JSZip>;
	try {
		zip = await JSZip.loadAsync(await zipFile.arrayBuffer());
	} catch {
		throw new ProjectBundleError("This file cannot be opened as a zip.");
	}
	const entries: ProjectBundleEntries = {};
	for (const [path, file] of Object.entries(zip.files)) {
		if (file.dir) continue;
		if (path === "manifest.json" || path === "template.json") entries[path] = await file.async("string");
		else if (/^media\/[A-Za-z0-9._-]+$/.test(path)) entries[path] = await file.async("uint8array");
	}
	const bundle = readProjectBundle(entries);
	const store = opts.store ?? (await browserProjectBundleStore());
	const id = store.newProjectId();
	// The project exists before its media: a store that keeps media beside the project needs somewhere to put it.
	await store.writeProject({ id, name: bundle.name, edit: bundle.edit });

	const moved = new Map<string, string>();
	const withoutBytes: Array<{ src: string; name: string }> = [];
	for (const item of bundle.media) {
		if (!item.bytes) {
			withoutBytes.push({ src: item.src, name: item.name });
			continue;
		}
		const mediaId = store.newMediaId();
		const blob = new File([item.bytes as BlobPart], item.name, { type: item.type });
		const kept = await store.saveMedia(id, mediaId, { blob, name: item.name, metadata: item.metadata ?? null });
		if (kept) moved.set(item.src, localMediaUrl(mediaId));
		else withoutBytes.push({ src: item.src, name: item.name });
	}
	if (moved.size) await store.writeProject({ id, name: bundle.name, edit: rewriteEditSrcs(bundle.edit, moved) });
	return { id, name: bundle.name, mediaKept: moved.size, withoutBytes };
}
