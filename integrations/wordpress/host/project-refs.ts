/**
 * Projects saved on a WordPress site: the pure rules (no browser, no network),
 * so they can be tested on their own. ./project-sync.ts does the work.
 *
 * ── How a site project is kept ──────────────────────────────────────────────
 *
 * The editor in WordPress mode is the guest editor: it saves a "local
 * template" (`local_…`, IndexedDB) and names its media `local://<blob id>`
 * (packages/actioneditor-editor/services/local-projects.ts). That stays exactly as it
 * is and is the DRAFT: every save writes it first, so a closed tab or an ended
 * site session loses nothing. A site project is that draft BOUND to a project
 * on the site (a small map per site in localStorage: project id → local id,
 * the site `modified` it was last in step with, and when).
 *
 * After the draft is written (the host's save, manual or automatic), the
 * draft goes to the site:
 *
 *   - a bound project: PUT /projects/{id} {edit, ifModified: <modified we last
 *     had>}. 409 means someone else saved since: the editor shows "Someone
 *     else saved this project" (Reload theirs / Save mine as a copy) and sends
 *     nothing more until the person picks. Autosave goes through the same call,
 *     so it can never overwrite either.
 *   - a new project (started in WordPress from a file or blank, a clone, a
 *     new template): POST /projects on its first save, then bound.
 *   - a viewer's copy: never sent. "Save a copy" POSTs it as their own.
 *   - any other local draft (made in the guest editor): stays on this
 *     computer until the person presses "Save to the site".
 *
 * ── Media ───────────────────────────────────────────────────────────────────
 *
 * `local://<id>` names a blob that exists only in this browser, so it cannot
 * go to the site: another person on another computer could not open it. The
 * edit sent to the site names Media Library files instead:
 *
 *     wpmedia://<attachment id>?size=<bytes>[&name=<file title, URI-encoded>]
 *
 * The attachment id is the stable name; the size keys this browser's cache
 * (a file replaced under the same id gets a new size, so it is fetched again);
 * the name is only what the media library and timeline show.
 * Not the file's public URL: uploads are served without CORS headers, so the
 * editor (another origin) can only read the bytes through the plugin's
 * /media/{id}/file route with the session token, and a URL would tie the
 * project to one address of the site.
 *
 * Going to the site, each `local://<id>` becomes:
 *   - `wpa_<site>_<attachment>_<size>`: a blob fetched from this site: its ref.
 *   - a blob the person added from the site's Media Library: its ref (a map
 *     blob id → attachment, kept per site).
 *   - a file from this computer: uploaded to the Media Library first (needs
 *     `can.upload`), then its ref. Without upload rights it stays `local://`
 *     and the editor says others will not see that clip.
 *
 * Opening from the site, each `wpmedia://` ref becomes `local://<id>` again:
 * a blob this browser already holds for that attachment and size, or the
 * bytes fetched through the plugin into `openreel-db` under
 * `wpa_<site>_<attachment>_<size>` (the cache: reopening fetches nothing).
 * The host then puts the blobs back with attachLocalMediaBlobs, the same seam
 * as any local template, and the save path is unchanged.
 *
 * ── Draft or site, on open ──────────────────────────────────────────────────
 *
 * The draft has changes the site does not (saved after the last good sync):
 *   - the site has not changed since: open the draft (it is newer), and say so.
 *   - the site changed too: ask which one to open. Opening the draft and saving
 *     then meets the 409 above.
 * Otherwise the site's copy opens.
 */

import type { WpProjectAccess } from "./site-client";

export const WP_MEDIA_SCHEME = "wpmedia://";

/** A template id that names a site project in the address: `wpp_<project id>`. */
export const WP_PROJECT_PREFIX = "wpp_";

export interface WpMediaRef {
	id: number;
	/** Bytes; 0 when the ref did not say. */
	size: number;
	/** The file's title, for the library and timeline labels. */
	name?: string;
}

/** A short, stable key for one site (its REST base), safe inside a blob id. */
export function wpSiteKey(rest: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < rest.length; i++) {
		h ^= rest.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36);
}

export function wpMediaRef(ref: WpMediaRef): string {
	const name = ref.name ? encodeURIComponent(ref.name.slice(0, 120)) : "";
	return `${WP_MEDIA_SCHEME}${ref.id}?size=${Math.max(0, ref.size)}${name ? `&name=${name}` : ""}`;
}

/** One ref in any text: id, then size, then name (encodeURIComponent's characters only, so it never ends a JSON string). */
const REF_SOURCE = "wpmedia:\\/\\/(\\d+)(?:\\?size=(\\d+))?(?:&name=([A-Za-z0-9%._~!*'()-]*))?";

