import { apiAuthHeaders } from "@/lib/auth/api-headers";
import { BROWSE_PAGE, fetchAllBrowsePages } from "@/lib/util/browse-all-pages";
import { foldersBeforeFiles } from "@/lib/bulk-generate/source-parts";
import {
	createFolderInSource,
	SHARED_STORAGE_SOURCE_ID,
	type CloudSourceProvider,
	type SourceProvider,
	uploadToSource,
} from "../services/pipeline-source-upload";
import {
	type LibraryFileKind,
	libraryFileKind,
	libraryItemDisplayName,
} from "./library-file-kind";

export type TreeSource = {
	provider: CloudSourceProvider;
	id: string;
	name: string;
};

export type BrowseEntry = {
	id: string;
	type: "file" | "folder";
	name: string;
	url?: string | null;
	contentType?: string;
	size?: number;
	kind: LibraryFileKind | null;
};

/** The folder id of a source's root: "" for every provider. */
export function rootFolderId(_provider: SourceProvider): string {
	return "";
}

export async function loadLibrarySources(): Promise<TreeSource[]> {
	// Included Storage (this install's Supabase) is no longer offered.
	const next: TreeSource[] = [
		{
			provider: "SharedStorage",
			id: SHARED_STORAGE_SOURCE_ID,
			name: "My Files",
		},
	];
	try {
		const ghlRes = await fetch("/api/ghl/locations/mine", {
			credentials: "include",
			headers: apiAuthHeaders(),
		});
		const ghl = (await ghlRes.json().catch(() => ({}))) as {
			locations?: Array<{ location_id: string; location_name: string }>;
		};
		for (const loc of ghl.locations ?? []) {
			next.push({
				provider: "HighLevel",
				id: loc.location_id,
				name: loc.location_name,
			});
		}
	} catch {
		/* My Files still works */
	}
	return next;
}

function browseUrl(src: TreeSource, folderId: string, offset: number): string {
	const qs = new URLSearchParams({
		limit: String(BROWSE_PAGE),
		offset: String(offset),
	});
	if (src.provider === "SharedStorage") {
		if (folderId) qs.set("parent_id", folderId);
		return `/api/ghl/media/browse-shared?${qs}`;
	}
	qs.set("location_id", src.id);
	if (folderId) qs.set("parent_id", folderId);
	return `/api/ghl/media/browse?${qs}`;
}

function mapBrowseItems(
	raw: Array<Record<string, unknown>>,
): BrowseEntry[] {
	return raw
		.map((it) => {
			const type =
				it.type === "folder" ? ("folder" as const) : ("file" as const);
			const url = it.url ? String(it.url) : null;
			const contentType = it.contentType ? String(it.contentType) : undefined;
			const name = libraryItemDisplayName({
				name: it.name ? String(it.name) : undefined,
				title: it.title ? String(it.title) : undefined,
				url,
				extension: it.extension ? String(it.extension) : undefined,
			});
			const kind =
				type === "folder" ? null : libraryFileKind(name, contentType, url);
			return {
				id: String(it.id || ""),
				type,
				name,
				url,
				contentType,
				size: typeof it.size === "number" ? it.size : undefined,
				kind,
			};
		})
		.filter((it) => it.id);
}

export async function listSourceItems(
	src: TreeSource,
	folderId: string,
): Promise<BrowseEntry[]> {
	const { items } = await fetchAllBrowsePages(
		(offset) => browseUrl(src, folderId, offset),
		{ headers: apiAuthHeaders() },
	);
	return foldersBeforeFiles(mapBrowseItems(items));
}

export async function persistLibraryImage(
	_src: TreeSource,
	item: BrowseEntry,
): Promise<{ url: string; name: string }> {
	if (!item.url) throw new Error(`${item.name} has no downloadable URL`);
	return { url: item.url, name: item.name };
}

export async function uploadLibraryImage(
	src: TreeSource,
	parentFolderId: string,
	file: File,
): Promise<BrowseEntry> {
	if (libraryFileKind(file.name, file.type) !== "image") {
		throw new Error(`${file.name} is not an image.`);
	}
	const up = await uploadToSource({
		provider: src.provider,
		sourceId: src.id,
		parentFolderId,
		file,
	});
	return {
		id: up.fileId,
		type: "file",
		name: up.name,
		url: up.url ?? null,
		contentType: up.contentType || file.type || "image/jpeg",
		kind: "image",
	};
}

export async function createLibraryFolder(
	src: TreeSource,
	parentFolderId: string,
	name: string,
): Promise<void> {
	await createFolderInSource({
		provider: src.provider,
		sourceId: src.id,
		parentFolderId,
		name,
	});
}
