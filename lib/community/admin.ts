/**
 * Running the community: the site owner's boards and moderation
 * (/admin → Community, and the owner's buttons in a thread). Server only;
 * every caller has already checked siteOwnerForRequest. Values are checked
 * here, so a route passes the body as it came.
 */

import { adminEmails, isInstallOwner } from "@/lib/auth/admin";
import { salesPageColumnMissing } from "@/lib/access/sales";
import { SALES_PAGE_MAX } from "@/lib/access/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { COURSE_COLORS } from "@/lib/training/types";
import { emailThreadAuthor, recountThread } from "./store";
import { authorName, BOARD_ACCESS, CommunityInputError } from "./types";

const UUID = /^[0-9a-f-]{36}$/i;

function text(v: unknown, field: string, max: number, required = false): string | undefined {
	if (v === undefined) return undefined;
	if (typeof v !== "string") throw new CommunityInputError(`${field} must be text.`);
	const s = v.trim();
	if (required && !s) throw new CommunityInputError(`${field} is required.`);
	if (s.length > max) throw new CommunityInputError(`${field} is longer than ${max} characters.`);
	return s;
}

function bool(v: unknown, field: string): boolean | undefined {
	if (v === undefined) return undefined;
	if (typeof v !== "boolean") throw new CommunityInputError(`${field} must be true or false.`);
	return v;
}

function id(v: unknown, field = "id"): string {
	if (typeof v !== "string" || !UUID.test(v)) throw new CommunityInputError(`${field} is not an id.`);
	return v;
}

async function names(ids: (string | null | undefined)[]): Promise<Map<string, { name: string; owner: boolean }>> {
	const unique = [...new Set(ids.filter((x): x is string => !!x))];
	const out = new Map<string, { name: string; owner: boolean }>();
	if (!unique.length) return out;
	const { data } = await getServiceSupabase().from("users").select("id, name, email").in("id", unique);
	const owners = adminEmails();
	for (const r of (data ?? []) as { id: string; name: string | null; email: string | null }[]) {
		out.set(r.id, { name: authorName(r.name), owner: isInstallOwner(r, owners) });
	}
	return out;
}

/**
 * Everything the owner's screen shows: the boards (unpublished too), posts
 * waiting for approval, open reports, and who is muted or banned.
 */
export async function adminCommunity(): Promise<Record<string, unknown>> {
	const db = getServiceSupabase();
	const [boards, pending, reports, bans] = await Promise.all([
		db.from("community_boards").select("*").order("position").order("created_at"),
		db
			.from("community_posts")
			.select("id, thread_id, author_id, body, created_at, community_threads(title, board_id)")
			.eq("status", "pending")
			.order("created_at")
			.limit(200),
		db
			.from("community_reports")
			.select("id, reason, created_at, reporter_id, community_posts(id, thread_id, author_id, body, status, community_threads(title, board_id))")
			.is("resolved_at", null)
			.order("created_at")
			.limit(200),
		db.from("community_bans").select("id, user_id, board_id, reason, created_at").order("created_at", { ascending: false }).limit(500),
	]);
	const err = boards.error ?? pending.error ?? reports.error ?? bans.error;
	if (err) throw new Error(err.message);
	type Joined = { title?: string; board_id?: string } | null;
	const pendingRows = (pending.data ?? []) as unknown as {
		id: string;
		thread_id: string;
		author_id: string | null;
		body: string;
		created_at: string;
		community_threads: Joined;
	}[];
	const reportRows = (reports.data ?? []) as unknown as {
		id: string;
		reason: string;
		created_at: string;
		reporter_id: string;
		community_posts: { id: string; thread_id: string; author_id: string | null; body: string; status: string; community_threads: Joined } | null;
	}[];
	const banRows = (bans.data ?? []) as { id: string; user_id: string; board_id: string | null; reason: string; created_at: string }[];
	const who = await names([
		...pendingRows.map((p) => p.author_id),
		...reportRows.flatMap((r) => [r.reporter_id, r.community_posts?.author_id]),
		...banRows.map((b) => b.user_id),
	]);
	const nameOf = (uid: string | null | undefined) => (uid ? (who.get(uid)?.name ?? "Former member") : "Former member");
	return {
		boards: boards.data ?? [],
		pending: pendingRows.map((p) => ({
			id: p.id,
			thread_id: p.thread_id,
			thread_title: p.community_threads?.title ?? "",
			board_id: p.community_threads?.board_id ?? null,
			author_id: p.author_id,
			author: nameOf(p.author_id),
			body: p.body,
			created_at: p.created_at,
		})),
		reports: reportRows
			.filter((r) => r.community_posts)
			.map((r) => ({
				id: r.id,
				reason: r.reason,
				created_at: r.created_at,
				reporter: nameOf(r.reporter_id),
				post_id: r.community_posts?.id,
				post_status: r.community_posts?.status,
				thread_id: r.community_posts?.thread_id,
				thread_title: r.community_posts?.community_threads?.title ?? "",
				board_id: r.community_posts?.community_threads?.board_id ?? null,
				author_id: r.community_posts?.author_id ?? null,
				author: nameOf(r.community_posts?.author_id),
				body: r.community_posts?.body ?? "",
			})),
		bans: banRows.map((b) => ({ ...b, name: nameOf(b.user_id) })),
	};
}

