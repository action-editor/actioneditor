import type { AppRequest } from "@/src/web/http";
import { safeNextPath } from "@/lib/site/account-pages";
import { clearSessionCookieHeaders } from "@/lib/ghl/sso";

/** Clears the first-party session and returns to a same-site path. */
export async function GET(request: AppRequest): Promise<Response> {
	const next = safeNextPath(request.nextUrl.searchParams.get("next"), "/");
	const headers = new Headers({
		Location: new URL(next, request.url).toString(),
	});
	for (const cookie of clearSessionCookieHeaders()) {
		headers.append("Set-Cookie", cookie);
	}
	return new Response(null, { status: 302, headers });
}
