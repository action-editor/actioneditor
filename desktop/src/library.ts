/**
 * The project library on this computer, as the app offers it to the editor:
 * project rows over IPC (through the bridge) and media bytes over the local
 * server, because a video element and a large upload need a URL, not a
 * message.
 *
 *   GET  /library/media/<project>/<media>?key=…   a project's own media file (Range)
 *   PUT  /library/media/<project>/<media>?key=…   write one (the body is the file)
 *   GET  /library/post/<post>?key=…               a To review video (Range)
 *   PUT  /library/post/<post>?key=…               write one (the body is the MP4)
 *   GET  /library/disk/<link id>?key=…            a file used in place (Range)
 *
 * The key is new on every launch and handed out only through the bridge. A
 * page never names a path: a project's media is found by two checked ids, and
 * a file used in place only by the id the app gave when the user chose it.
 */
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent, ipcMain } from "electron";
import { DiskLibrary, isLibraryId, type LinkedFile } from "../../lib/desktop/node/library";
import { downloadWebMedia, safeFileBase } from "../../lib/desktop/node/web-media";
import { assetOrigin } from "./assets";
import { log } from "./log";
import { sttKey } from "./native/stt";

let library: DiskLibrary | null = null;

/** The library, in the user's Documents folder. Made on first use. */
export function getLibrary(): DiskLibrary {
	if (!library) {
		const root = process.env.AE_DESKTOP_LIBRARY || path.join(app.getPath("documents"), "Action Editor");
		fs.mkdirSync(root, { recursive: true });
		library = new DiskLibrary(root);
		log("library", `projects are kept in ${root}`);
	}
	return library;
}

function postVideoUrl(postId: string): string {
	return `${assetOrigin()}/library/post/${postId}?key=${sttKey}`;
}

/** A post as a page sees it: its details and, when written, where its video is read from. */
function withPostUrl<T extends { id: string; file?: string }>(post: T): T & { videoUrl: string | null } {
	return { ...post, videoUrl: post.file ? postVideoUrl(post.id) : null };
}

function mediaUrl(projectId: string, mediaId: string): string {
	return `${assetOrigin()}/library/media/${projectId}/${mediaId}?key=${sttKey}`;
}

/** A linked file as a page sees it: its name and size, where to read it, and never where it is on the disk. */
function withUrl(link: LinkedFile): Omit<LinkedFile, "path"> & { url: string } {
	const { path: _path, ...shown } = link;
	return { ...shown, url: `${assetOrigin()}/library/disk/${link.id}?key=${sttKey}` };
}

/**
 * Save a public media file into the library's "Web media" folder and remember
 * it like a file the user brought in, so a page reads it by link id and never
 * by path. `folder` is the feed's or site's name.
 */
export async function saveWebMedia(url: string, opts: { name?: string | null; folder?: string | null }): Promise<(Omit<LinkedFile, "path"> & { url: string; type: string }) | null> {
	const lib = getLibrary();
	const dir = path.join(lib.root, "Web media", safeFileBase(opts.folder ?? "", "Other"));
	const saved = await downloadWebMedia({ url, dir, name: opts.name });
	log("library", `web media ${saved.reused ? "already here" : "saved"}: ${saved.name} (${saved.size} bytes)`);
	return { ...withUrl(lib.link(saved.file)), type: saved.type };
}

function refuse(res: ServerResponse, status: number, cors: Record<string, string>, error: string): void {
	if (res.headersSent || res.destroyed) return;
	res.writeHead(status, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify({ error }));
}

type SendFile = (req: IncomingMessage, res: ServerResponse, file: string, type?: string, cache?: boolean) => void;

export async function handleLibrary(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>, url: URL, sendFile: SendFile): Promise<void> {
	if (url.searchParams.get("key") !== sttKey) return refuse(res, 401, cors, "wrong key");
	const parts = url.pathname.split("/").slice(2);
	const lib = getLibrary();
	const reading = req.method === "GET" || req.method === "HEAD";

	if (parts[0] === "disk" && parts.length === 2 && reading) {
		const link = lib.linked(parts[1]);
		if (!link || link.missing) return refuse(res, 404, cors, "that file is not where it was");
		return sendFile(req, res, link.path, undefined, false);
	}
	if (parts[0] === "media" && parts.length === 3 && isLibraryId(parts[1]) && isLibraryId(parts[2])) {
		const [, projectId, mediaId] = parts;
		if (reading) {
			const media = lib.media(projectId, mediaId);
			if (!media) return refuse(res, 404, cors, "no such media");
			return sendFile(req, res, media.file, media.type || undefined, false);
		}
		if (req.method === "PUT") {
			const partial = lib.mediaPartialPath(projectId, mediaId);
			if (!partial) return refuse(res, 404, cors, "no such project");
			try {
				await pipeline(req, fs.createWriteStream(partial));
				let metadata: Record<string, unknown> | null = null;
				try {
					const given = url.searchParams.get("metadata");
					metadata = given ? (JSON.parse(given) as Record<string, unknown>) : null;
				} catch {
					/* recorded without it */
				}
				const done = lib.finishMedia(projectId, mediaId, {
					name: url.searchParams.get("name") ?? "",
					type: String(req.headers["content-type"] ?? ""),
					metadata,
				});
				if (!done) return refuse(res, 500, cors, "the file was not written");
				res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
				res.end(JSON.stringify({ size: done.size, url: mediaUrl(projectId, mediaId) }));
			} catch (err) {
				fs.rmSync(partial, { force: true });
				refuse(res, 500, cors, err instanceof Error ? err.message : String(err));
			}
			return;
		}
	}
	if (parts[0] === "post" && parts.length === 2 && isLibraryId(parts[1])) {
		const postId = parts[1];
		if (reading) {
			const video = lib.postVideo(postId);
			if (!video) return refuse(res, 404, cors, "no such video");
			return sendFile(req, res, video.file, "video/mp4", false);
		}
		if (req.method === "PUT") {
			const partial = lib.postVideoPartialPath(postId);
			if (!partial) return refuse(res, 404, cors, "no such post");
			try {
				await pipeline(req, fs.createWriteStream(partial));
				const done = lib.finishPostVideo(postId);
				if (!done) return refuse(res, 500, cors, "the video was not written");
				res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
				res.end(JSON.stringify({ size: done.size, url: postVideoUrl(postId) }));
			} catch (err) {
				fs.rmSync(partial, { force: true });
				refuse(res, 500, cors, err instanceof Error ? err.message : String(err));
			}
			return;
		}
	}
	refuse(res, 404, cors, "not found");
}

