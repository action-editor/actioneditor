/**
 * Community on this site: its
 * boards, threads and posts, read and written with the service role
 *. Server only. The rules
 * are lib/community/types.ts; the routes are /api/community/*.
 *
 * No Realtime (owner rule): a page reads a thread when it opens it, after
 * posting and when the person presses refresh.
 */

import type { AppRequest } from "@/src/web/http";
import { adminEmails, isInstallOwner } from "@/lib/auth/admin";
import { learnCallerForRequest } from "@/lib/learn/viewer";
import { sendEmail } from "@/lib/email/send";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { appOrigin } from "@/lib/site/app-origin";
import { siteSettings } from "@/lib/site/settings";
import { getAppExperienceName } from "@/lib/site/account-pages";
import { accessForUser } from "@/lib/access/store";
import { ALL_ACCESS, NO_ACCESS } from "@/lib/access/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing, trainingSearchQuery } from "@/lib/training/types";
import { buildReplyEmail, replyEmailKey, unsubscribeToken } from "./email";
import {
	authorName,
	type BoardListItem,
	type BoardRow,
	canReadBoard,
	canSeeBoard,
	canSeeStatus,
	CommunityInputError,
	type CommunityViewer,
	newPostStatus,
	type PostAuthor,
	type PostItem,
	type PostRefusal,
	type PostStatus,
	postBody,
	postRefusal,
	REPORT_REASON_MAX,
	sortThreads,
	type ThreadListItem,
	type ThreadSort,
	threadTitle,
} from "./types";

const BOARD_COLS = "id, title, summary, color, access, position, published";
const THREAD_COLS = "id, board_id, author_id, title, status, pinned, closed, post_count, last_post_at, created_at";
const POST_COLS = "id, thread_id, author_id, body, status, created_at, edited_at";
const UUID = /^[0-9a-f-]{36}$/i;

/** Why a post was refused, as an error a route turns into 403 or 429. */
export class CommunityRefusedError extends Error {
	constructor(readonly reason: PostRefusal) {
		super(reason);
	}
}

/** Who is asking: signed out, an account, or one of the site's owners. Never fails. */
export async function communityViewerForRequest(request: AppRequest): Promise<CommunityViewer> {
	const caller = await learnCallerForRequest(request);
	if (!caller) return { userId: null, owner: false, access: NO_ACCESS };
	// Through a linked site the account reads what it holds, never as an owner.
	let owner = false;
	if (caller.via === "session") {
		const { data } = await getServiceSupabase().from("users").select("email").eq("id", caller.userId).maybeSingle();
		owner = isInstallOwner(data as { email?: string | null } | null);
	}
	return { userId: caller.userId, owner, access: owner ? ALL_ACCESS : await accessForUser(caller.userId) };
}

function status(v: unknown): PostStatus {
	return v === "pending" || v === "hidden" ? v : "visible";
}

function toBoard(r: Record<string, unknown>): BoardRow {
	return {
		id: String(r.id),
		title: String(r.title ?? ""),
		summary: String(r.summary ?? ""),
		color: typeof r.color === "string" ? r.color : null,
		access: r.access === "open" ? "open" : "locked",
		position: Number(r.position ?? 0),
		published: r.published === true,
	};
}

/** Names of the given accounts as others see them (never their email), and whether each is an owner. */
async function authorsFor(ids: (string | null)[]): Promise<Map<string, PostAuthor>> {
	const unique = [...new Set(ids.filter((id): id is string => !!id))];
	const out = new Map<string, PostAuthor>();
	if (!unique.length) return out;
	const { data } = await getServiceSupabase().from("users").select("id, name, email").in("id", unique);
	const owners = adminEmails();
	for (const r of (data ?? []) as { id: string; name: string | null; email: string | null }[]) {
		out.set(r.id, { id: r.id, name: authorName(r.name), owner: isInstallOwner(r, owners) });
	}
	return out;
}

const GONE: PostAuthor = { id: null, name: "Former member", owner: false };

function author(map: Map<string, PostAuthor>, id: unknown): PostAuthor {
	return (typeof id === "string" && map.get(id)) || GONE;
}

async function getBoard(boardId: string): Promise<BoardRow | null> {
	if (!UUID.test(boardId)) return null;
	const { data } = await getServiceSupabase().from("community_boards").select(BOARD_COLS).eq("id", boardId).maybeSingle();
	return data ? toBoard(data as Record<string, unknown>) : null;
}

