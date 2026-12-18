import type { AppRequest } from "@/src/web/http";
import * as media from "@/lib/library-media/transcripts";
import { libraryRouteParams } from "@/lib/library-media/route";

/** The caller's own library: the same handlers, with the library id from the session. */

export async function GET(request: AppRequest) {
	const ctx = await libraryRouteParams(request);
	if (ctx instanceof Response) return ctx;
	return media.GET(request, ctx);
}

export async function PATCH(request: AppRequest) {
	const ctx = await libraryRouteParams(request);
	if (ctx instanceof Response) return ctx;
	return media.PATCH(request, ctx);
}
