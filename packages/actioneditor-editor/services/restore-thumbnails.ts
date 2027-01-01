/**
 * Library tiles and the timeline filmstrip come from thumbnails drawn when a
 * file is imported. They live only on the in-memory media item: a saved edit
 * does not carry them, so a project that is opened again (a browser-saved
 * guest project, a template from the backend) has every video with its file
 * and no pictures, and the clip shows as a plain bar. This draws them again
 * for any item that has its file and none of its own, once the file is there.
 *
 * What was drawn is known by the file, not by the item: unsaved changes that
 * are brought back come as a project of their own, with new items for the very
 * files that are here (`withFilesHere`), and show the same pictures.
 */

type ThumbnailItem = {
	id: string;
	type: string;
	blob: Blob | null;
	thumbnailUrl: string | null;
	filmstripThumbnails?: readonly { timestamp: number; url: string }[];
	isPlaceholder?: boolean;
};

type Drawn = readonly { timestamp: number; dataUrl: string }[];

/** Items that have a file to draw from and no thumbnails. Not those whose file gave none when it was tried. */
export function itemsMissingThumbnails<T extends ThumbnailItem>(
	items: readonly T[],
	drawn: WeakMap<Blob, Drawn>,
): T[] {
	return items.filter(
		(item) =>
			(item.type === "video" || item.type === "image") &&
			!!item.blob &&
			!item.isPlaceholder &&
			!item.thumbnailUrl &&
			!item.filmstripThumbnails?.length &&
			drawn.get(item.blob)?.length !== 0,
	);
}

/**
 * The items with the drawn thumbnails on each that has the file they were drawn
 * from, or null when none has it any more, or all got thumbnails meanwhile.
 */
export function withThumbnails<T extends ThumbnailItem>(
	items: readonly T[],
	blob: Blob,
	thumbs: Drawn,
): T[] | null {
	if (thumbs.length === 0) return null;
	let hit = false;
	const next = items.map((item) => {
		if (item.blob !== blob || item.thumbnailUrl || item.filmstripThumbnails?.length) {
			return item;
		}
		hit = true;
		return {
			...item,
			thumbnailUrl: thumbs[0].dataUrl,
			filmstripThumbnails: thumbs.map((t) => ({ timestamp: t.timestamp, url: t.dataUrl })),
		};
	});
	return hit ? next : null;
}

type StoreLike<T extends ThumbnailItem> = {
	getState: () => { project: { mediaLibrary: { items: readonly T[] } } };
	setState: (patch: { project: never }) => void;
	subscribe: (listener: (state: { project: { mediaLibrary: { items: readonly T[] } } }) => void) => () => void;
};

/**
 * Watch the project's media and draw thumbnails for items missing them, one
 * file at a time. Covers a file present at load (browser-saved media) and one
 * that lands later (a remote video's background download). The patch leaves
 * `modifiedAt` alone: nothing the user made changed, and the save does not
 * keep thumbnails. Returns the unsubscribe.
 */
export function watchMissingThumbnails<T extends ThumbnailItem>(
	store: StoreLike<T>,
	draw: (blob: Blob, type: "video" | "image") => Promise<Drawn>,
): () => void {
	const drawn = new WeakMap<Blob, Drawn>();
	let running = false;
	let stopped = false;

	const run = async () => {
		if (running || stopped) return;
		running = true;
		try {
			for (;;) {
				if (stopped) return;
				const [item] = itemsMissingThumbnails(store.getState().project.mediaLibrary.items, drawn);
				if (!item?.blob) return;
				const blob = item.blob;
				let thumbs = drawn.get(blob);
				if (!thumbs) {
					try {
						thumbs = await draw(blob, item.type as "video" | "image");
					} catch {
						// Best effort: the clip still plays and previews without them.
						thumbs = [];
					}
					drawn.set(blob, thumbs);
				}
				if (stopped) return;
				const project = store.getState().project;
				const items = withThumbnails(project.mediaLibrary.items, blob, thumbs);
				if (items) {
					store.setState({
						project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } as never,
					});
				}
			}
		} finally {
			running = false;
		}
	};

	let lastItems = store.getState().project?.mediaLibrary.items;
	const unsubscribe = store.subscribe((state) => {
		const items = state.project?.mediaLibrary.items;
		if (items === lastItems) return;
		lastItems = items;
		void run();
	});
	void run();
	return () => {
		stopped = true;
		unsubscribe();
	};
}
