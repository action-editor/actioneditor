/**
 * Send a To review video made on this computer to an Action Editor account's
 * review queue, with its title, description and hashtags. From there the
 * account's posting and auto-posting take over: through our shared HighLevel
 * (paid plans) or the person's own HighLevel (any plan).
 *
 *   - On the AWS editor machine: through the account the machine is signed in
 *     to (its Settings page), by the machine's own `/__ae/review` route.
 *   - Signed in on the site (the desktop app's online mode too): through the
 *     session's own MCP tools: source_upload_url, a PUT, source_add_from_url,
 *     then queue_add_video.
 *   - A guest has no account: `howToSend` says what to do instead.
 */

import { invokeDirectorServerTool } from "@/lib/ai-director/run-mcp-tool";
import { desktopBridge } from "@/lib/desktop/bridge";
import { type LocalPost, postFileName, updateLocalPost } from "./local-posts";

export type SendRoute = "machine" | "session";

/** Pure: how this page can send a post to an account, or why it cannot. */
export function sendRouteFor(opts: { guest: boolean; machineCanSend: boolean }): SendRoute | null {
	if (opts.machineCanSend) return "machine";
	if (!opts.guest) return "session";
	return null;
}

/** How this page sends: the AWS machine's account, the signed-in session, or not at all. */
export function currentSendRoute(guest: boolean): SendRoute | null {
	return sendRouteFor({ guest, machineCanSend: Boolean(desktopBridge()?.saveTo?.sendToReview) });
}

export interface SentToAccount {
	queueItemId: string;
	pipelineName: string;
}

async function postVideoBlob(post: LocalPost): Promise<Blob> {
	if (post.video) return post.video;
	if (!post.videoUrl) throw new Error("This post has no video file any more.");
	const res = await fetch(post.videoUrl);
	if (!res.ok) throw new Error(`The video could not be read (${res.status}).`);
	const blob = await res.blob();
	return blob.type ? blob : blob.slice(0, blob.size, "video/mp4");
}

function result<T>(run: { ok: boolean; result?: unknown; error?: string }, what: string): T {
	if (!run.ok) throw new Error(run.error || `${what} failed`);
	return run.result as T;
}

/**
 * Sends the post and records the queue item on it. `pipelineId` is the
 * account pipeline it joins; without one it goes to "From my computer".
 */
export async function sendPostToAccount(
	post: LocalPost,
	opts: { guest: boolean; pipelineId?: string | null },
): Promise<SentToAccount> {
	const sent = await sendVideoToAccount(await postVideoBlob(post), post, opts);
	await updateLocalPost(post.id, { sentToQueueId: sent.queueItemId });
	return sent;
}

/** An MP4 and its copy into the account's review queue, with no post on this device behind it (a pipeline zip's). */
export async function sendVideoToAccount(
	blob: Blob,
	post: Pick<LocalPost, "title" | "description" | "hashtags" | "durationSec" | "ratioId" | "footageGaps">,
	opts: { guest: boolean; pipelineId?: string | null },
): Promise<SentToAccount> {
	const route = currentSendRoute(opts.guest);
	if (!route) throw new Error("Sign in to send videos to your account.");
	const name = postFileName(post);
	const copy = {
		title: post.title,
		description: post.description,
		hashtags: post.hashtags,
		...(post.durationSec ? { durationSec: post.durationSec } : {}),
		...(post.ratioId ? { ratioId: post.ratioId } : {}),
		...(post.footageGaps?.length ? { footageGaps: post.footageGaps } : {}),
		...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}),
	};

	let sent: SentToAccount;
	if (route === "machine") {
		const send = desktopBridge()?.saveTo?.sendToReview;
		if (!send) throw new Error("This machine cannot send videos to an account.");
		const out = await send(blob, name, copy);
		if (!out.ok) throw new Error(out.error);
		sent = { queueItemId: out.queueItemId, pipelineName: out.pipelineName };
	} else {
		const ticket = result<{ uploadUrl?: string; fileUrl?: string; projectId?: string }>(
			await invokeDirectorServerTool("source_upload_url", { filename: name, contentType: blob.type || "video/mp4", sizeBytes: blob.size }),
			"Getting an upload address",
		);
		if (!ticket?.uploadUrl || !ticket.fileUrl) throw new Error("Action Editor gave no upload address.");
		const put = await fetch(ticket.uploadUrl, {
			method: "PUT",
			headers: { "content-type": blob.type || "video/mp4", "x-upsert": "true" },
			body: blob,
		});
		if (!put.ok) throw new Error(`The upload failed (${put.status}).`);
		const added = result<{ item?: { url?: string | null }; fileUrl?: string; url?: string }>(
			await invokeDirectorServerTool("source_add_from_url", {
				url: ticket.fileUrl,
				name,
				mediaType: "video",
				...(ticket.projectId ? { projectId: ticket.projectId } : {}),
			}),
			"Saving the video to your account",
		);
		const queued = result<{ item?: { id?: string }; pipelineName?: string }>(
			await invokeDirectorServerTool("queue_add_video", { videoUrl: added?.item?.url || added?.fileUrl || added?.url || ticket.fileUrl, ...copy }),
			"Adding it to the review queue",
		);
		if (!queued?.item?.id) throw new Error("Action Editor did not add the video to the review queue.");
		sent = { queueItemId: queued.item.id, pipelineName: queued.pipelineName ?? "" };
	}
	return sent;
}
