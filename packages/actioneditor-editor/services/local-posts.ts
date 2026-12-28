/**
 * Posts made on this device: the review queue of a guest, and of a pipeline
 * saved on this device only. Each holds the rendered MP4 (as a Blob, in
 * IndexedDB) or, for an account's on-device pipeline, its hosted URL, with
 * the title, description and hashtags shown in Publish → To review.
 *
 * In the desktop app and on the AWS editor machine the posts are files in the
 * library's `To review/` folder instead (lib/desktop/node/library.ts), so the
 * bundled editor and the signed-in site, two web origins, see the same ones,
 * and the person has the MP4s as files. Posts an older build kept in
 * IndexedDB move there the first time they are listed.
 *
 * Nothing here posts anywhere by itself. A post can be sent to a signed-in
 * account's review queue (services/send-post-to-account.ts), where posting on
 * a schedule, or straight to a network, is for a paid plan, or any plan
 * through the person's own HighLevel account (unlimited connections there).
 */

import type { LocalPostCopy } from "@/lib/bulk-generate/local-post-copy";
import type { FootageGap } from "@/lib/clip/timing";
import type { DesktopLibrary, DesktopPost } from "@/lib/desktop/bridge";
import { desktopLibrary } from "@/lib/desktop/library-client";

export type LocalPostStatus = "review" | "approved" | "rejected";

export interface LocalPost extends LocalPostCopy {
	id: string;
	pipelineId: string;
	groupId?: string;
	/** The group's template (the master), so the post leads back to what made it. */
	templateId?: string;
	ratioId?: string;
	/** The MP4 itself, for a guest. */
	video?: Blob;
	/** A hosted copy, for an account's pipeline saved on this device. */
	videoUrl?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	/** Where the video has no footage, its clip being shorter than its place in the template; its card says so. */
	footageGaps?: FootageGap[];
	status: LocalPostStatus;
	createdAt: number;
	updatedAt: number;
	/** The account review-queue item it was sent to, when it was. */
	sentToQueueId?: string | null;
}

type PostLibrary = Required<Pick<DesktopLibrary, "listPosts" | "writePost" | "postVideoUploadUrl" | "removePost">>;

/** The app's `To review/` folder, when this page is in the desktop app or on the AWS editor machine. */
function postLibrary(): PostLibrary | null {
	const lib = desktopLibrary();
	if (!lib?.listPosts || !lib.writePost || !lib.postVideoUploadUrl || !lib.removePost) return null;
	return lib as PostLibrary;
}

/** Whether posts are files on this computer (desktop app, AWS machine) rather than browser storage. */
export function postsAreFiles(): boolean {
	return postLibrary() !== null;
}

function fromDisk(p: DesktopPost): LocalPost {
	const { videoUrl, file: _file, ...rest } = p;
	return { ...rest, videoUrl: videoUrl ?? undefined };
}

/** The post's details as the library stores them (no video bytes, no URLs). */
function toDisk(post: LocalPost): Omit<DesktopPost, "videoUrl" | "file" | "updatedAt"> {
	const { video: _video, videoUrl: _url, updatedAt: _u, ...rest } = post;
	return rest;
}

async function putPostVideo(lib: PostLibrary, id: string, blob: Blob): Promise<boolean> {
	const url = await lib.postVideoUploadUrl(id);
	if (!url) return false;
	try {
		const res = await fetch(url, { method: "PUT", headers: { "content-type": blob.type || "video/mp4" }, body: blob });
		return res.ok;
	} catch {
		return false;
	}
}

let movedFromBrowser: Promise<void> | null = null;

/** Once per page: posts an older build kept in IndexedDB move into the library folder. */
function moveBrowserPostsToFiles(lib: PostLibrary): Promise<void> {
	if (movedFromBrowser) return movedFromBrowser;
	movedFromBrowser = (async () => {
		let rows: LocalPost[] = [];
		try {
			rows = await run<LocalPost[]>("readonly", (st) => st.getAll());
		} catch {
			return;
		}
		for (const row of rows) {
			const written = await lib.writePost(toDisk(row));
			if (!written) continue;
			if (row.video && !(await putPostVideo(lib, row.id, row.video))) continue;
			await run("readwrite", (st) => st.delete(row.id)).catch(() => undefined);
		}
	})();
	return movedFromBrowser;
}

