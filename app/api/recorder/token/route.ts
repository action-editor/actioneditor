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
 * Safari tab on iOS, where the iframe identity is lost — can save its takes to
 * this account. The token signs nobody in (lib/recorder/auth.ts).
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
	// The token works for two hours without a sign-in: only the person's own full sign-in makes
	// one, never a worker box's session or another short one (it would outlive the cookie).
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
