import type { AppRequest } from "@/src/web/http";
import { verifyRecorderToken } from "@/lib/recorder/auth";

/**
 * GET /recorder/authorize?token=...&modes=...
 *
 * What a recorder link opens: the editor's own recorder window (an iOS webview sends it to
 * Safari, where the editor's cookie is not) and the links `account_record_link` hands out. The
 * signed token (lib/recorder/auth.ts) is checked, and the recorder opens with it and with
 * where its claims say the take belongs.
 *
 * Nobody is signed in by it: no cookie is set, and the one the browser may have is left as it
 * is. The recorder sends the token with its own requests, and only the routes it needs read it
 * (lib/recorder/request-user.ts), so whoever holds a link can choose a folder and save a take
 * in it, and nothing else in the account answers them.
 */
export async function GET(request: AppRequest) {
	const params = request.nextUrl.searchParams;
	const token = params.get("token");
	const claims = verifyRecorderToken(token);
	if (!claims || !token) {
		return Response.json({ error: "invalid_recorder_token" }, { status: 401 });
	}

	const target = new URL("/recorder", request.nextUrl.origin);
	const modes = params.get("modes");
	if (modes) target.searchParams.set("modes", modes);
	// Forward the project/folder binding so the recorder can persist the
	// recording into the editor's current project (appears in the Assets panel).
	if (claims.projectId) target.searchParams.set("projectId", claims.projectId);
	if (claims.folderId) target.searchParams.set("folderId", claims.folderId);
	// A voice-clone link is mic-only with a minimum take; the flag comes from the
	// signed claims so the page can't be talked out of it by editing the URL.
	if (claims.voiceClone) {
		target.searchParams.set("purpose", "voice-clone");
		target.searchParams.set("modes", "mic");
	}
	// The page's only credential. It takes it off the address once it has it.
	target.searchParams.set("rt", token);

	return new Response(null, {
		status: 302,
		headers: { Location: target.toString(), "Cache-Control": "no-store" },
	});
}
