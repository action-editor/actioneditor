/**
 * The post history: publish_receipts, one table whatever publisher sent a post
 * and whatever platform it went to.
 *
 * Intent first: a row is written before a publisher is called and updated with
 * the answer. If the row cannot be written the post is not sent, so there is
 * never a live post nobody can find to cancel.
 *
 * Server only. This file is the only code that writes the table.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { PostingAccount } from "./accounts";
import { CANCELLABLE_STATUSES, LIVE_STATUSES, queueReceiptKey, receiptStatusFor } from "./idempotency";
import type { PublishOutcome, Receipt, ReceiptStatus } from "./types";

type Supabase = SupabaseClient;

export type ReceiptSource = "queue" | "composer" | "board" | "mcp";

const RECEIPT_COLUMNS =
	"id, user_id, pipeline_queue_id, connection_id, publisher, platform, account_label, source, idempotency_key, mode, scheduled_for, status, external_post_id, external_request_id, external_workspace_id, external_account_id, post_url, payload, error_code, last_error, created_at, updated_at";

export interface ReceiptRow extends Receipt {
	pipelineQueueId: string | null;
	accountLabel: string | null;
	source: string;
	mode: "now" | "scheduled";
	postUrl: string | null;
	errorCode: string | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

export function toReceipt(r: Record<string, unknown>): ReceiptRow {
	return {
		id: r.id as string,
		userId: r.user_id as string,
		pipelineQueueId: (r.pipeline_queue_id as string | null) ?? null,
		connectionId: (r.connection_id as string | null) ?? null,
		publisher: r.publisher as string,
		platform: (r.platform as string | null) ?? null,
		accountLabel: (r.account_label as string | null) ?? null,
		source: (r.source as string) || "queue",
		mode: r.mode === "now" ? "now" : "scheduled",
		status: r.status as ReceiptStatus,
		scheduledFor: (r.scheduled_for as string | null) ?? null,
		externalPostId: (r.external_post_id as string | null) ?? null,
		externalRequestId: (r.external_request_id as string | null) ?? null,
		externalWorkspaceId: (r.external_workspace_id as string | null) ?? null,
		externalAccountId: (r.external_account_id as string | null) ?? null,
		postUrl: (r.post_url as string | null) ?? null,
		payload: r.payload ?? null,
		errorCode: (r.error_code as string | null) ?? null,
		lastError: (r.last_error as string | null) ?? null,
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
	};
}

/** The key for the next attempt to put a queue item on an account. */
export async function nextQueueReceiptKey(supabase: Supabase, queueId: string, connectionId: string): Promise<string> {
	const { count, error } = await supabase
		.from("publish_receipts")
		.select("id", { count: "exact", head: true })
		.eq("pipeline_queue_id", queueId)
		.eq("connection_id", connectionId);
	if (error) throw new Error(error.message);
	return queueReceiptKey(queueId, connectionId, count ?? 0);
}

export interface OpenReceiptInput {
	userId: string;
	queueId: string | null;
	account: PostingAccount;
	source: ReceiptSource;
	idempotencyKey: string;
	/** Null: now. */
	scheduledFor: string | null;
}

/**
 * Record the intent to post. Returns null when it could not be recorded (the
 * key is taken: someone else is already making this post; or the write
 * failed), and the caller must then not call the publisher.
 */
export async function openReceipt(supabase: Supabase, input: OpenReceiptInput): Promise<string | null> {
	const { data, error } = await supabase
		.from("publish_receipts")
		.insert({
			user_id: input.userId,
			pipeline_queue_id: input.queueId,
			connection_id: input.account.connectionId,
			publisher: input.account.publisher,
			platform: input.account.platform || null,
			account_label: input.account.displayName,
			source: input.source,
			idempotency_key: input.idempotencyKey,
			mode: input.scheduledFor ? "scheduled" : "now",
			scheduled_for: input.scheduledFor,
			status: "pending",
			external_workspace_id: input.account.externalWorkspaceId,
			external_account_id: input.account.externalAccountId,
		})
		.select("id")
		.maybeSingle();
	if (error || !data) {
		console.error("[posting] could not record a post before sending it:", error?.message ?? "no row");
		return null;
	}
	return data.id as string;
}

