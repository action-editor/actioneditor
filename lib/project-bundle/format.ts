/**
 * The project file: one editor project with the media it uses, as the entries
 * of a zip named `<name>.aeproject.zip`.
 *
 *   manifest.json    what this is, and one row per media item
 *   template.json    the edit (the same JSON the editor saves)
 *   media/001-<name> each media item's bytes
 *
 * It is how a project made on the web opens in the desktop app with no
 * network, and how one computer hands a project to another. The edit keeps
 * the srcs it had; the manifest says which entry holds each src's bytes, and
 * an import gives each a new home and rewrites the edit (`rewriteEditSrcs`).
 *
 * An item too large for the file, or whose bytes could not be read, is still
 * listed, with no entry: the import shows it as a placeholder to point at.
 *
 * Pure: no DOM, no zip library. `buildProjectBundle` turns a project into
 * `path → text | bytes`; `readProjectBundle` turns those back.
 */

export const PROJECT_BUNDLE_FORMAT = "actioneditor.project-bundle";
export const PROJECT_BUNDLE_VERSION = 1;
/** Ends a project file's name, before `.zip`. */
export const PROJECT_BUNDLE_SUFFIX = ".aeproject";
/** Media beyond this total is listed without its bytes: a zip is built in memory. */
export const PROJECT_BUNDLE_MAX_BYTES = 1024 * 1024 * 1024;

export type ProjectBundleEntry = string | Uint8Array;
export type ProjectBundleEntries = Record<string, ProjectBundleEntry>;

export class ProjectBundleError extends Error {}

export interface ProjectBundleMediaInput {
	/** The src as the edit has it (`local://…`, `disk://…`, an https address). */
	src: string;
	name: string;
	type: string;
	size: number;
	/** Null when the bytes could not be read (a moved file, an address that did not answer). */
	bytes: Uint8Array | null;
	/** Why there are no bytes, when the caller already knows (it left a file out for its size). */
	missing?: ProjectBundleMissing;
	metadata?: Record<string, unknown> | null;
}

export type ProjectBundleMissing = "too-large" | "unavailable";

export interface ProjectBundleMediaRow {
	src: string;
	name: string;
	type: string;
	size: number;
	/** The entry holding the bytes, or null when the file is listed without them. */
	path: string | null;
	missing?: ProjectBundleMissing;
	metadata?: Record<string, unknown> | null;
}

export interface ProjectBundleManifest {
	format: typeof PROJECT_BUNDLE_FORMAT;
	version: number;
	name: string;
	exportedAt: string;
	media: ProjectBundleMediaRow[];
}

export interface ProjectBundleMedia extends ProjectBundleMediaRow {
	bytes: Uint8Array | null;
}

export interface ReadProjectBundle {
	name: string;
	edit: Record<string, unknown>;
	media: ProjectBundleMedia[];
	exportedAt: string;
}