function refFromMatch(id: string, size: string | undefined, name: string | undefined): WpMediaRef {
	const ref: WpMediaRef = { id: Number(id), size: Number(size ?? 0) || 0 };
	if (name) {
		try {
			ref.name = decodeURIComponent(name);
		} catch {
			// A broken name is only a label.
		}
	}
	return ref;
}

export function parseWpMediaRef(src: string | null | undefined): WpMediaRef | null {
	const m = typeof src === "string" ? new RegExp(`^${REF_SOURCE}$`).exec(src.trim()) : null;
	if (!m) return null;
	const ref = refFromMatch(m[1], m[2], m[3]);
	return ref.id > 0 ? ref : null;
}

/** The blob id this browser caches an attachment's bytes under. */
export function wpCachedMediaId(siteKey: string, ref: WpMediaRef): string {
	return `wpa_${siteKey}_${ref.id}_${ref.size}`;
}

/** The attachment a cached blob id came from, when it is this site's. */
export function parseWpCachedMediaId(id: string, siteKey: string): WpMediaRef | null {
	const m = /^wpa_([a-z0-9]+)_(\d+)_(\d+)$/.exec(id);
	if (!m || m[1] !== siteKey) return null;
	return { id: Number(m[2]), size: Number(m[3]) };
}

/** `wpp_<n>` → n. */
export function wpProjectIdOf(templateId: string | null | undefined): number | null {
	if (!templateId?.startsWith(WP_PROJECT_PREFIX)) return null;
	const n = Number(templateId.slice(WP_PROJECT_PREFIX.length));
	return Number.isInteger(n) && n > 0 ? n : null;
}

export function wpProjectTemplateId(projectId: number): string {
	return `${WP_PROJECT_PREFIX}${projectId}`;
}

const LOCAL_SRC_RE = /local:\/\/([A-Za-z0-9_-]+)/g;
const WP_SRC_RE = new RegExp(REF_SOURCE, "g");

/** Every blob id the edit names with `local://`, in order, once each. */
export function localIdsInEdit(edit: unknown): string[] {
	const out = new Set<string>();
	for (const m of JSON.stringify(edit ?? null).matchAll(LOCAL_SRC_RE)) out.add(m[1]);
	return [...out];
}

/** Every Media Library file the edit names, once each (by id and size). */
export function wpRefsInEdit(edit: unknown): WpMediaRef[] {
	const out = new Map<string, WpMediaRef>();
	for (const m of JSON.stringify(edit ?? null).matchAll(WP_SRC_RE)) {
		const ref = refFromMatch(m[1], m[2], m[3]);
		const key = `${ref.id}:${ref.size}`;
		if (!out.has(key)) out.set(key, ref);
	}
	return [...out.values()];
}

/**
 * The edit as the site keeps it: each `local://<id>` the resolver knows
 * becomes its `wpmedia://` ref. Works on the JSON text, so a src inside a
 * serialized merge value or extension blob is rewritten too. `kept` lists the
 * blob ids left as `local://` (only this browser can open them).
 */
export function toSiteEdit(
	edit: Record<string, unknown>,
	resolve: (localId: string) => WpMediaRef | null,
): { edit: Record<string, unknown>; kept: string[] } {
	const kept = new Set<string>();
	const text = JSON.stringify(edit).replace(LOCAL_SRC_RE, (whole, id: string) => {
		const ref = resolve(id);
		if (!ref) {
			kept.add(id);
			return whole;
		}
		return wpMediaRef(ref);
	});
	return { edit: JSON.parse(text) as Record<string, unknown>, kept: [...kept] };
}

/** The edit as this browser opens it: each `wpmedia://` ref becomes `local://<the blob id the resolver gives>`. */
export function fromSiteEdit(
	edit: Record<string, unknown>,
	resolve: (ref: WpMediaRef) => string,
): Record<string, unknown> {
	const text = JSON.stringify(edit).replace(
		WP_SRC_RE,
		(_whole, id: string, size: string | undefined, name: string | undefined) =>
			`local://${resolve(refFromMatch(id, size, name))}`,
	);
	return JSON.parse(text) as Record<string, unknown>;
}

// ── Bindings ────────────────────────────────────────────────────────────────

/** A local draft bound to a site project (or waiting to become one). */
export interface WpBinding {
	localId: string;
	/** Null: a new project, created on the site at its first save. */
	projectId: number | null;
	/** The site's `modified` the draft was last in step with (0: never). */
	syncedModified: number;
	/** When the draft the site has was saved here (its row's `updatedAt`): a draft saved later has unsent changes. */
	syncedAt: number;
	/** The name the site has, so a rename is sent and nothing else is. */
	name: string;
	access: WpProjectAccess;
	owner: { id: number; name: string } | null;
	/** editHash() of the edit the site has, as last sent or read, so a save with nothing new sends nothing. */
	syncedHash?: string;
}