/** Every board the viewer may see, in order. A site without the tables yet has none. */
export async function listBoards(viewer: CommunityViewer): Promise<BoardListItem[]> {
	let q = getServiceSupabase().from("community_boards").select(BOARD_COLS).order("position").order("created_at");
	if (!viewer.owner) q = q.eq("published", true);
	const { data, error } = await q;
	if (error && tableMissing(error)) return [];
	if (error) throw new Error(error.message);
	return (data ?? [])
		.map((r) => toBoard(r as Record<string, unknown>))
		.filter((b) => canSeeBoard(viewer, b))
		.map((b) => ({ ...b, open: canReadBoard(viewer, b) }));
}

/** Whether the person is banned from the community, or muted on this board. */
async function banState(userId: string, boardId: string): Promise<{ banned: boolean; muted: boolean }> {
	const { data } = await getServiceSupabase()
		.from("community_bans")
		.select("board_id")
		.eq("user_id", userId)
		.or(`board_id.is.null,board_id.eq.${boardId}`);
	const rows = (data ?? []) as { board_id: string | null }[];
	return { banned: rows.some((r) => r.board_id === null), muted: rows.some((r) => r.board_id === boardId) };
}

async function recentPostCount(userId: string): Promise<number> {
	const since = new Date(Date.now() - 3_600_000).toISOString();
	const { count } = await getServiceSupabase()
		.from("community_posts")
		.select("id", { count: "exact", head: true })
		.eq("author_id", userId)
		.gte("created_at", since);
	return count ?? 0;
}

async function hasVisiblePost(userId: string): Promise<boolean> {
	const { count } = await getServiceSupabase()
		.from("community_posts")
		.select("id", { count: "exact", head: true })
		.eq("author_id", userId)
		.eq("status", "visible");
	return (count ?? 0) > 0;
}

/** Why the viewer may not post on this board (or in this thread) now, or null. */
async function refusalFor(viewer: CommunityViewer, board: BoardRow, closed = false): Promise<PostRefusal | null> {
	if (!viewer.userId || viewer.owner) return postRefusal(viewer, board, { banned: false, muted: false, recentPosts: 0 });
	const [bans, recent] = await Promise.all([banState(viewer.userId, board.id), recentPostCount(viewer.userId)]);
	return postRefusal(viewer, board, { ...bans, closed, recentPosts: recent });
}

/** Recounts a thread's visible posts and newest post time after a post changes. */
export async function recountThread(threadId: string): Promise<void> {
	const db = getServiceSupabase();
	const { data, count } = await db
		.from("community_posts")
		.select("created_at", { count: "exact" })
		.eq("thread_id", threadId)
		.eq("status", "visible")
		.order("created_at", { ascending: false })
		.limit(1);
	const last = (data?.[0] as { created_at?: string } | undefined)?.created_at;
	const patch: Record<string, unknown> = { post_count: count ?? 0, updated_at: new Date().toISOString() };
	if (last) patch.last_post_at = last;
	await db.from("community_threads").update(patch).eq("id", threadId);
}

function toThreadItem(r: Record<string, unknown>, authors: Map<string, PostAuthor>, viewer: CommunityViewer): ThreadListItem {
	const posts = Number(r.post_count ?? 0);
	return {
		id: String(r.id),
		board_id: String(r.board_id),
		title: String(r.title ?? ""),
		author: author(authors, r.author_id),
		status: status(r.status),
		pinned: r.pinned === true,
		closed: r.closed === true,
		replies: Math.max(0, posts - 1),
		last_post_at: String(r.last_post_at ?? r.created_at ?? ""),
		created_at: String(r.created_at ?? ""),
		mine: viewer.userId !== null && r.author_id === viewer.userId,
	};
}

export type BoardAnswer =
	| { found: false }
	| { found: true; board: BoardListItem; threads: ThreadListItem[]; refusal: PostRefusal | null };

/**
 * A board's threads, newest activity (or newest thread) first, pinned on top.
 * A viewer who may not read the board gets no threads, not even their titles
 * (D1): the page shows its sales page instead. `q` searches titles and post text.
 */
