/**
 * Community's shapes and rules.
 * Pure and browser-safe: the API routes, the rail and /admin → Community
 * share them.
 */

import type { LearnSource } from "@/lib/learn/types";
import { type AccessSet, coversBoard } from "@/lib/access/types";

export const BOARD_ACCESS = ["open", "locked"] as const;
export type BoardAccess = (typeof BOARD_ACCESS)[number];

export const POST_STATUSES = ["visible", "pending", "hidden"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export const THREAD_SORTS = ["activity", "new"] as const;
export type ThreadSort = (typeof THREAD_SORTS)[number];

/** Posts one person may write in an hour, threads included (owners have no limit). */
export const POSTS_PER_HOUR = 10;

export const THREAD_TITLE_MAX = 160;
export const POST_BODY_MAX = 20_000;
export const REPORT_REASON_MAX = 500;

export interface BoardRow {
	id: string;
	title: string;
	summary: string;
	color: string | null;
	access: BoardAccess;
	position: number;
	published: boolean;
}

/** A board as the rail and the panel see it. */
export interface BoardListItem extends BoardRow {
	/** The viewer may read its threads now. */
	open: boolean;
	/** Set on Action Editor's boards shown on another site (lib/learn/types.ts); absent for this site's. */
	source?: LearnSource;
}

/** Who wrote something, as others see it: never an email address. */
export interface PostAuthor {
	id: string | null;
	name: string;
	/** One of the site's owners. */
	owner: boolean;
}

export interface ThreadListItem {
	id: string;
	board_id: string;
	title: string;
	author: PostAuthor;
	status: PostStatus;
	pinned: boolean;
	closed: boolean;
	/** Replies: visible posts after the first. */
	replies: number;
	last_post_at: string;
	created_at: string;
	/** The viewer wrote it. */
	mine: boolean;
}

export interface PostItem {
	id: string;
	author: PostAuthor;
	body: string;
	status: PostStatus;
	created_at: string;
	edited_at: string | null;
	mine: boolean;
}

/** Who is looking: nobody signed in, an account, or one of the site's owners. */
export interface CommunityViewer {
	userId: string | null;
	owner: boolean;
	/** What the viewer's access products open (lib/access); owners hold everything. */
	access: AccessSet;
}

/** Whether the viewer sees that a board is there at all: unpublished ones are the owners'. */
export function canSeeBoard(viewer: CommunityViewer, board: Pick<BoardRow, "published">): boolean {
	return viewer.owner || board.published;
}

/**
 * Whether the viewer may see a board's threads (owner decision D1, changed
 * 2026-12-13: anyone sees that a locked board is there, and its sales page;
 * its threads, titles too, need an unlock). An open board is read by anyone, guests included.
 */
export function canReadBoard(viewer: CommunityViewer, board: Pick<BoardRow, "id" | "published" | "access">): boolean {
	if (viewer.owner) return true;
	if (!board.published) return false;
	return board.access === "open" || coversBoard(viewer.access, board.id);
}

/** Whether the viewer sees a thread or post with this status: hidden and pending ones are their author's and the owners'. */
export function canSeeStatus(viewer: CommunityViewer, status: PostStatus, authorId: string | null): boolean {
	if (status === "visible" || viewer.owner) return true;
	return status === "pending" && viewer.userId !== null && viewer.userId === authorId;
}

export type PostRefusal = "signIn" | "locked" | "banned" | "muted" | "closed" | "rateLimited";

/**
 * Why the viewer may not post on this board now, or null when they may. Owners
 * are never refused. `recentPosts` is how many they wrote in the last hour.
 */
export function postRefusal(
	viewer: CommunityViewer,
	board: Pick<BoardRow, "id" | "published" | "access">,
	opts: { banned: boolean; muted: boolean; closed?: boolean; recentPosts: number },
): PostRefusal | null {
	if (!viewer.userId) return "signIn";
	if (viewer.owner) return null;
	if (!canReadBoard(viewer, board)) return "locked";
	if (opts.banned) return "banned";
	if (opts.muted) return "muted";
	if (opts.closed) return "closed";
	if (opts.recentPosts >= POSTS_PER_HOUR) return "rateLimited";
	return null;
}

/**
 * A new post's status: it waits for approval when the site asks for that and
 * the author has no visible post here yet (a new member). Owners never wait.
 */
export function newPostStatus(opts: { owner: boolean; approveFirstPost: boolean; authorHasVisiblePost: boolean }): PostStatus {
	if (opts.owner || !opts.approveFirstPost || opts.authorHasVisiblePost) return "visible";
	return "pending";
}

/** The name shown on a post: the account's name, else a plain word (never the email). */
export function authorName(name: string | null | undefined, fallback = "Member"): string {
	const v = (name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
	return v || fallback;
}

/** Initials for an author's round badge. */
export function authorInitials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? "?").slice(0, 2);
	return letters.toUpperCase();
}

export class CommunityInputError extends Error {}

/** A thread title as typed: trimmed, one line; throws when empty or too long. */
export function threadTitle(raw: unknown): string {
	if (typeof raw !== "string") throw new CommunityInputError("Give the thread a title.");
	const v = raw.replace(/\s+/g, " ").trim();
	if (!v) throw new CommunityInputError("Give the thread a title.");
	if (v.length > THREAD_TITLE_MAX) throw new CommunityInputError(`The title is longer than ${THREAD_TITLE_MAX} characters.`);
	return v;
}

/** A post's text as typed: trimmed at the ends; throws when empty or too long. */
export function postBody(raw: unknown): string {
	if (typeof raw !== "string") throw new CommunityInputError("Write something first.");
	const v = raw.replace(/\r\n/g, "\n").trim();
	if (!v) throw new CommunityInputError("Write something first.");
	if (v.length > POST_BODY_MAX) throw new CommunityInputError(`The post is longer than ${POST_BODY_MAX} characters.`);
	return v;
}

export function parseThreadSort(raw: unknown): ThreadSort {
	return raw === "new" ? "new" : "activity";
}

/**
 * Threads in the order a board lists them: pinned first, then by newest
 * activity or newest thread.
 */
export function sortThreads<T extends Pick<ThreadListItem, "pinned" | "last_post_at" | "created_at">>(threads: T[], sort: ThreadSort): T[] {
	const key = sort === "new" ? "created_at" : "last_post_at";
	return threads.slice().sort((a, b) => {
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		return b[key] < a[key] ? -1 : b[key] > a[key] ? 1 : 0;
	});
}

/**
 * A post's time for "n minutes ago", never later than now: the database's
 * clock can run a few seconds ahead of the browser's, which would otherwise
 * read "in 15 seconds" for something just posted.
 */
export function pastTime(iso: string, now: Date): Date {
	const at = new Date(iso);
	return at.getTime() > now.getTime() ? now : at;
}