const DB_NAME = "ec-local-posts";
const STORE = "posts";
export const LOCAL_POSTS_CHANGED_EVENT = "ec:local-posts-changed";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(STORE)) {
				const store = db.createObjectStore(STORE, { keyPath: "id" });
				store.createIndex("pipelineId", "pipelineId", { unique: false });
			}
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => {
			dbPromise = null;
			reject(req.error ?? new Error("Could not open the posts store"));
		};
	});
	return dbPromise;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				const tx = db.transaction(STORE, mode);
				const req = fn(tx.objectStore(STORE));
				tx.oncomplete = () => resolve(req.result);
				tx.onerror = () => reject(tx.error ?? req.error ?? new Error("Posts store error"));
				tx.onabort = () => reject(tx.error ?? new Error("Posts store aborted"));
			}),
	);
}

function changed(pipelineId: string): void {
	try {
		window.dispatchEvent(new CustomEvent(LOCAL_POSTS_CHANGED_EVENT, { detail: { pipelineId } }));
	} catch {
		/* no window */
	}
}

function newPostId(): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `lpost_${rand}`;
}

export async function addLocalPost(
	/** `createdAt` is kept when given: a post from a pipeline zip keeps its place in the list. */
	post: Omit<LocalPost, "id" | "status" | "createdAt" | "updatedAt"> & { status?: LocalPostStatus; createdAt?: number },
): Promise<LocalPost> {
	const now = Date.now();
	const createdAt = post.createdAt && post.createdAt > 0 && post.createdAt <= now ? post.createdAt : now;
	const row: LocalPost = { ...post, id: newPostId(), status: post.status ?? "review", createdAt, updatedAt: now };
	const lib = postLibrary();
	if (lib) {
		const written = await lib.writePost(toDisk(row));
		if (!written) throw new Error("The video could not be saved to this computer");
		if (row.video && !(await putPostVideo(lib, row.id, row.video))) {
			throw new Error("The video file could not be written to this computer");
		}
		changed(row.pipelineId);
		const saved = (await lib.listPosts()).find((p) => p.id === row.id);
		return saved ? fromDisk(saved) : { ...row, video: undefined };
	}
	await run("readwrite", (s) => s.put(row));
	changed(row.pipelineId);
	return row;
}

/** Newest first. `pipelineId` "*" lists every pipeline's (the desktop app's "Videos on this computer"). */
export async function listLocalPosts(pipelineId: string): Promise<LocalPost[]> {
	const lib = postLibrary();
	if (lib) {
		await moveBrowserPostsToFiles(lib);
		return (await lib.listPosts())
			.filter((p) => pipelineId === "*" || p.pipelineId === pipelineId)
			.map(fromDisk);
	}
	const rows =
		pipelineId === "*"
			? await run<LocalPost[]>("readonly", (s) => s.getAll())
			: await run<LocalPost[]>("readonly", (s) => s.index("pipelineId").getAll(pipelineId));
	return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function updateLocalPost(
	id: string,
	patch: Partial<Pick<LocalPost, "title" | "description" | "hashtags" | "status" | "sentToQueueId">>,
): Promise<LocalPost | null> {
	const lib = postLibrary();
	if (lib) {
		const row = (await lib.listPosts()).find((p) => p.id === id);
		if (!row) return null;
		const written = await lib.writePost({ ...toDisk(fromDisk(row)), ...patch });
		if (!written) return null;
		changed(written.pipelineId);
		return fromDisk(written);
	}
	const row = await run<LocalPost | undefined>("readonly", (s) => s.get(id));
	if (!row) return null;
	const next: LocalPost = { ...row, ...patch, updatedAt: Date.now() };
	await run("readwrite", (s) => s.put(next));
	changed(next.pipelineId);
	return next;
}

export async function deleteLocalPost(id: string): Promise<void> {
	const lib = postLibrary();
	if (lib) {
		const row = (await lib.listPosts()).find((p) => p.id === id);
		await lib.removePost(id);
		if (row) changed(row.pipelineId);
		return;
	}
	const row = await run<LocalPost | undefined>("readonly", (s) => s.get(id));
	await run("readwrite", (s) => s.delete(id));
	if (row) changed(row.pipelineId);
}

/** A file name for a post's MP4. */
export function postFileName(post: Pick<LocalPost, "title" | "ratioId">): string {
	const base = post.title.replace(/[^\w\s-]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "video";
	return `${base}${post.ratioId ? `-${post.ratioId.replace(":", "x")}` : ""}.mp4`;
}
