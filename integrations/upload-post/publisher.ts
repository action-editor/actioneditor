/**
 * Upload-Post as a publisher. Every
 * connection is the person's own: they bring an Upload-Post API key, free or
 * paid, and their plan there decides what they can post (the free plan has no
 * TikTok and ten uploads a month). This install holds no key of its own.
 *
 * Upload-Post schedules natively and reports what happened: a post now is
 * handed over as a background upload and its outcome read from the status
 * endpoint (core's cron asks); a scheduled post is a job that can be moved or
 * cancelled until a minute before its time.
 *
 * Server only.
 */

import type { Publisher, PublisherContext, PublishOutcome, Receipt } from "@/lib/posting/types";
import { isTimeout, storedApiKey, uploadPostCall } from "./api";
import { uploadPostConnect } from "./connect";
import { readUploadPostPosts } from "./posts";
import {
	toUploadPostFields,
	UPLOAD_POST_SUPPORT,
	uploadPostCreateOutcome,
	uploadPostEndpoint,
	uploadPostErrorCode,
	uploadPostMessage,
	uploadPostProfileOf,
	uploadPostStatusOutcome,
	uploadPostSummary,
} from "./map";

const NO_KEY: PublishOutcome = {
	state: "failed",
	code: "needs_reconnect",
	message: "This account's Upload-Post key is missing. Connect Upload-Post again in Settings.",
};

async function keyFor(ctx: PublisherContext, connectionId: string | null): Promise<string | null> {
	return storedApiKey(await ctx.credentials?.(connectionId));
}

function inFuture(iso: string | null): boolean {
	return !!iso && new Date(iso).getTime() > Date.now();
}

async function readStatus(receipt: Receipt, apiKey: string, ctx: PublisherContext): Promise<PublishOutcome> {
	const query: Record<string, string> = receipt.externalRequestId
		? { request_id: receipt.externalRequestId }
		: { job_id: receipt.externalPostId ?? "" };
	const reply = await uploadPostCall(apiKey, "/uploadposts/status", { query }, ctx.fetch);
	return uploadPostStatusOutcome(reply.status, reply.body, receipt.platform ?? "", inFuture(receipt.scheduledFor));
}

/** Our affiliate link; it includes a coupon for up to 30% off the monthly subscription. */
export const UPLOAD_POST_AFFILIATE_URL = "https://upload-post.com/?ref=TDXZ8KPC";