export async function listThreads(viewer: CommunityViewer, boardId: string, sort: ThreadSort, q = ""): Promise<BoardAnswer> {
	const board = await getBoard(boardId);
	if (!board || !canSeeBoard(viewer, board)) return { found: false };
	const db = getServiceSupabase();
	if (!canReadBoard(viewer, board)) {
		return { found: true, board: { ...board, open: false }, threads: [], refusal: await refusalFor(viewer, board) };
	}
	let ids: string[] | null = null;
	const query = q.trim() ? trainingSearchQuery(q) : null;
	if (query) {
		const [byTitle, byText] = await Promise.all([
			db.from("community_threads").select("id").eq("board_id", board.id).textSearch("search", query, { config: "simple" }).limit(100),
			db.from("community_posts").select("thread_id").eq("status", "visible").textSearch("search", query, { config: "simple" }).limit(300),
		]);
		ids = [
			...new Set([
				...((byTitle.data ?? []) as { id: string }[]).map((r) => r.id),
				...((byText.data ?? []) as { thread_id: string }[]).map((r) => r.thread_id),
			]),
		];
		if (!ids.length) return { found: true, board: { ...board, open: true }, threads: [], refusal: await refusalFor(viewer, board) };
	}
	let sel = db
		.from("community_threads")
		.select(THREAD_COLS)
		.eq("board_id", board.id)
		.order(sort === "new" ? "created_at" : "last_post_at", { ascending: false })
		.limit(100);
	if (ids) sel = sel.in("id", ids.slice(0, 300));
	const { data, error } = await sel;
	if (error) throw new Error(error.message);
	const rows = ((data ?? []) as Record<string, unknown>[]).filter((r) =>
		canSeeStatus(viewer, status(r.status), typeof r.author_id === "string" ? r.author_id : null),
	);
	const authors = await authorsFor(rows.map((r) => (typeof r.author_id === "string" ? r.author_id : null)));
	const threads = sortThreads(
		rows.map((r) => toThreadItem(r, authors, viewer)),
		sort,
	);
	return { found: true, board: { ...board, open: true }, threads, refusal: await refusalFor(viewer, board) };
}

export type ThreadAnswer =
	| { found: false }
	| { found: true; open: false; board: BoardListItem }
	| { found: true; open: true; thread: ThreadListItem; board: BoardListItem; posts: PostItem[]; refusal: PostRefusal | null };

/** One thread: its posts when the viewer may read the board, else only which board it is on. */
export async function getThread(viewer: CommunityViewer, threadId: string): Promise<ThreadAnswer> {
	if (!UUID.test(threadId)) return { found: false };
	const db = getServiceSupabase();
	const { data } = await db.from("community_threads").select(THREAD_COLS).eq("id", threadId).maybeSingle();
	if (!data) return { found: false };
	const row = data as Record<string, unknown>;
	const board = await getBoard(String(row.board_id));
	if (!board || !canSeeBoard(viewer, board)) return { found: false };
	if (!canSeeStatus(viewer, status(row.status), typeof row.author_id === "string" ? row.author_id : null)) return { found: false };
	if (!canReadBoard(viewer, board)) return { found: true, open: false, board: { ...board, open: false } };
	const { data: postRows, error } = await db.from("community_posts").select(POST_COLS).eq("thread_id", threadId).order("created_at").limit(500);
	if (error) throw new Error(error.message);
	const visible = ((postRows ?? []) as Record<string, unknown>[]).filter((p) =>
		canSeeStatus(viewer, status(p.status), typeof p.author_id === "string" ? p.author_id : null),
	);
	const authors = await authorsFor([
		typeof row.author_id === "string" ? row.author_id : null,
		...visible.map((p) => (typeof p.author_id === "string" ? p.author_id : null)),
	]);
	const posts: PostItem[] = visible.map((p) => ({
		id: String(p.id),
		author: author(authors, p.author_id),
		body: String(p.body ?? ""),
		status: status(p.status),
		created_at: String(p.created_at ?? ""),
		edited_at: typeof p.edited_at === "string" ? p.edited_at : null,
		mine: viewer.userId !== null && p.author_id === viewer.userId,
	}));
	const thread = toThreadItem(row, authors, viewer);
	return {
		found: true,
		open: true,
		thread,
		board: { ...board, open: true },
		posts,
		refusal: await refusalFor(viewer, board, thread.closed),
	};
}

