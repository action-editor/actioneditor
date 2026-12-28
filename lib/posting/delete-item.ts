/**
 * Deleting a clip from the queue: the app's own Delete and Reject (DELETE /api/pipeline-queue) and an AI
 * app's (queue_delete, queue_reject).
 *
 * Its posts are taken back first. When a service does not confirm that, the clip stays: the post may still go
 * out at its time, and the clip is the one place here that says so. It then names only the accounts a post is
 * still out for: the others' are gone. `anyway` deletes it all the same, for a post someone took down at the
 * service itself, or an account there that is gone.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { POST_STILL_LIVE } from "./held-post";
import { cancelQueueItemPosts, leaveOutTakenBack, type PostingDeps } from "./queue";

/** The clip as its caller read it, with the account it belongs to. */
export interface QueueItemToDelete {
	id: string;
	user_id: string;
	status: string;
	clip_title: string | null;
	pipeline_id: string | null;
}

export type DeletedItem =
	| { ok: true }
	| { ok: false; status: number; error: string; code?: typeof POST_STILL_LIVE; heldBy?: string; /** How many accounts' posts were taken back. */ takenBack?: number };

export async function deleteQueueItem(
	supabase: SupabaseClient,
	item: QueueItemToDelete,
	opts: { decidedBy: string; anyway?: boolean },
	deps: PostingDeps = {},
): Promise<DeletedItem> {
	const posts = await cancelQueueItemPosts(item.id, item.user_id, { ...deps, supabase }).catch((err) => {
		console.error(`[posting] could not take back the posts of ${item.id} before its delete:`, err);
		return { failed: 1, heldBy: [] as string[], takenBack: [] as string[] };
	});
	if (posts.failed > 0 && !opts.anyway) {
		const heldBy = posts.heldBy.join(", ");
		const takenBack = posts.takenBack.length;
		await leaveOutTakenBack(supabase, item.id, item.user_id, posts.takenBack);
		return {
			ok: false,
			status: 409,
			code: POST_STILL_LIVE,
			heldBy,
			takenBack,
			error: `This clip's post could not be taken back${heldBy ? ` from ${heldBy}` : ""}, so it may still go out at its time. The clip was kept${takenBack ? ", without the accounts whose post was taken back" : ""}. Try again, or delete the post there first.`,
		};
	}
	// A HighLevel workflow listening for rejections hears it before the row is gone.
	await import("@/integrations/highlevel-workflows").then((m) => m.noteQueueItemRemoved(supabase, item, opts.decidedBy));
	const { error } = await supabase.from("pipeline_queue").delete().eq("id", item.id).eq("user_id", item.user_id);
	return error ? { ok: false, status: 500, error: error.message } : { ok: true };
}