export async function createBoard(ownerId: string, body: Record<string, unknown>): Promise<string> {
	const db = getServiceSupabase();
	const title = text(body.title, "Title", 80, true) as string;
	const { count } = await db.from("community_boards").select("id", { count: "exact", head: true });
	const { data, error } = await db
		.from("community_boards")
		.insert({ title, summary: text(body.summary, "Summary", 400) ?? "", position: count ?? 0, created_by: ownerId })
		.select("id")
		.single();
	if (error) throw new Error(error.message);
	return String((data as { id: string }).id);
}

export async function updateBoard(boardId: string, body: Record<string, unknown>): Promise<boolean> {
	if (!UUID.test(boardId)) return false;
	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	const title = text(body.title, "Title", 80, true);
	if (title !== undefined) patch.title = title;
	const summary = text(body.summary, "Summary", 400);
	if (summary !== undefined) patch.summary = summary;
	const salesPage = text(body.sales_page, "Sales page", SALES_PAGE_MAX);
	if (salesPage !== undefined) patch.sales_page = salesPage;
	const published = bool(body.published, "Published");
	if (published !== undefined) patch.published = published;
	if (body.access !== undefined) {
		if (!(BOARD_ACCESS as readonly unknown[]).includes(body.access)) throw new CommunityInputError("Access is open or locked.");
		patch.access = body.access;
	}
	if (body.color !== undefined) {
		if (body.color !== null && !(COURSE_COLORS as readonly unknown[]).includes(body.color)) throw new CommunityInputError("Unknown color.");
		patch.color = body.color;
	}
	const { data, error } = await getServiceSupabase().from("community_boards").update(patch).eq("id", boardId).select("id");
	if (error) {
		const missing = salesPageColumnMissing(error.message);
		throw missing ? new CommunityInputError(missing) : new Error(error.message);
	}
	return (data ?? []).length > 0;
}