/** A short hash of an edit as the site keeps it (FNV-1a over its JSON). */
export function editHash(edit: unknown): string {
	const text = JSON.stringify(edit ?? null);
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${text.length}:${h.toString(16)}`;
}

export type WpOpenChoice =
	/** Open the site's copy (no unsent changes here). */
	| "site"
	/** Open the draft: it has changes and the site has not moved. */
	| "draft"
	/** Both changed: the person picks. */
	| "ask";

/** Which copy to open: the draft from this computer or the site's. */
export function chooseOpenVersion(opts: {
	draftUpdatedAt: number | null;
	binding: Pick<WpBinding, "syncedAt" | "syncedModified"> | null;
	siteModified: number;
}): WpOpenChoice {
	const { draftUpdatedAt, binding, siteModified } = opts;
	if (draftUpdatedAt === null || !binding) return "site";
	const unsent = draftUpdatedAt > binding.syncedAt;
	if (!unsent) return "site";
	return siteModified === binding.syncedModified ? "draft" : "ask";
}

/** Whether this person may save the project to the site. */
export function canSaveToSite(access: WpProjectAccess | null | undefined): boolean {
	return access === "owner" || access === "editor";
}

/** Share and delete are the owner's (the site checks again). */
export function canShareProject(access: WpProjectAccess | null | undefined, canShare: boolean | undefined): boolean {
	return access === "owner" && canShare === true;
}

/** Where a draft's save goes after it is written on this computer. */
export type WpSaveStep =
	| { kind: "create" }
	| { kind: "update"; projectId: number; ifModified: number }
	| { kind: "skip"; reason: "view-only" | "conflict" | "ended" | "not-site" };

export function nextSaveStep(opts: {
	binding: WpBinding | null;
	conflict: boolean;
	ended: boolean;
}): WpSaveStep {
	const { binding, conflict, ended } = opts;
	if (!binding) return { kind: "skip", reason: "not-site" };
	if (ended) return { kind: "skip", reason: "ended" };
	if (binding.projectId === null) return { kind: "create" };
	if (!canSaveToSite(binding.access)) return { kind: "skip", reason: "view-only" };
	if (conflict) return { kind: "skip", reason: "conflict" };
	return { kind: "update", projectId: binding.projectId, ifModified: binding.syncedModified };
}

/** An update that would send the site exactly what it has (same edit, same name) is not sent. */
export function isUnchanged(binding: WpBinding, siteEdit: unknown, name: string): boolean {
	return !!binding.syncedHash && binding.syncedHash === editHash(siteEdit) && binding.name === name;
}

/**
 * The editor never sends back exactly the JSON it opened: loading adds what
 * it fills in (output size and fps, its own merge entry, …). So right after a
 * site copy opens, the edit the editor would save for it, unchanged, becomes
 * the binding's hash: a save with nothing new then sends nothing, and any real
 * change still differs from it. Only for a copy just read from the site (the
 * sync point stays as read); never for a draft with unsent changes.
 */
export function withOpenedBaseline(binding: WpBinding, editorSiteEdit: unknown, savedAt: number): WpBinding {
	return { ...binding, syncedHash: editHash(editorSiteEdit), syncedAt: savedAt };
}

/** A file name the site's upload route accepts: something, with an extension that matches the type. */
export function uploadFileName(name: string | null | undefined, mime: string, fallbackStem: string): string {
	const ext = extForMime(mime);
	let base = (name ?? "").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 120);
	if (!base) base = fallbackStem;
	if (/\.[A-Za-z0-9]{2,5}$/.test(base)) return base;
	return ext ? `${base}.${ext}` : base;
}

export function extForMime(mime: string): string {
	const m = (mime || "").toLowerCase().split(";")[0].trim();
	const known: Record<string, string> = {
		"video/mp4": "mp4",
		"video/webm": "webm",
		"video/quicktime": "mov",
		"video/x-matroska": "mkv",
		"audio/mpeg": "mp3",
		"audio/mp3": "mp3",
		"audio/wav": "wav",
		"audio/x-wav": "wav",
		"audio/ogg": "ogg",
		"audio/webm": "weba",
		"audio/mp4": "m4a",
		"audio/aac": "aac",
		"image/jpeg": "jpg",
		"image/png": "png",
		"image/gif": "gif",
		"image/webp": "webp",
		"image/svg+xml": "svg",
	};
	return known[m] ?? "";
}

/** "1.2 MB" */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"];
	let n = bytes;
	let u = 0;
	while (n >= 1024 && u < units.length - 1) {
		n /= 1024;
		u++;
	}
	return `${n >= 10 || u === 0 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
}