/** A project's name as a file name every system accepts. */
export function projectBundleBaseName(name: string): string {
	const safe = name
		.replace(/[<>:"/\\|?*\p{Cc}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[. ]+$/, "")
		.slice(0, 80)
		.trim();
	return safe || "Untitled";
}

export function projectBundleZipName(name: string): string {
	return `${projectBundleBaseName(name)}${PROJECT_BUNDLE_SUFFIX}.zip`;
}

export function isProjectBundleName(fileName: string): boolean {
	return fileName.toLowerCase().endsWith(`${PROJECT_BUNDLE_SUFFIX}.zip`);
}

function entryName(index: number, name: string): string {
	const clean = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(-80) || "file";
	return `media/${String(index + 1).padStart(3, "0")}-${clean}`;
}

export interface BuildProjectBundleInput {
	name: string;
	edit: Record<string, unknown>;
	media: readonly ProjectBundleMediaInput[];
	now?: number;
	maxBytes?: number;
}

export interface BuiltProjectBundle {
	entries: ProjectBundleEntries;
	manifest: ProjectBundleManifest;
	/** The rows written without their bytes, for the note shown after an export. */
	withoutBytes: ProjectBundleMediaRow[];
}

export function buildProjectBundle(input: BuildProjectBundleInput): BuiltProjectBundle {
	if (!input.edit || typeof input.edit !== "object") throw new ProjectBundleError("A project file needs a project.");
	const cap = input.maxBytes ?? PROJECT_BUNDLE_MAX_BYTES;
	const entries: ProjectBundleEntries = {};
	const rows: ProjectBundleMediaRow[] = [];
	const seen = new Set<string>();
	let total = 0;
	input.media.forEach((item, index) => {
		// One row per src: two clips cut from one file share its bytes.
		if (!item.src || seen.has(item.src)) return;
		seen.add(item.src);
		const row: ProjectBundleMediaRow = {
			src: item.src,
			name: item.name || "file",
			type: item.type || "",
			size: item.bytes ? item.bytes.byteLength : item.size || 0,
			path: null,
			...(item.metadata ? { metadata: item.metadata } : {}),
		};
		if (!item.bytes) row.missing = item.missing ?? "unavailable";
		else if (total + item.bytes.byteLength > cap) row.missing = "too-large";
		else {
			row.path = entryName(index, row.name);
			entries[row.path] = item.bytes;
			total += item.bytes.byteLength;
		}
		rows.push(row);
	});
	const manifest: ProjectBundleManifest = {
		format: PROJECT_BUNDLE_FORMAT,
		version: PROJECT_BUNDLE_VERSION,
		name: String(input.name || "Untitled").slice(0, 200),
		exportedAt: new Date(input.now ?? Date.now()).toISOString(),
		media: rows,
	};
	entries["manifest.json"] = `${JSON.stringify(manifest, null, "\t")}\n`;
	entries["template.json"] = JSON.stringify(input.edit);
	return { entries, manifest, withoutBytes: rows.filter((row) => !row.path) };
}

function text(entry: ProjectBundleEntry | undefined): string | null {
	if (entry === undefined) return null;
	return typeof entry === "string" ? entry : new TextDecoder().decode(entry);
}

export function readProjectBundle(entries: ProjectBundleEntries): ReadProjectBundle {
	const manifestText = text(entries["manifest.json"]);
	if (manifestText === null) throw new ProjectBundleError("This is not an Action Editor project file (it has no manifest).");
	let manifest: Partial<ProjectBundleManifest>;
	try {
		manifest = JSON.parse(manifestText) as Partial<ProjectBundleManifest>;
	} catch {
		throw new ProjectBundleError("This project file's manifest cannot be read.");
	}
	if (manifest?.format !== PROJECT_BUNDLE_FORMAT) throw new ProjectBundleError("This is not an Action Editor project file.");
	if (typeof manifest.version !== "number" || manifest.version > PROJECT_BUNDLE_VERSION) {
		throw new ProjectBundleError("This project file was made by a newer Action Editor. Update the app to open it.");
	}
	const editText = text(entries["template.json"]);
	let edit: unknown = null;
	try {
		edit = editText === null ? null : JSON.parse(editText);
	} catch {
		/* handled below */
	}
	if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new ProjectBundleError("This project file has no project in it.");

	const media: ProjectBundleMedia[] = [];
	for (const raw of Array.isArray(manifest.media) ? manifest.media : []) {
		if (!raw || typeof raw.src !== "string" || !raw.src) continue;
		// Only an entry under media/, named plainly: a path is never followed out of the file.
		const safePath = typeof raw.path === "string" && /^media\/[A-Za-z0-9._-]+$/.test(raw.path) && !raw.path.includes("..") ? raw.path : null;
		const entry = safePath ? entries[safePath] : undefined;
		const bytes = entry === undefined ? null : typeof entry === "string" ? new TextEncoder().encode(entry) : entry;
		media.push({
			src: raw.src,
			name: typeof raw.name === "string" && raw.name ? raw.name : "file",
			type: typeof raw.type === "string" ? raw.type : "",
			size: bytes ? bytes.byteLength : typeof raw.size === "number" ? raw.size : 0,
			path: bytes ? safePath : null,
			...(bytes ? {} : { missing: raw.missing === "too-large" ? ("too-large" as const) : ("unavailable" as const) }),
			...(raw.metadata && typeof raw.metadata === "object" ? { metadata: raw.metadata } : {}),
			bytes,
		});
	}
	return {
		name: typeof manifest.name === "string" && manifest.name ? manifest.name : "Untitled",
		edit: edit as Record<string, unknown>,
		media,
		exportedAt: typeof manifest.exportedAt === "string" ? manifest.exportedAt : "",
	};
}

/**
 * The edit with every string that is exactly one of `map`'s keys replaced by
 * its value, at any depth. An import uses it to point the edit at the new
 * homes of its media. The input is not changed.
 */
export function rewriteEditSrcs<T>(edit: T, map: ReadonlyMap<string, string>): T {
	if (!map.size) return edit;
	const walk = (value: unknown): unknown => {
		if (typeof value === "string") return map.get(value) ?? value;
		if (Array.isArray(value)) return value.map(walk);
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, inner] of Object.entries(value)) out[key] = walk(inner);
			return out;
		}
		return value;
	};
	return walk(edit) as T;
}

/**
 * The media an edit uses: every distinct string kept under a key named `src`,
 * at any depth, in the order met. Other addresses in an edit (a font, a link
 * in a caption) are not media and are left where they are.
 */
export function editAssetSrcs(edit: unknown): string[] {
	const out = new Set<string>();
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) value.forEach(walk);
		else if (value && typeof value === "object") {
			for (const [key, inner] of Object.entries(value)) {
				if (key === "src" && typeof inner === "string" && inner) out.add(inner);
				else walk(inner);
			}
		}
	};
	walk(edit);
	return [...out];
}

/** Every distinct src string in an edit that `wanted` accepts, in the order met. */
export function editSrcs(edit: unknown, wanted: (value: string) => boolean): string[] {
	const out = new Set<string>();
	const walk = (value: unknown): void => {
		if (typeof value === "string") {
			if (wanted(value)) out.add(value);
		} else if (Array.isArray(value)) value.forEach(walk);
		else if (value && typeof value === "object") Object.values(value).forEach(walk);
	};
	walk(edit);
	return [...out];
}
