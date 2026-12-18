import { CLIP_SRC_MERGE_KEY } from "@/lib/bulk-generate/types";
import { useMergeDataStore } from "../stores/merge-data-store";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";

export type FootageKind = "video" | "image" | "audio";

/** The merge column a new footage slot binds to when the clip is not bound yet. */
export function footageMergeKey(kind: FootageKind): string {
	if (kind === "video") return CLIP_SRC_MERGE_KEY;
	if (kind === "image") return "IMAGE";
	return "AUDIO";
}

/**
 * Fetch a My Files / HighLevel pick into the project library.
 *
 * Row videos never live here — they stay on the Merge Data table. This copy is
 * only the authored default the canvas shows, and the fallback generate keeps
 * when a row's URL is blank or unreadable.
 */
export async function importPickedLibraryFile(file: {
	url: string;
	name: string;
	contentType?: string;
}): Promise<string | null> {
	const existing = useProjectStore
		.getState()
		.project.mediaLibrary.items.find((item) => item.originalUrl === file.url);
	if (existing) return existing.id;

	const res = await fetch(file.url);
	if (!res.ok) throw new Error(`Could not download ${file.name}`);
	const blob = await res.blob();
	const before = new Set(
		useProjectStore.getState().project.mediaLibrary.items.map((item) => item.id),
	);
	const imported = await useProjectStore
		.getState()
		.importMedia(
			new File([blob], file.name, {
				type: file.contentType || blob.type || "application/octet-stream",
			}),
		);
	if (!imported.success) {
		throw new Error(imported.error?.message ?? `Could not import ${file.name}`);
	}
	const created =
		useProjectStore
			.getState()
			.project.mediaLibrary.items.find((item) => !before.has(item.id)) ?? null;
	if (!created) return null;
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			mediaLibrary: {
				...state.project.mediaLibrary,
				items: state.project.mediaLibrary.items.map((item) =>
					item.id === created.id ? { ...item, originalUrl: file.url } : item,
				),
			},
		},
	}));
	return created.id;
}

/**
 * Point a clip at a library file and record that URL as the merge fallback.
 *
 * An already-bound clip keeps its key (so a custom column is not rewritten to
 * CLIP_SRC). A new slot binds `CLIP_SRC` / `IMAGE` / `AUDIO` and a video also
 * gets `length: "source"` so a row's clip can set the composition length.
 */
export function setClipLibraryFallback(
	clipId: string,
	kind: FootageKind,
	url: string,
): void {
	const store = useProjectStore.getState();
	const info = store.getClipMergeInfo(clipId);
	const key = info?.key || footageMergeKey(kind);
	if (!info?.key) {
		store.bindClipMergeField(clipId, key);
		if (kind === "video") {
			store.updateClipTiming(clipId, { length: "source", anchor: "start" });
		}
	}
	useShotstackMetadataStore.getState().addMergeEntry({
		find: key,
		replace: url,
		type: kind,
	});
	useMergeDataStore.getState().addColumn(key);
}
