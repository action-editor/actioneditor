"use client";

/**
 * cloud-source-bundle.ts — "Export data" for a file kept in the cloud: read
 * what is saved about it a section at a time (GET /api/media/export), and zip
 * it in the same format a file on This computer exports, optionally with the
 * video itself. The shapes are in lib/source/export/cloud-bundle.ts.
 */

import { BundleError, bundleZipName } from "@/lib/source/bundle/format";
import { buildCloudBundle, type CloudFileSections, cloudSectionsHaveData } from "@/lib/source/export/cloud-bundle";
import { BUNDLE_MEDIA_MAX_BYTES } from "./local-source-bundle";

export interface CloudExportFile {
	provider: string;
	fileId: string;
	sourceId?: string;
	name: string;
	size?: number;
	type?: string;
	url?: string;
}

const WHOLE = ["file", "transcript", "cards", "speakers"] as const;
const PAGED = ["faces", "appearance", "objects", "text", "tags", "moments", "turns", "matches"] as const;
/** Pages of one section before giving up: 400,000 rows. */
const MAX_PAGES = 100;

type Fetch = typeof fetch;

async function section(file: CloudExportFile, name: string, offset: number, doFetch: Fetch): Promise<{ data?: unknown; rows?: Array<Record<string, unknown>>; next?: number | null }> {
	const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId, section: name, offset: String(offset) });
	if (file.sourceId) q.set("sourceId", file.sourceId);
	const res = await doFetch(`/api/media/export?${q}`, { credentials: "same-origin", cache: "no-store" });
	if (res.status === 401) throw new BundleError("Sign in to export this file's data.");
	if (res.status === 404) throw new BundleError("That file could not be found, or it is not shared with you.");
	if (!res.ok) throw new BundleError("The file's data could not be read. Try again in a moment.");
	return (await res.json()) as { data?: unknown; rows?: Array<Record<string, unknown>>; next?: number | null };
}

/** Everything saved about a cloud file. `onStep` is told each section as it is read. */
export async function readCloudFileSections(
	file: CloudExportFile,
	opts: { onStep?: (name: string) => void; fetch?: Fetch } = {},
): Promise<CloudFileSections> {
	const doFetch = opts.fetch ?? fetch;
	const out: CloudFileSections = { rows: {} };
	for (const name of WHOLE) {
		opts.onStep?.(name);
		const { data } = await section(file, name, 0, doFetch);
		if (name === "file") out.file = (data ?? null) as CloudFileSections["file"];
		else if (name === "transcript") out.transcript = (data ?? null) as CloudFileSections["transcript"];
		else if (name === "cards") out.cards = (data ?? null) as CloudFileSections["cards"];
		else out.speakers = (Array.isArray(data) ? data : []) as CloudFileSections["speakers"];
	}
	for (const name of PAGED) {
		opts.onStep?.(name);
		const rows: Array<Record<string, unknown>> = [];
		let offset: number | null = 0;
		for (let page = 0; offset !== null && page < MAX_PAGES; page++) {
			const answer = await section(file, name, offset, doFetch);
			rows.push(...(answer.rows ?? []));
			offset = typeof answer.next === "number" ? answer.next : null;
		}
		(out.rows as Record<string, Array<Record<string, unknown>>>)[name] = rows;
	}
	return out;
}

export interface CloudExportResult {
	blob: Blob;
	fileName: string;
	includedFile: boolean;
	hasData: boolean;
}

/** Whether the video is small enough to go in a zip made in the browser. */
export function cloudCanIncludeFile(file: CloudExportFile): boolean {
	return !!file.url && (!file.size || file.size <= BUNDLE_MEDIA_MAX_BYTES);
}

/** Build the zip. Throws a sentence for the person. */
export async function exportCloudSourceBundle(
	file: CloudExportFile,
	opts: { includeFile: boolean; onStep?: (name: string) => void; fetch?: Fetch },
): Promise<CloudExportResult> {
	const sections = await readCloudFileSections(file, opts);
	const hasData = cloudSectionsHaveData(sections);
	if (!hasData && !opts.includeFile) {
		throw new BundleError("This file has no transcript or vision index yet, so there is nothing to export.");
	}
	let media: Blob | null = null;
	if (opts.includeFile) {
		const url = file.url || String(sections.file?.url ?? "");
		if (!url) throw new BundleError("This file has no address to download it from. Export the data alone.");
		opts.onStep?.("video");
		try {
			const res = await (opts.fetch ?? fetch)(url);
			if (!res.ok) throw new Error(String(res.status));
			media = await res.blob();
		} catch {
			throw new BundleError("The video could not be downloaded into the zip. Export the data alone and download the video separately.");
		}
		if (media.size > BUNDLE_MEDIA_MAX_BYTES) {
			throw new BundleError("This video is too large to put in a zip here. Export the data alone and download the video separately.");
		}
	}
	const built = buildCloudBundle(
		sections,
		{ name: file.name, size: media?.size ?? file.size, type: file.type || media?.type },
		{ includeMedia: !!media },
	);
	const { default: JSZip } = await import("jszip");
	const zip = new JSZip();
	for (const [path, entry] of Object.entries(built.entries)) zip.file(path, entry, { compression: "DEFLATE" });
	if (built.mediaPath && media) zip.file(built.mediaPath, media, { compression: "STORE" });
	opts.onStep?.("zip");
	const blob = await zip.generateAsync({ type: "blob", streamFiles: true });
	return { blob, fileName: bundleZipName(built.manifest.file.name), includedFile: !!built.mediaPath, hasData };
}
