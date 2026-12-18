import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { sessionMayMintLinks } from "@/lib/auth/link-session";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	mintRecorderToken,
	isRecorderAuthConfigured,
} from "@/lib/recorder/auth";

/**
 * POST /api/recorder/token
 *
 * Called from the (authenticated) editor iframe to mint a short-lived recorder
 * token for the current user. The editor puts this token in the
 * /recorder/authorize URL so the recorder — which may open as a top-level
 * Safari tab on iOS, where the iframe identity is lost — can establish
 * its own first-party session and upload as the logged-in user.
 *
 * Body: { projectId?, folderId?, pipelineId? } (an `experienceId` older tabs send is ignored)
 * → { token }  |  { available: false }  (signing secret not configured)
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const cookieValue = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(cookieValue);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	// The token opens a session of its own: only the person's own full sign-in makes one, never
	// a short session a link opened or a worker box's (it would outlive the cookie it came from).
	if (!sessionMayMintLinks(cookieValue)) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	if (!isRecorderAuthConfigured()) {
		return Response.json({ available: false });
	}

	let projectId: string | null = null;
	let folderId: string | null = null;
	let pipelineId: string | null = null;
	try {
		const body = (await request.json()) as {
			projectId?: string;
			folderId?: string;
			pipelineId?: string;
		};
		if (body?.projectId) projectId = body.projectId;
		if (body?.folderId) folderId = body.folderId;
		if (body?.pipelineId) pipelineId = body.pipelineId;
	} catch {
		// No body is fine — all fields are optional.
	}

	const token = mintRecorderToken({
		userId,
		projectId,
		folderId,
		pipelineId,
	});
	return Response.json({ available: true, token });
}
