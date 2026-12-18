import type { AppRequest } from "@/src/web/http";
import {
	addBan,
	adminCommunity,
	createBoard,
	deleteBoard,
	deletePostAsOwner,
	deleteThread,
	liftBan,
	reorderBoards,
	resolveReport,
	setPostStatus,
	updateBoard,
	updateThread,
} from "@/lib/community/admin";
import { communityErrorResponse, NO_STORE } from "@/lib/community/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { SiteSettingError, saveSiteSettings, siteSettings } from "@/lib/site/settings";

/**
 * The site owner's community (/admin → Community, and the owner's buttons in
 * a thread).
 *
 * GET — { boards, pending, reports, bans, settings }
 * POST { action, … } — one change:
 *   createBoard { title, summary? } → { id }
 *   updateBoard { id, title?, summary?, color?, access?, published? }
 *   deleteBoard { id } / reorderBoards { ids }
 *   approvePost { id } / hidePost { id } / showPost { id } / deletePost { id }
 *   updateThread { id, pinned?, closed?, hidden? } / deleteThread { id }
 *   ban { user_id, board_id?, reason? } (board_id: mute on that board; none: ban from the community)
 *   liftBan { id } / resolveReport { id }
 *   settings { approveFirstPost?, replyEmails?, actionEditorSource?, learnRemotes? }
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	try {
		const data = await adminCommunity();
		const s = siteSettings();
		return Response.json(
			{ ...data, settings: { approveFirstPost: s.communityApproveFirstPost, replyEmails: s.communityReplyEmails, actionEditorSource: s.actionEditorSource, learnRemotes: s.learnRemotes } },
			{ headers: NO_STORE },
		);
	} catch (e) {
		return communityErrorResponse(e);
	}
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return Response.json({ error: "Send an action." }, { status: 400, headers: NO_STORE });
	const id = typeof body.id === "string" ? body.id : "";
	const found = (ok: boolean) =>
		ok ? Response.json({ ok: true }, { headers: NO_STORE }) : Response.json({ error: "Not found." }, { status: 404, headers: NO_STORE });
	try {
		switch (body.action) {
			case "createBoard":
				return Response.json({ id: await createBoard(owner.userId, body) }, { headers: NO_STORE });
			case "updateBoard":
				return found(await updateBoard(id, body));
			case "deleteBoard":
				return found(await deleteBoard(id));
			case "reorderBoards":
				await reorderBoards(body.ids);
				return found(true);
			case "approvePost":
			case "showPost":
				return found(await setPostStatus(id, "visible", request));
			case "hidePost":
				return found(await setPostStatus(id, "hidden", request));
			case "deletePost":
				return found(await deletePostAsOwner(id));
			case "updateThread":
				return found(await updateThread(id, body));
			case "deleteThread":
				return found(await deleteThread(id));
			case "ban":
				await addBan(owner.userId, body);
				return found(true);
			case "liftBan":
				return found(await liftBan(id));
			case "resolveReport":
				return found(await resolveReport(id, owner.userId));
			case "settings": {
				const changes: Record<string, unknown> = {};
				if (body.approveFirstPost !== undefined) changes.communityApproveFirstPost = body.approveFirstPost;
				if (body.replyEmails !== undefined) changes.communityReplyEmails = body.replyEmails;
				if (body.actionEditorSource !== undefined) changes.actionEditorSource = body.actionEditorSource;
				if (body.learnRemotes !== undefined) changes.learnRemotes = body.learnRemotes;
				const s = await saveSiteSettings(changes, { userId: owner.userId });
				return Response.json(
					{ settings: { approveFirstPost: s.communityApproveFirstPost, replyEmails: s.communityReplyEmails, actionEditorSource: s.actionEditorSource, learnRemotes: s.learnRemotes } },
					{ headers: NO_STORE },
				);
			}
			default:
				return Response.json({ error: "Unknown action." }, { status: 400, headers: NO_STORE });
		}
	} catch (e) {
		if (e instanceof SiteSettingError) return Response.json({ error: e.message }, { status: e.status, headers: NO_STORE });
		return communityErrorResponse(e);
	}
}
