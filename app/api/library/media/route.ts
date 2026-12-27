import type { AppRequest } from "@/src/web/http";
import * as media from "@/lib/library-media/items";
import { libraryRouteParams } from "@/lib/library-media/route";

/** The caller's own library: the same handlers, with the library id from the session. */

export async function GET(request: AppRequest) {
	const ctx = await libraryRouteParams(request);
	if (ctx instanceof Response) return ctx;
	return media.GET(request, ctx);
}

export async function POST(request: AppRequest) {
	// The recorder files its take here, from a link and with no sign-in.
	const ctx = await libraryRouteParams(request, undefined, { recorderLink: true });
	if (ctx instanceof Response) return ctx;
	return media.POST(request, ctx);
}
