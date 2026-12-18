import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { isLinked, learnRemote, learnSourceOn, unlink } from "@/lib/learn/link";
import { requestOrigin } from "@/lib/oauth/metadata";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * GET /api/ae/link → { on, linked, remote }: whether this site shows Action
 * Editor's training and community, and whether the signed-in member linked
 * their Action Editor account.
 * DELETE /api/ae/link: unlinks (ends the grant there, forgets the tokens here).
 */
export async function GET(request: AppRequest) {
	const on = learnSourceOn(requestOrigin(request));
	const session = await getSessionUserForRequest(request).catch(() => null);
	const userId = session?.ok ? session.internalUserId : null;
	return Response.json({ on, linked: on ? await isLinked(userId) : false, remote: learnRemote() }, { headers: NO_STORE });
}

export async function DELETE(request: AppRequest) {
	// Asked for by this site's own page only: another site's page cannot unlink a member who is signed in here.
	if (request.headers.get("origin") !== requestOrigin(request)) {
		return Response.json({ error: "This request did not come from this site." }, { status: 403, headers: NO_STORE });
	}
	const session = await getSessionUserForRequest(request).catch(() => null);
	if (!session?.ok) return Response.json({ error: "Sign in first." }, { status: 401, headers: NO_STORE });
	await unlink(session.internalUserId);
	return Response.json({ ok: true, linked: false }, { headers: NO_STORE });
}