export async function deleteBoard(boardId: string): Promise<boolean> {
	if (!UUID.test(boardId)) return false;
	const { data, error } = await getServiceSupabase().from("community_boards").delete().eq("id", boardId).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

export async function reorderBoards(ids: unknown): Promise<void> {
	if (!Array.isArray(ids) || ids.length > 500 || ids.some((x) => typeof x !== "string" || !UUID.test(x))) {
		throw new CommunityInputError("ids must be a list of ids.");
	}
	const db = getServiceSupabase();
	await Promise.all(
		(ids as string[]).map(async (boardId, position) => {
			const { error } = await db.from("community_boards").update({ position }).eq("id", boardId);
			if (error) throw new Error(error.message);
		}),
	);
}

/**
 * Sets a post's status: approve (visible), hide, or show again. A thread's
 * first post carries its thread with it, so approving a new member's thread
 * opens the thread too. A reply that becomes visible may email the thread's
 * author.
 */
export async function setPostStatus(postId: string, next: "visible" | "hidden", request?: Request): Promise<boolean> {
	if (!UUID.test(postId)) return false;
	const db = getServiceSupabase();
	const { data } = await db.from("community_posts").select("id, thread_id, author_id, status").eq("id", postId).maybeSingle();
	const post = data as { id: string; thread_id: string; author_id: string | null; status: string } | null;
	if (!post) return false;
	const { error } = await db.from("community_posts").update({ status: next }).eq("id", post.id);
	if (error) throw new Error(error.message);
	const { data: first } = await db.from("community_posts").select("id").eq("thread_id", post.thread_id).order("created_at").limit(1).maybeSingle();
	const isFirst = (first as { id?: string } | null)?.id === post.id;
	if (isFirst) await db.from("community_threads").update({ status: next }).eq("id", post.thread_id);
	await recountThread(post.thread_id);
	if (next === "visible" && post.status === "pending" && !isFirst) await emailThreadAuthor(post.thread_id, post.author_id, request).catch(() => {});
	// Handling a reported post settles its reports.
	await db.from("community_reports").update({ resolved_at: new Date().toISOString() }).eq("post_id", post.id).is("resolved_at", null);
	return true;
}

export async function deletePostAsOwner(postId: string): Promise<boolean> {
	if (!UUID.test(postId)) return false;
	const db = getServiceSupabase();
	const { data } = await db.from("community_posts").select("id, thread_id").eq("id", postId).maybeSingle();
	const post = data as { id: string; thread_id: string } | null;
	if (!post) return false;
	const { data: first } = await db.from("community_posts").select("id").eq("thread_id", post.thread_id).order("created_at").limit(1).maybeSingle();
	if ((first as { id?: string } | null)?.id === post.id) return deleteThread(post.thread_id);
	const { error } = await db.from("community_posts").delete().eq("id", post.id);
	if (error) throw new Error(error.message);
	await recountThread(post.thread_id);
	return true;
}

export async function updateThread(threadId: string, body: Record<string, unknown>): Promise<boolean> {
	if (!UUID.test(threadId)) return false;
	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	const pinned = bool(body.pinned, "Pinned");
	if (pinned !== undefined) patch.pinned = pinned;
	const closed = bool(body.closed, "Closed");
	if (closed !== undefined) patch.closed = closed;
	if (body.hidden !== undefined) patch.status = bool(body.hidden, "Hidden") ? "hidden" : "visible";
	const { data, error } = await getServiceSupabase().from("community_threads").update(patch).eq("id", threadId).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

export async function deleteThread(threadId: string): Promise<boolean> {
	if (!UUID.test(threadId)) return false;
	const { data, error } = await getServiceSupabase().from("community_threads").delete().eq("id", threadId).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

/**
 * Mutes a person on one board (board_id) or bans them from the whole
 * community (no board_id). Owners cannot be muted or banned.
 */
export async function addBan(ownerId: string, body: Record<string, unknown>): Promise<void> {
	const userId = id(body.user_id, "user_id");
	const boardId = body.board_id == null ? null : id(body.board_id, "board_id");
	const db = getServiceSupabase();
	const { data } = await db.from("users").select("email").eq("id", userId).maybeSingle();
	if (!data) throw new CommunityInputError("No such account.");
	if (isInstallOwner(data as { email?: string | null })) throw new CommunityInputError("The site's owners cannot be muted or banned.");
	const reason = text(body.reason, "Reason", 500) ?? "";
	const { error } = await db
		.from("community_bans")
		.upsert({ user_id: userId, board_id: boardId, reason, created_by: ownerId }, { onConflict: "user_id,board_id" });
	if (error) throw new Error(error.message);
	// A ban also hides what they are still waiting to have approved.
	if (!boardId) {
		await db.from("community_posts").update({ status: "hidden" }).eq("author_id", userId).eq("status", "pending");
		await db.from("community_threads").update({ status: "hidden" }).eq("author_id", userId).eq("status", "pending");
	}
}

export async function liftBan(banId: string): Promise<boolean> {
	if (!UUID.test(banId)) return false;
	const { data, error } = await getServiceSupabase().from("community_bans").delete().eq("id", banId).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

export async function resolveReport(reportId: string, ownerId: string): Promise<boolean> {
	if (!UUID.test(reportId)) return false;
	const { data, error } = await getServiceSupabase()
		.from("community_reports")
		.update({ resolved_at: new Date().toISOString(), resolved_by: ownerId })
		.eq("id", reportId)
		.select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}