export const uploadPostPublisher: Publisher = {
	id: "upload-post",
	label: "Upload-Post",
	signupUrl: (env = process.env) => env.UPLOAD_POST_SIGNUP_URL?.trim() || UPLOAD_POST_AFFILIATE_URL,
	// Our affiliate link carries a coupon (up to 30% off the monthly subscription); another link may not.
	signupCoupon: (env = process.env) => uploadPostPublisher.signupUrl(env) === UPLOAD_POST_AFFILIATE_URL,
	// Own keys only: there is no install-wide Upload-Post account.
	levels: () => ({ hosted: false, own: true }),
	platforms: UPLOAD_POST_SUPPORT,
	scheduling: { native: true, minLeadMs: 2 * 60_000, edit: true, editLockMs: 60_000, cancel: true },
	reportsStatus: true,
	idempotent: true,
	mediaFetchedAt: "accept",
	connect: uploadPostConnect,
	guide: {
		body: "Reaches X, Threads, Bluesky, Discord, Telegram, Mastodon, WordPress and more as well as the main platforms. A free account includes 10 uploads a month (TikTok needs a paid Upload-Post plan). Open a free account, copy your API key and paste it below.",
		linkLabel: "Get a free Upload-Post account",
		couponNote: "Our link is an affiliate link and includes a coupon that saves you up to 30% off your monthly subscription.",
		messageKeys: { body: "uploadPostBody", linkLabel: "uploadPostLink", couponNote: "uploadPostCoupon" },
	},
	summarizePost: uploadPostSummary,

	async connectMethods() {
		return [{ id: "own-key", available: true }];
	},

	async publish(req, ctx): Promise<PublishOutcome> {
		const apiKey = await keyFor(ctx, req.account.connectionId);
		if (!apiKey) return NO_KEY;
		const profile = uploadPostProfileOf(req.account);
		const built = toUploadPostFields(req.post, profile, req.scheduledFor);
		if ("error" in built) return { state: "failed", code: "unsupported", message: built.error };
		const payload = { endpoint: uploadPostEndpoint(req.post), fields: built.fields };
		try {
			const reply = await uploadPostCall(
				apiKey,
				payload.endpoint,
				{ fields: built.fields, idempotencyKey: req.idempotencyKey },
				ctx.fetch,
			);
			return uploadPostCreateOutcome(reply.status, reply.body, req.post.platform, payload);
		} catch (err) {
			// No answer: Upload-Post may or may not have the post. The status check settles it.
			if (isTimeout(err)) return { state: "unknown", message: "Upload-Post did not answer in time.", payload };
			return { state: "failed", code: "provider", message: err instanceof Error ? err.message : "Upload-Post call failed", payload };
		}
	},

	async reschedule(receipt, scheduledFor, ctx): Promise<PublishOutcome> {
		if (!receipt.externalPostId) return { state: "failed", code: "provider", message: "This post has no Upload-Post job to move." };
		const apiKey = await keyFor(ctx, receipt.connectionId);
		if (!apiKey) return NO_KEY;
		try {
			const reply = await uploadPostCall(
				apiKey,
				`/uploadposts/schedule/${encodeURIComponent(receipt.externalPostId)}`,
				{ method: "PATCH", json: { scheduled_date: scheduledFor, timezone: "UTC" } },
				ctx.fetch,
			);
			if (reply.status >= 200 && reply.status < 300) return { state: "accepted", externalPostId: receipt.externalPostId };
			return {
				state: "failed",
				code: uploadPostErrorCode(reply.status, reply.body),
				message: uploadPostMessage(reply.body, `Upload-Post answered ${reply.status}`),
				response: reply.body,
			};
		} catch (err) {
			return { state: "failed", code: "provider", message: err instanceof Error ? err.message : "Upload-Post call failed" };
		}
	},

	/**
	 * Only a scheduled job can be taken back, and only until Upload-Post picks
	 * it up. Anything else (a background upload, a job in progress, a job it no
	 * longer lists but may have posted) is reported as not cancelled.
	 */
	async cancel(receipt, ctx) {
		if (!receipt.externalPostId) return "failed";
		const apiKey = await keyFor(ctx, receipt.connectionId);
		if (!apiKey) return "failed";
		try {
			const reply = await uploadPostCall(
				apiKey,
				`/uploadposts/schedule/${encodeURIComponent(receipt.externalPostId)}`,
				{ method: "DELETE" },
				ctx.fetch,
			);
			if (reply.status >= 200 && reply.status < 300) return "cancelled";
			return "failed";
		} catch (err) {
			console.error(`[upload-post] cancel failed for job ${receipt.externalPostId}:`, err);
			return "failed";
		}
	},

	async status(receipt, ctx): Promise<PublishOutcome> {
		if (!receipt.externalRequestId && !receipt.externalPostId) return { state: "unknown", message: "Nothing to ask Upload-Post about." };
		const apiKey = await keyFor(ctx, receipt.connectionId);
		if (!apiKey) return { state: "unknown", message: NO_KEY.state === "failed" ? NO_KEY.message : "" };
		try {
			return await readStatus(receipt, apiKey, ctx);
		} catch (err) {
			return { state: "unknown", message: err instanceof Error ? err.message : "Upload-Post could not be reached." };
		}
	},
	async posts(account, limit, ctx) {
		const apiKey = await keyFor(ctx, account.connectionId);
		if (!apiKey) throw new Error("no Upload-Post key");
		return readUploadPostPosts(apiKey, uploadPostProfileOf(account), account.platform, limit, ctx.fetch);
	},
};
