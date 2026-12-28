/**
 * The desktop app's project library: projects as real files in a folder the
 * user owns (default `Documents/Action Editor`).
 *
 *   <library>/
 *     Projects/<name> (<id tail>)/
 *       project.json     name, id, times, the account project it mirrors
 *       template.json    the edit
 *       media/           files that have no other home (recordings, voiceovers, generated images)
 *       versions/        earlier template.json files: ten at most, one per ten minutes at most
 *     To review/         videos made on this computer, waiting to be posted:
 *       <title> (<id tail>).mp4   the video
 *       <id>.json                 its title, description, hashtags and where it came from
 *     links.json         files on this computer that projects use in place, never copied
 *     .removed/          projects the user deleted, kept until they empty it
 *
 * Why files and not the browser's storage: the app shows the editor from two
 * web origins (its own bundled copy and the live site), and browser storage
 * cannot be shared between them. It also gives the user their work as files.
 *
 * Node only, no Electron: the app's main process drives it and the tests run
 * it against a temporary folder. Every id that reaches a path is checked, and
 * a file is written beside its destination and renamed into place, so a crash
 * never leaves half a project.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PROJECT_FORMAT = "actioneditor.project";
export const PROJECT_VERSION = 1;
export const VERSIONS_KEPT = 10;
export const VERSION_SPACING_MS = 10 * 60 * 1000;

export interface ProjectRow {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	createdAt: number;
	updatedAt: number;
	/** The account project this one was saved to or copied from, when there is one. */
	savedToAccountId?: string | null;
}

export interface ProjectSummary {
	id: string;
	name: string;
	updatedAt: number;
	savedToAccountId?: string | null;
}

export interface ProjectVersion {
	/** The file's name in `versions/`, which is also how it is asked for. */
	name: string;
	savedAt: number;
}

export interface LinkedFile {
	id: string;
	path: string;
	name: string;
	size: number;
	modifiedAt: number;
	/** True when the file is no longer where it was linked from. */
	missing: boolean;
}

export interface MediaInfo {
	name?: string;
	type?: string;
	metadata?: Record<string, unknown> | null;
}

interface ProjectFile {
	format: typeof PROJECT_FORMAT;
	version: number;
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	savedToAccountId?: string | null;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/;
const VERSION_NAME = /^\d{8}T\d{9}Z\.json$/;

/** A video in `To review/`: what Publish → To review shows on this computer. */
export interface DiskPost {
	id: string;
	pipelineId: string;
	title: string;
	description: string;
	hashtags: string[];
	groupId?: string;
	templateId?: string;
	ratioId?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	/** Where the video has no footage, its clip being shorter than its place in the template. */
	footageGaps?: { fromSec: number; toSec: number }[];
	status: "review" | "approved" | "rejected";
	createdAt: number;
	updatedAt: number;
	/** The video's file name in `To review/`, once it is written. */
	file?: string;
	/** The account review-queue item it was sent to, when it was. */
	sentToQueueId?: string | null;
}

const POST_STATUSES = new Set(["review", "approved", "rejected"]);

/** Pure: a post as the store keeps it, from whatever a page sent. Null when it has no usable id. */
export function cleanDiskPost(raw: unknown, now: number): DiskPost | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (!isLibraryId(r.id)) return null;
	const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
	const opt = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 120) : undefined);
	const post: DiskPost = {
		id: r.id,
		pipelineId: text(r.pipelineId, 120),
		title: text(r.title, 300),
		description: text(r.description, 5000),
		hashtags: Array.isArray(r.hashtags) ? r.hashtags.filter((t): t is string => typeof t === "string").slice(0, 60).map((t) => t.slice(0, 100)) : [],
		status: typeof r.status === "string" && POST_STATUSES.has(r.status) ? (r.status as DiskPost["status"]) : "review",
		createdAt: num(r.createdAt) ?? now,
		updatedAt: now,
	};
	for (const key of ["groupId", "templateId", "ratioId"] as const) {
		const v = opt(r[key]);
		if (v) post[key] = v;
	}
	for (const key of ["durationSec", "width", "height"] as const) {
		const v = num(r[key]);
		if (v !== undefined) post[key] = v;
	}
	const gaps = (Array.isArray(r.footageGaps) ? r.footageGaps : []).slice(0, 20).flatMap((g) => {
		const fromSec = num(g?.fromSec);
		const toSec = num(g?.toSec);
		return fromSec !== undefined && toSec !== undefined && toSec > fromSec ? [{ fromSec, toSec }] : [];
	});
	if (gaps.length) post.footageGaps = gaps;
	if (r.sentToQueueId === null || typeof r.sentToQueueId === "string") post.sentToQueueId = r.sentToQueueId ? r.sentToQueueId.slice(0, 120) : null;
	return post;
}

