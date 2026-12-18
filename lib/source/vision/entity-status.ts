/**
 * How far an avatar's or object's photos are indexed, for its Vision Index
 * button. Pure.
 */

export interface EntityPhotoCounts {
	/** Photos the avatar or object has. */
	photos: number;
	indexed: number;
	running: number;
	failed: number;
	phase: "empty" | "none" | "partial" | "running" | "done";
}

export function entityPhotoCounts(
	files: ReadonlyArray<{ provider: string; fileId: string }>,
	rows: ReadonlyArray<{ provider?: unknown; provider_file_id?: unknown; status?: unknown }>,
): EntityPhotoCounts {
	const statusByKey = new Map<string, string>();
	for (const row of rows) {
		statusByKey.set(`${String(row.provider)}::${String(row.provider_file_id)}`, String(row.status ?? ""));
	}
	let indexed = 0;
	let running = 0;
	let failed = 0;
	for (const f of files) {
		const status = statusByKey.get(`${f.provider}::${f.fileId}`);
		if (status === "done") indexed++;
		else if (status === "running") running++;
		else if (status === "failed") failed++;
	}
	const photos = files.length;
	const phase =
		photos === 0
			? "empty"
			: running > 0
				? "running"
				: indexed === photos
					? "done"
					: indexed > 0 || failed > 0
						? "partial"
						: "none";
	return { photos, indexed, running, failed, phase };
}

/** What the button says. */
export function entityPhotoLabel(c: EntityPhotoCounts): string {
	if (c.phase === "done") return c.photos === 1 ? "Photo indexed" : `${c.photos} photos indexed`;
	if (c.phase === "running") return `Indexing photos · ${c.indexed} of ${c.photos}`;
	if (c.phase === "partial") return `Vision Index · ${c.indexed} of ${c.photos} photos done`;
	return c.photos === 1 ? "Vision Index this photo" : `Vision Index ${c.photos} photos`;
}