/** The bridge's `library` calls. `trusted` is the app's own check that the page asking is one of its two origins. */
export function registerLibraryIpc(trusted: (event: IpcMainInvokeEvent) => boolean): void {
	const on = <A extends unknown[], R>(name: string, fn: (...args: A) => R, fallback: R) => {
		ipcMain.handle(`desktop:library-${name}`, (event, ...args) => {
			if (!trusted(event)) return fallback;
			try {
				return fn(...(args as A));
			} catch (err) {
				log("library", `${name} failed: ${err instanceof Error ? err.message : String(err)}`);
				return fallback;
			}
		});
	};
	const str = (value: unknown): string => (typeof value === "string" ? value : "");

	on("info", () => ({ root: getLibrary().root }), null);
	on("list", () => getLibrary().list(), []);
	on("read", (id: unknown) => getLibrary().read(str(id)), null);
	on(
		"write",
		(row: unknown) => {
			const r = (row ?? {}) as { id?: unknown; name?: unknown; edit?: unknown; savedToAccountId?: unknown };
			return getLibrary().write({
				id: str(r.id),
				name: str(r.name),
				edit: r.edit as Record<string, unknown>,
				savedToAccountId: r.savedToAccountId === undefined ? undefined : r.savedToAccountId === null ? null : str(r.savedToAccountId),
			});
		},
		null,
	);
	on("rename", (id: unknown, name: unknown) => getLibrary().rename(str(id), str(name)), null);
	on("remove", (id: unknown) => getLibrary().remove(str(id)), false);
	on("clone", (id: unknown, newId: unknown, name: unknown) => getLibrary().clone(str(id), str(newId), str(name) || undefined), null);
	on("versions", (id: unknown) => getLibrary().versions(str(id)), []);
	on("restore-version", (id: unknown, name: unknown) => getLibrary().restoreVersion(str(id), str(name)), null);
	on(
		"media",
		(projectId: unknown, mediaId: unknown) => {
			const media = getLibrary().media(str(projectId), str(mediaId));
			return media ? { url: mediaUrl(str(projectId), str(mediaId)), size: media.size, name: media.name, type: media.type, metadata: media.metadata } : null;
		},
		null,
	);
	// Where to PUT a media file; null when the ids are not usable or the project is not there.
	on(
		"media-upload-url",
		(projectId: unknown, mediaId: unknown) =>
			isLibraryId(projectId) && isLibraryId(mediaId) && getLibrary().read(projectId) ? mediaUrl(projectId, mediaId) : null,
		null,
	);
	on("remove-media", (projectId: unknown, mediaId: unknown) => getLibrary().removeMedia(str(projectId), str(mediaId)), false);
	// To review: videos made on this computer, shared by both origins (and the AWS editor's page).
	on("posts-list", () => getLibrary().listPosts().map(withPostUrl), []);
	on(
		"post-write",
		(post: unknown) => {
			const written = getLibrary().writePost(post);
			return written ? withPostUrl(written) : null;
		},
		null,
	);
	// Where to PUT the post's MP4; null when the post is not there.
	on("post-video-upload-url", (postId: unknown) => (isLibraryId(postId) && getLibrary().readPost(postId) ? postVideoUrl(postId) : null), null);
	on("post-remove", (postId: unknown) => getLibrary().removePost(str(postId)), false);
	// The path comes from the preload, which read it from a File the user dropped or picked.
	on("link", (file: unknown) => (str(file) ? withUrl(getLibrary().link(str(file))) : null), null);
	on(
		"linked",
		(id: unknown) => {
			const link = getLibrary().linked(str(id));
			return link ? withUrl(link) : null;
		},
		null,
	);
	// Find a moved file again: the user picks it, the link keeps its id.
	ipcMain.handle("desktop:library-relink", async (event, id: unknown) => {
		if (!trusted(event)) return null;
		const link = getLibrary().linked(str(id));
		if (!link) return null;
		const window = BrowserWindow.fromWebContents(event.sender);
		const options = { title: `Find ${link.name}`, defaultPath: link.path, properties: ["openFile" as const] };
		const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
		if (picked.canceled || !picked.filePaths[0]) return null;
		const again = getLibrary().relink(link.id, picked.filePaths[0]);
		return again ? withUrl(again) : null;
	});
}