export function isLibraryId(id: unknown): id is string {
	return typeof id === "string" && ID.test(id);
}

/** A project's name as a folder name every system accepts. */
export function folderNameFor(name: string, id: string): string {
	const safe = name
		// Characters Windows refuses, control characters, and a path separator on any system.
		.replace(/[<>:"/\\|?*\p{Cc}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		// Windows also refuses a name ending in a dot or a space.
		.replace(/[. ]+$/, "")
		.slice(0, 60)
		.trim();
	return `${safe || "Untitled"} (${id.slice(-6)})`;
}

function versionName(at: number): string {
	// 20261117T084301123Z: sorts by time, legal on every system.
	return `${new Date(at).toISOString().replace(/[-:.]/g, "")}.json`.replace(/^(\d{8})T(\d{9})Z\.json$/, "$1T$2Z.json");
}

function versionTime(name: string): number {
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z\.json$/.exec(name);
	return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : 0;
}

function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
}

function writeAtomic(file: string, data: string | Buffer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const partial = `${file}.${randomBytes(4).toString("hex")}.partial`;
	fs.writeFileSync(partial, data);
	fs.renameSync(partial, file);
}

export class DiskLibrary {
	readonly root: string;
	private readonly projects: string;
	/** Project id to its folder, filled by a scan and kept current by this object's own writes. */
	private folders: Map<string, string> | null = null;

	constructor(root: string) {
		this.root = path.resolve(root);
		this.projects = path.join(this.root, "Projects");
	}

	// ── Projects ──────────────────────────────────────────────────────────────

	private scan(): Map<string, string> {
		const found = new Map<string, string>();
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(this.projects, { withFileTypes: true });
		} catch {
			/* no projects yet */
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			const dir = path.join(this.projects, entry.name);
			const meta = readJson<ProjectFile>(path.join(dir, "project.json"));
			if (meta?.format === PROJECT_FORMAT && isLibraryId(meta.id) && !found.has(meta.id)) found.set(meta.id, dir);
		}
		this.folders = found;
		return found;
	}

	private folderOf(id: string): string | null {
		if (!isLibraryId(id)) return null;
		const known = this.folders?.get(id);
		// The user may have renamed or moved the folder in their file manager: look again.
		if (known && fs.existsSync(path.join(known, "project.json"))) return known;
		return this.scan().get(id) ?? null;
	}

	list(): ProjectSummary[] {
		const out: ProjectSummary[] = [];
		for (const dir of this.scan().values()) {
			const meta = readJson<ProjectFile>(path.join(dir, "project.json"));
			if (!meta) continue;
			out.push({ id: meta.id, name: meta.name, updatedAt: meta.updatedAt, savedToAccountId: meta.savedToAccountId ?? null });
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	read(id: string): ProjectRow | null {
		const dir = this.folderOf(id);
		if (!dir) return null;
		const meta = readJson<ProjectFile>(path.join(dir, "project.json"));
		const edit = readJson<Record<string, unknown>>(path.join(dir, "template.json"));
		if (!meta || !edit || typeof edit !== "object") return null;
		return {
			id: meta.id,
			name: meta.name,
			edit,
			createdAt: meta.createdAt,
			updatedAt: meta.updatedAt,
			savedToAccountId: meta.savedToAccountId ?? null,
		};
	}

	/**
	 * Save a project. The edit it replaces is kept in `versions/` when it
	 * differs and the newest kept version is at least ten minutes old.
	 */
	write(opts: { id: string; name: string; edit: Record<string, unknown>; savedToAccountId?: string | null }, now = Date.now()): ProjectRow {
		if (!isLibraryId(opts.id)) throw new Error("not a project id");
		if (!opts.edit || typeof opts.edit !== "object") throw new Error("a project needs an edit");
		const name = String(opts.name || "Untitled").slice(0, 200);
		let dir = this.folderOf(opts.id);
		const before = dir ? readJson<ProjectFile>(path.join(dir, "project.json")) : null;
		if (!dir) {
			dir = path.join(this.projects, folderNameFor(name, opts.id));
			fs.mkdirSync(dir, { recursive: true });
		}
		const text = JSON.stringify(opts.edit);
		const templateFile = path.join(dir, "template.json");
		let previous: string | null = null;
		try {
			previous = fs.readFileSync(templateFile, "utf8");
		} catch {
			/* first save */
		}
		if (previous !== null && previous !== text) this.keepVersion(dir, previous, now);
		if (previous !== text) writeAtomic(templateFile, text);
		const meta: ProjectFile = {
			format: PROJECT_FORMAT,
			version: PROJECT_VERSION,
			id: opts.id,
			name,
			createdAt: before?.createdAt ?? now,
			updatedAt: now,
			savedToAccountId: opts.savedToAccountId === undefined ? (before?.savedToAccountId ?? null) : opts.savedToAccountId,
		};
		writeAtomic(path.join(dir, "project.json"), `${JSON.stringify(meta, null, "\t")}\n`);
		dir = this.followName(dir, name, opts.id);
		this.folders ??= new Map();
		this.folders.set(opts.id, dir);
		return { id: meta.id, name, edit: opts.edit, createdAt: meta.createdAt, updatedAt: now, savedToAccountId: meta.savedToAccountId ?? null };
	}

	/** Keep the folder's name in step with the project's; a folder that will not move stays where it is. */
	private followName(dir: string, name: string, id: string): string {
		const wanted = path.join(this.projects, folderNameFor(name, id));
		if (wanted === dir || path.dirname(dir) !== this.projects || fs.existsSync(wanted)) return dir;
		try {
			fs.renameSync(dir, wanted);
			return wanted;
		} catch {
			return dir;
		}
	}

	private keepVersion(dir: string, text: string, now: number): void {
		const versions = path.join(dir, "versions");
		const have = this.versionFiles(versions);
		const newest = have.length ? versionTime(have[have.length - 1]) : 0;
		if (newest && now - newest < VERSION_SPACING_MS) return;
		// Named for now, the moment it was replaced: names then always sort in the order they were kept.
		writeAtomic(path.join(versions, versionName(Math.max(now, newest + 1))), text);
		const after = this.versionFiles(versions);
		for (const old of after.slice(0, Math.max(0, after.length - VERSIONS_KEPT))) fs.rmSync(path.join(versions, old), { force: true });
	}

	private versionFiles(versions: string): string[] {
		try {
			return fs.readdirSync(versions).filter((n) => VERSION_NAME.test(n)).sort();
		} catch {
			return [];
		}
	}

	/** Earlier saves of a project, newest first. */
	versions(id: string): ProjectVersion[] {
		const dir = this.folderOf(id);
		if (!dir) return [];
		return this.versionFiles(path.join(dir, "versions"))
			.map((name) => ({ name, savedAt: versionTime(name) }))
			.reverse();
	}

	/** Put an earlier save back. What it replaces is itself kept, whatever the ten-minute rule says. */
	restoreVersion(id: string, name: string, now = Date.now()): ProjectRow | null {
		const dir = this.folderOf(id);
		if (!dir || !VERSION_NAME.test(name)) return null;
		const edit = readJson<Record<string, unknown>>(path.join(dir, "versions", name));
		const row = this.read(id);
		if (!edit || !row) return null;
		const current = JSON.stringify(row.edit);
		if (current !== JSON.stringify(edit)) {
			const versions = path.join(dir, "versions");
			const have = this.versionFiles(versions);
			const newest = have.length ? versionTime(have[have.length - 1]) : 0;
			writeAtomic(path.join(versions, versionName(Math.max(now, newest + 1))), current);
		}
		writeAtomic(path.join(dir, "template.json"), JSON.stringify(edit));
		const meta = readJson<ProjectFile>(path.join(dir, "project.json"));
		if (meta) writeAtomic(path.join(dir, "project.json"), `${JSON.stringify({ ...meta, updatedAt: now }, null, "\t")}\n`);
		return this.read(id);
	}

	rename(id: string, name: string, now = Date.now()): ProjectRow | null {
		const row = this.read(id);
		return row ? this.write({ id, name, edit: row.edit }, now) : null;
	}

	/** Take a project out of the library. Its folder moves to `.removed/`; nothing is erased. */
	remove(id: string, now = Date.now()): boolean {
		const dir = this.folderOf(id);
		if (!dir) return false;
		const removed = path.join(this.root, ".removed");
		fs.mkdirSync(removed, { recursive: true });
		fs.renameSync(dir, path.join(removed, `${path.basename(dir)} ${versionName(now).replace(/\.json$/, "")}`));
		this.folders?.delete(id);
		return true;
	}

	/** Copy a project, its media included, under a new id. */
	clone(id: string, newId: string, name?: string, now = Date.now()): ProjectRow | null {
		const from = this.folderOf(id);
		const row = this.read(id);
		if (!from || !row || !isLibraryId(newId) || this.folderOf(newId)) return null;
		const copy = this.write({ id: newId, name: name || `${row.name} (copy)`, edit: row.edit, savedToAccountId: null }, now);
		const media = path.join(from, "media");
		const to = this.folderOf(newId);
		if (to && fs.existsSync(media)) fs.cpSync(media, path.join(to, "media"), { recursive: true });
		return copy;
	}

	// ── A project's own media ────────────────────────────────────────────────

	private mediaBase(projectId: string, mediaId: string): string | null {
		const dir = this.folderOf(projectId);
		if (!dir || !isLibraryId(mediaId)) return null;
		return path.join(dir, "media", mediaId);
	}

	/** Where a media file will be written; the caller streams into it and then calls `finishMedia`. */
	mediaPartialPath(projectId: string, mediaId: string): string | null {
		const base = this.mediaBase(projectId, mediaId);
		if (!base) return null;
		fs.mkdirSync(path.dirname(base), { recursive: true });
		return `${base}.partial`;
	}

	finishMedia(projectId: string, mediaId: string, info: MediaInfo = {}): { size: number } | null {
		const base = this.mediaBase(projectId, mediaId);
		if (!base || !fs.existsSync(`${base}.partial`)) return null;
		fs.renameSync(`${base}.partial`, `${base}.bin`);
		const size = fs.statSync(`${base}.bin`).size;
		writeAtomic(
			`${base}.json`,
			JSON.stringify({ name: String(info.name ?? "").slice(0, 300), type: String(info.type ?? "").slice(0, 100), size, metadata: info.metadata ?? null }),
		);
		return { size };
	}

	saveMedia(projectId: string, mediaId: string, data: Buffer, info: MediaInfo = {}): { size: number } | null {
		const partial = this.mediaPartialPath(projectId, mediaId);
		if (!partial) return null;
		fs.writeFileSync(partial, data);
		return this.finishMedia(projectId, mediaId, info);
	}

	/** A project's media file and what was recorded about it, or null when it is not there. */
	media(projectId: string, mediaId: string): { file: string; size: number; name: string; type: string; metadata: Record<string, unknown> | null } | null {
		const base = this.mediaBase(projectId, mediaId);
		if (!base) return null;
		try {
			const size = fs.statSync(`${base}.bin`).size;
			const info = readJson<{ name?: string; type?: string; metadata?: Record<string, unknown> | null }>(`${base}.json`);
			return { file: `${base}.bin`, size, name: info?.name ?? "", type: info?.type ?? "", metadata: info?.metadata ?? null };
		} catch {
			return null;
		}
	}

	removeMedia(projectId: string, mediaId: string): boolean {
		const base = this.mediaBase(projectId, mediaId);
		if (!base) return false;
		fs.rmSync(`${base}.bin`, { force: true });
		fs.rmSync(`${base}.json`, { force: true });
		return true;
	}

	// ── Files used in place ──────────────────────────────────────────────────

	private get linksFile(): string {
		return path.join(this.root, "links.json");
	}

	private readLinks(): Record<string, { path: string; name: string; size: number; modifiedAt: number }> {
		return readJson(this.linksFile) ?? {};
	}

	private asLinked(id: string, entry: { path: string; name: string; size: number; modifiedAt: number }): LinkedFile {
		let missing = true;
		try {
			missing = !fs.statSync(entry.path).isFile();
		} catch {
			/* gone */
		}
		return { id, ...entry, missing };
	}

	/**
	 * Remember a file on this computer so a project can use it where it is.
	 * Only the app calls this, with a path the user chose (a drop or a file
	 * dialog): it is the list of files a page may read. The same path gets the
	 * same id.
	 */
	link(file: string): LinkedFile {
		const full = path.resolve(file);
		const stat = fs.statSync(full);
		if (!stat.isFile()) throw new Error("not a file");
		const links = this.readLinks();
		let id = Object.keys(links).find((key) => links[key].path === full);
		if (!id) id = `disk_${randomBytes(8).toString("hex")}`;
		links[id] = { path: full, name: path.basename(full), size: stat.size, modifiedAt: Math.round(stat.mtimeMs) };
		writeAtomic(this.linksFile, `${JSON.stringify(links, null, "\t")}\n`);
		return this.asLinked(id, links[id]);
	}

	linked(id: string): LinkedFile | null {
		if (!isLibraryId(id)) return null;
		const entry = this.readLinks()[id];
		return entry ? this.asLinked(id, entry) : null;
	}

	/** Point a link at the file's new place, keeping its id so every project that uses it finds it again. */
	relink(id: string, file: string): LinkedFile | null {
		if (!isLibraryId(id)) return null;
		const links = this.readLinks();
		if (!links[id]) return null;
		const full = path.resolve(file);
		const stat = fs.statSync(full);
		if (!stat.isFile()) throw new Error("not a file");
		links[id] = { path: full, name: path.basename(full), size: stat.size, modifiedAt: Math.round(stat.mtimeMs) };
		writeAtomic(this.linksFile, `${JSON.stringify(links, null, "\t")}\n`);
		return this.asLinked(id, links[id]);
	}

	// ── To review: videos made on this computer ──────────────────────────────

	get postsDir(): string {
		return path.join(this.root, "To review");
	}

	private postMetaFile(id: string): string | null {
		return isLibraryId(id) ? path.join(this.postsDir, `${id}.json`) : null;
	}

	/** Newest first; a post whose video was deleted outside the app is listed without one. */
	listPosts(): DiskPost[] {
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.postsDir).filter((n) => n.endsWith(".json"));
		} catch {
			/* nothing made yet */
		}
		const out: DiskPost[] = [];
		for (const name of names) {
			const post = readJson<DiskPost>(path.join(this.postsDir, name));
			if (!post || !isLibraryId(post.id) || `${post.id}.json` !== name) continue;
			if (post.file && !fs.existsSync(path.join(this.postsDir, post.file))) post.file = undefined;
			out.push(post);
		}
		return out.sort((a, b) => b.createdAt - a.createdAt);
	}

	readPost(id: string): DiskPost | null {
		const file = this.postMetaFile(id);
		return file ? readJson<DiskPost>(file) : null;
	}

	/** Write a post's details; its video file, if any, is kept (and renamed when the title changes). */
	writePost(raw: unknown, now = Date.now()): DiskPost | null {
		const post = cleanDiskPost(raw, now);
		const metaFile = post && this.postMetaFile(post.id);
		if (!post || !metaFile) return null;
		const before = this.readPost(post.id);
		post.createdAt = before?.createdAt ?? post.createdAt;
		if (before?.file) {
			const wanted = `${folderNameFor(post.title || "Video", post.id)}.mp4`;
			const from = path.join(this.postsDir, before.file);
			if (wanted !== before.file && fs.existsSync(from)) {
				fs.renameSync(from, path.join(this.postsDir, wanted));
				post.file = wanted;
			} else {
				post.file = before.file;
			}
		}
		if (post.sentToQueueId === undefined && before?.sentToQueueId !== undefined) post.sentToQueueId = before.sentToQueueId;
		writeAtomic(metaFile, `${JSON.stringify(post, null, "\t")}\n`);
		return post;
	}

	/** Where a post's video is streamed to; then `finishPostVideo`. Null when the post is not there. */
	postVideoPartialPath(id: string): string | null {
		if (!this.readPost(id)) return null;
		fs.mkdirSync(this.postsDir, { recursive: true });
		return path.join(this.postsDir, `${id}.video.partial`);
	}

	finishPostVideo(id: string, now = Date.now()): { size: number; file: string } | null {
		const post = this.readPost(id);
		const partial = path.join(this.postsDir, `${id}.video.partial`);
		if (!post || !isLibraryId(id) || !fs.existsSync(partial)) return null;
		const file = `${folderNameFor(post.title || "Video", id)}.mp4`;
		if (post.file && post.file !== file) fs.rmSync(path.join(this.postsDir, post.file), { force: true });
		fs.renameSync(partial, path.join(this.postsDir, file));
		writeAtomic(this.postMetaFile(id) as string, `${JSON.stringify({ ...post, file, updatedAt: now }, null, "\t")}\n`);
		return { size: fs.statSync(path.join(this.postsDir, file)).size, file };
	}

	/** The video's path on disk, or null. */
	postVideo(id: string): { file: string; size: number } | null {
		const post = this.readPost(id);
		if (!post?.file) return null;
		const full = path.join(this.postsDir, post.file);
		try {
			return { file: full, size: fs.statSync(full).size };
		} catch {
			return null;
		}
	}

	/** Take a post out of To review. Its files move to `.removed/`; nothing is erased. */
	removePost(id: string, now = Date.now()): boolean {
		const post = this.readPost(id);
		const metaFile = this.postMetaFile(id);
		if (!post || !metaFile) return false;
		const removed = path.join(this.root, ".removed", "To review");
		fs.mkdirSync(removed, { recursive: true });
		const stamp = versionName(now).replace(/\.json$/, "");
		if (post.file && fs.existsSync(path.join(this.postsDir, post.file))) {
			fs.renameSync(path.join(this.postsDir, post.file), path.join(removed, `${stamp} ${post.file}`));
		}
		fs.renameSync(metaFile, path.join(removed, `${stamp} ${id}.json`));
		return true;
	}
}
