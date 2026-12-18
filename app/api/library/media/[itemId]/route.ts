import type { AppRequest } from "@/src/web/http";
import * as media from "@/lib/library-media/item";
import { libraryRouteParams } from "@/lib/library-media/route";

/** The caller's own library: the same handlers, with the library id from the session. */

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ itemId: string }> },
) {
	const ctx = await libraryRouteParams(request, params);
	if (ctx instanceof Response) return ctx;
	return media.PATCH(request, ctx);
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ itemId: string }> },
) {
	const ctx = await libraryRouteParams(request, params);
	if (ctx instanceof Response) return ctx;
	return media.DELETE(request, ctx);
}
