/**
 * Which editor files an AI Studio install still has to copy (src/routes/api/setup/assets.ts).
 *
 * Each copied file leaves a marker object in the bucket's `_held/` folder, named after the file's
 * path and SHA-256 together, so a marker says "this path holds this version". The route lists that
 * folder to see what is held. A listing reads the storage table directly and is current at once.
 *
 * The old way kept one `_manifest.json`, read back and rewritten after every batch. Cloud storage
 * served that read 30–60 s stale, so the page's back-to-back batches saved over each other: the
 * copies landed but the list lost them, and the page kept asking for files it held (2026-12-07).
 * An install copied that way still has the file; it counts too, so it does not copy everything
 * again, but nothing writes it any more.
 */

export const HELD_FOLDER = "_held";
export const LEGACY_MANIFEST = "_manifest.json";

export type EditorFile = { path: string; size: number; sha256: string };

/** The marker's name for one path at one version: hex SHA-256 of "path\nsha256". */
export async function heldMarkerName(file: Pick<EditorFile, "path" | "sha256">): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${file.path}\n${file.sha256}`));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The files not yet held, in list order: no marker for this version, and the old list (if any)
 * does not name this version either.
 */
export async function pendingEditorFiles(
	files: readonly EditorFile[],
	markers: ReadonlySet<string>,
	legacy: Readonly<Record<string, string>> = {},
): Promise<EditorFile[]> {
	const out: EditorFile[] = [];
	for (const f of files) {
		if (legacy[f.path] === f.sha256) continue;
		if (markers.has(await heldMarkerName(f))) continue;
		out.push(f);
	}
	return out;
}