async function statusForNewPost(viewer: CommunityViewer): Promise<PostStatus> {
	const approveFirstPost = siteSettings().communityApproveFirstPost;
	if (viewer.owner || !approveFirstPost || !viewer.userId) return newPostStatus({ owner: viewer.owner, approveFirstPost, authorHasVisiblePost: true });
	return newPostStatus({ owner: false, approveFirstPost, authorHasVisiblePost: await hasVisiblePost(viewer.userId) });
}

/** Starts a thread on a board. Its text is its first post; a new member's waits for approval. */
export async function createThread(
	viewer: CommunityViewer,
	boardId: string,
	input: { title: unknown; body: unknown },
): Promise<{ id: string; status: PostStatus } | null> {
	const board = await getBoard(boardId);
	if (!board || !canSeeBoard(viewer, board)) return null;
	const title = threadTitle(input.title);
	const body = postBody(input.body);
	const refusal = await refusalFor(viewer, board);
	if (refusal) throw new CommunityRefusedError(refusal);
	const st = await statusForNewPost(viewer);
	const db = getServiceSupabase();
	const now = new Date().toISOString();
	const { data, error } = await db
		.from("community_threads")
		.insert({ board_id: board.id, author_id: viewer.userId, title, status: st, post_count: st === "visible" ? 1 : 0, last_post_at: now })
		.select("id")
		.single();
	if (error) throw new Error(error.message);
	const id = String((data as { id: string }).id);
	const { error: pErr } = await db.from("community_posts").insert({ thread_id: id, author_id: viewer.userId, body, status: st, created_at: now });
	if (pErr) {
		await db.from("community_threads").delete().eq("id", id);
		throw new Error(pErr.message);
	}
	return { id, status: st };
}

/** Replies in a thread. A new member's reply waits for approval; the thread's author may get an email. */
export async function replyToThread(
	viewer: CommunityViewer,
	threadId: string,
	input: { body: unknown },
	request?: Request,
): Promise<{ id: string; status: PostStatus } | null> {
	const got = await getThread(viewer, threadId);
	if (!got.found) return null;
	if (!got.open) throw new CommunityRefusedError(viewer.userId ? "locked" : "signIn");
	const body = postBody(input.body);
	if (got.refusal) throw new CommunityRefusedError(got.refusal);
	if (got.thread.status !== "visible" && !viewer.owner) throw new CommunityRefusedError("closed");
	const st = await statusForNewPost(viewer);
	const db = getServiceSupabase();
	const { data, error } = await db
		.from("community_posts")
		.insert({ thread_id: threadId, author_id: viewer.userId, body, status: st })
		.select("id")
		.single();
	if (error) throw new Error(error.message);
	if (st === "visible") {
		await recountThread(threadId);
		await emailThreadAuthor(threadId, viewer.userId, request).catch(() => {});
	}
	return { id: String((data as { id: string }).id), status: st };
}

/**
 * Tells a thread's author about a reply (when the site sends these and they
 * did not turn them off). Called when a reply becomes visible: at once, or
 * when an owner approves it. Not without an address that is surely the site's:
 * the email carries a token that turns these emails off.
 */
export async function emailThreadAuthor(threadId: string, replierId: string | null, request?: Request): Promise<void> {
	if (!siteSettings().communityReplyEmails) return;
	const db = getServiceSupabase();
	const { data: thread } = await db.from("community_threads").select("id, title, author_id, status").eq("id", threadId).maybeSingle();
	const t = thread as { id: string; title: string; author_id: string | null; status: string } | null;
	if (!t?.author_id || t.author_id === replierId || t.status !== "visible") return;
	const [{ data: optout }, { data: user }, authors] = await Promise.all([
		db.from("community_email_optouts").select("user_id").eq("user_id", t.author_id).maybeSingle(),
		db.from("users").select("email").eq("id", t.author_id).maybeSingle(),
		authorsFor([replierId]),
	]);
	if (optout) return;
	const to = guestCheckoutEmail((user as { email?: string | null } | null)?.email ?? null);
	const origin = appOrigin({ request, forOthers: true });
	if (!to || !origin) return;
	const message = buildReplyEmail({
		siteName: getAppExperienceName() || "Action Editor",
		threadTitle: t.title,
		replier: author(authors, replierId).name,
		openUrl: `${origin}/app?thread=${encodeURIComponent(t.id)}`,
		unsubscribeUrl: `${origin}/api/community/unsubscribe?t=${encodeURIComponent(unsubscribeToken(t.author_id))}`,
	});
	await sendEmail({ to, ...message, idempotencyKey: replyEmailKey(t.id, t.author_id), tags: { kind: "community-reply" } });
}