/** Write a publisher's answer onto the receipt. */
export async function settleReceipt(supabase: Supabase, receiptId: string, outcome: PublishOutcome): Promise<void> {
	const update: Record<string, unknown> = {
		status: receiptStatusFor(outcome),
		updated_at: new Date().toISOString(),
	};
	if (outcome.payload !== undefined) update.payload = outcome.payload;
	if (outcome.state === "failed") {
		update.error_code = outcome.code;
		update.last_error = outcome.message;
		if (outcome.response !== undefined) update.response = outcome.response;
	} else if (outcome.state === "unknown") {
		update.last_error = outcome.message ?? "No answer from the publisher.";
		if (outcome.requestId) update.external_request_id = outcome.requestId;
	} else {
		update.error_code = null;
		update.last_error = null;
		if (outcome.externalPostId) update.external_post_id = outcome.externalPostId;
		if (outcome.requestId) update.external_request_id = outcome.requestId;
		if (outcome.postUrl) update.post_url = outcome.postUrl;
		if (outcome.accountId) update.external_account_id = outcome.accountId;
		if (outcome.response !== undefined) update.response = outcome.response;
	}
	const { error } = await supabase.from("publish_receipts").update(update).eq("id", receiptId);
	if (error) console.error(`[posting] could not save the outcome of receipt ${receiptId}:`, error.message);
}

export async function markReceipt(
	supabase: Supabase,
	receiptId: string,
	fields: { status?: ReceiptStatus; scheduledFor?: string; payload?: unknown; lastError?: string | null },
): Promise<boolean> {
	const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (fields.status) update.status = fields.status;
	if (fields.scheduledFor) update.scheduled_for = fields.scheduledFor;
	if (fields.payload !== undefined) update.payload = fields.payload;
	if (fields.lastError !== undefined) update.last_error = fields.lastError;
	const { error } = await supabase.from("publish_receipts").update(update).eq("id", receiptId);
	if (error) console.error(`[posting] could not update receipt ${receiptId}:`, error.message);
	return !error;
}

/** A queue item's receipts in the given statuses, oldest first. */
export async function itemReceipts(
	supabase: Supabase,
	queueId: string,
	userId: string,
	statuses: readonly ReceiptStatus[] = CANCELLABLE_STATUSES,
): Promise<ReceiptRow[]> {
	const { data, error } = await supabase
		.from("publish_receipts")
		.select(RECEIPT_COLUMNS)
		.eq("pipeline_queue_id", queueId)
		.eq("user_id", userId)
		.in("status", [...statuses])
		.order("created_at", { ascending: true });
	if (error) {
		console.error("[posting] could not read a clip's posts:", error.message);
		throw new Error(error.message);
	}
	return (data ?? []).map((r) => toReceipt(r as Record<string, unknown>));
}

/** Whether a publisher may still be holding a post for this queue item. */
export async function itemHasLivePosts(supabase: Supabase, queueId: string, userId: string): Promise<boolean> {
	const { count, error } = await supabase
		.from("publish_receipts")
		.select("id", { count: "exact", head: true })
		.eq("pipeline_queue_id", queueId)
		.eq("user_id", userId)
		.in("status", [...LIVE_STATUSES]);
	if (error) throw new Error(error.message);
	return (count ?? 0) > 0;
}

/** For someone who tries to change such a clip, from a page left open or an AI app that did not see it go. */
export const GONE_OUT_MESSAGE = "This clip has already been posted, or is being posted right now, so nothing was changed.";

/** Whether each of these accounts has the clip, by its posts. One that names no account (it was removed since) may be anyone's. */
export function allHaveClip(posts: readonly ReceiptRow[], accountIds: unknown): boolean {
	const ids = Array.isArray(accountIds) ? accountIds : [];
	return posts.length > 0 && (posts.some((p) => !p.connectionId) || ids.every((id) => posts.some((p) => p.connectionId === id)));
}