async function ownPost(viewer: CommunityViewer, postId: string): Promise<{ id: string; thread_id: string; author_id: string | null } | null> {
	if (!viewer.userId || !UUID.test(postId)) return null;
	const { data } = await getServiceSupabase().from("community_posts").select("id, thread_id, author_id").eq("id", postId).maybeSingle();
	const post = data as { id: string; thread_id: string; author_id: string | null } | null;
	if (!post) return null;
	return post.author_id === viewer.userId || viewer.owner ? post : null;
}

/** Changes the text of the viewer's own post (owners moderate by hiding, not by rewriting). */
export async function editPost(viewer: CommunityViewer, postId: string, input: { body: unknown }): Promise<boolean> {
	const post = await ownPost(viewer, postId);
	if (!post || post.author_id !== viewer.userId) return false;
	const body = postBody(input.body);
	const { error } = await getServiceSupabase()
		.from("community_posts")
		.update({ body, edited_at: new Date().toISOString() })
		.eq("id", postId);
	if (error) throw new Error(error.message);
	return true;
}

/**
 * Deletes the viewer's own post (owners: anyone's). Deleting a thread's first
 * post deletes the thread, since the thread is that post's question.
 */
export async function deletePost(viewer: CommunityViewer, postId: string): Promise<boolean> {
	const post = await ownPost(viewer, postId);
	if (!post) return false;
	const db = getServiceSupabase();
	const { data: first } = await db
		.from("community_posts")
		.select("id")
		.eq("thread_id", post.thread_id)
		.order("created_at")
		.limit(1)
		.maybeSingle();
	if ((first as { id?: string } | null)?.id === post.id) {
		const { error } = await db.from("community_threads").delete().eq("id", post.thread_id);
		if (error) throw new Error(error.message);
		return true;
	}
	const { error } = await db.from("community_posts").delete().eq("id", post.id);
	if (error) throw new Error(error.message);
	await recountThread(post.thread_id);
	return true;
}

/** Deletes a whole thread with its posts: the site's owners any thread, a member their own. */
export async function deleteThread(viewer: CommunityViewer, threadId: string): Promise<boolean> {
	if (!viewer.userId || !UUID.test(threadId)) return false;
	let q = getServiceSupabase().from("community_threads").delete().eq("id", threadId);
	if (!viewer.owner) q = q.eq("author_id", viewer.userId);
	const { data, error } = await q.select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

/** Reports a post to the site's owners. Once per person and post; never one's own. */
export async function reportPost(viewer: CommunityViewer, postId: string, input: { reason: unknown }): Promise<boolean> {
	if (!viewer.userId || !UUID.test(postId)) return false;
	const db = getServiceSupabase();
	const { data } = await db.from("community_posts").select("id, thread_id, author_id").eq("id", postId).maybeSingle();
	const post = data as { id: string; thread_id: string; author_id: string | null } | null;
	if (!post) return false;
	if (post.author_id === viewer.userId) throw new CommunityInputError("You cannot report your own post.");
	// Only someone who can read the post can report it.
	const got = await getThread(viewer, post.thread_id);
	if (!got.found || !got.open || !got.posts.some((p) => p.id === post.id)) return false;
	const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, REPORT_REASON_MAX) : "";
	const { error } = await db
		.from("community_reports")
		.upsert({ post_id: post.id, reporter_id: viewer.userId, reason }, { onConflict: "post_id,reporter_id", ignoreDuplicates: true });
	if (error) throw new Error(error.message);
	return true;
}

/** Turns reply emails off (or back on) for an account. */
export async function setReplyEmailsOff(userId: string, off: boolean): Promise<void> {
	const db = getServiceSupabase();
	if (off) {
		const { error } = await db.from("community_email_optouts").upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
		if (error) throw new Error(error.message);
	} else {
		const { error } = await db.from("community_email_optouts").delete().eq("user_id", userId);
		if (error) throw new Error(error.message);
	}
}