/**
 * Every account this clip goes to has it, or is being handed it: approved or given a time again, it would be posted
 * twice. HighLevel does not say when a post went out. One it took counts as out once its time has passed, though the
 * clip itself still reads "scheduled".
 */
export async function clipHasGoneOut(
	supabase: Supabase,
	clip: { id: string; user_id: string; status?: unknown; scheduled_for?: unknown; selected_account_ids?: unknown },
): Promise<boolean> {
	if (clip.status === "posted" || clip.status === "posting") return true;
	if (clip.status !== "scheduled" || typeof clip.scheduled_for !== "string" || Date.parse(clip.scheduled_for) > Date.now()) return false;
	return allHaveClip(await itemReceipts(supabase, clip.id, clip.user_id, ["accepted", "published"]), clip.selected_account_ids);
}

/** One receipt of the user's, by id. */
export async function receiptById(supabase: Supabase, receiptId: string, userId: string): Promise<ReceiptRow | null> {
	const { data } = await supabase
		.from("publish_receipts")
		.select(RECEIPT_COLUMNS)
		.eq("id", receiptId)
		.eq("user_id", userId)
		.maybeSingle();
	return data ? toReceipt(data as Record<string, unknown>) : null;
}

/** A receipt in the shape the History tab has always read (the old ghl_scheduled_posts row). */
export interface LegacyScheduledPost {
	id: string;
	location_id: string | null;
	payload: unknown;
	scheduled_for: string | null;
	status: "pending" | "succeeded" | "failed" | "cancelled";
	attempts: number;
	last_error: string | null;
	ghl_post_id: string | null;
	source: string;
	publisher: string;
	created_at: string;
	/** The account and where it went, when the post history knows them. */
	platform: string | null;
	account_label: string | null;
	post_url: string | null;
}

/** Pure: the old status names. Accepted and published were both "succeeded"; no answer reads as pending. */
export function legacyStatus(status: ReceiptStatus): LegacyScheduledPost["status"] {
	if (status === "accepted" || status === "published") return "succeeded";
	if (status === "unknown") return "pending";
	return status;
}

export function toLegacyScheduledPost(r: ReceiptRow): LegacyScheduledPost {
	return {
		id: r.id,
		location_id: r.externalWorkspaceId,
		payload: r.payload,
		// A post sent at once has no time of its own: the old rows carried when it was sent.
		scheduled_for: r.scheduledFor ?? r.createdAt,
		status: legacyStatus(r.status),
		attempts: 1,
		last_error: r.lastError,
		ghl_post_id: r.externalPostId,
		source: r.source,
		publisher: r.publisher,
		created_at: r.createdAt,
		platform: r.platform,
		account_label: r.accountLabel,
		post_url: r.postUrl,
	};
}

/**
 * The person's posts, whichever publisher and wherever they were made (the
 * queue, the composer, the board, the MCP tools), in the old row shape: what
 * the Upcoming bar's History tab lists, as it did from the old table.
 */
export async function listDirectPosts(
	supabase: Supabase,
	userId: string,
	opts: { workspaceId?: string | null; status?: string | null; ascending?: boolean; limit?: number } = {},
): Promise<LegacyScheduledPost[]> {
	let query = supabase
		.from("publish_receipts")
		.select(RECEIPT_COLUMNS)
		.eq("user_id", userId)
		.order("scheduled_for", { ascending: opts.ascending === true })
		.limit(opts.limit ?? 50);
	if (opts.workspaceId) query = query.eq("external_workspace_id", opts.workspaceId);
	if (opts.status === "succeeded") query = query.in("status", ["accepted", "published"]);
	else if (opts.status === "pending") query = query.in("status", ["pending", "unknown"]);
	else if (opts.status) query = query.eq("status", opts.status);
	const { data, error } = await query;
	if (error) throw new Error(error.message);
	return (data ?? []).map((r) => toLegacyScheduledPost(toReceipt(r as Record<string, unknown>)));
}
