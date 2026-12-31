import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import {
	createPublisherConnection,
	listPublisherConnections,
	publisherConnectUrl,
	removePublisherConnection,
	syncPublisherAccounts,
} from "@/lib/posting/connections";
import { ownConnectLinks } from "@/lib/posting/connect-link";
import { describePublishers } from "@/lib/posting/publishers";
import { PublisherConnectError } from "@/lib/posting/types";
import { shownOrigin } from "@/lib/site/app-origin";
import { safeReturnPath } from "@/lib/storage/connections";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The signed-in person's own accounts at posting services
 * (lib/posting/connections.ts): what each service's connect form asks for (an
 * Upload-Post API key, a webhook's address and secret). What goes in never
 * comes back out.
 *
 * GET — { publishers, connections }: the posting services this install has
 *   (with where to open an account at each, and the platforms each reaches),
 *   and what the person has connected.
 * POST { publisher, apiKey } — connect by pasting a key; its social accounts are imported.
 * POST { action: "sync", id } — import the accounts again.
 * POST { action: "connect-url", id, returnTo? } — a page at the service where more social accounts are connected.
 * DELETE ?id= — remove a connection and its accounts. Refused while one still has a scheduled post.
 */
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	try {
		const ctx = { userId: session.internalUserId };
		// Each service as it describes itself: its guide, its key form's fields and its own-account flow.
		// The list is lib/posting/publishers.ts; a new service appears here with no change to this route.
		const publishers = await describePublishers(ctx);
		const supabase = getServiceSupabase();
		const [connections, links] = await Promise.all([
			listPublisherConnections(supabase, session.internalUserId),
			// A connect link for each of the person's own services, to open or send to clients.
			ownConnectLinks(supabase, session.internalUserId, shownOrigin(request)).catch(() => []),
		]);
		return Response.json({ publishers, connections, links });
	} catch (e) {
		console.error("[posting-connections] list failed:", e);
		return Response.json({ error: "Could not list your posting connections" }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) return Response.json({ error: "Invalid JSON", code: "invalid" }, { status: 400 });
	const supabase = getServiceSupabase();
	const userId = session.internalUserId;
	const id = typeof body.id === "string" ? body.id : "";
	try {
		if (body.action === "sync") {
			if (!id) return Response.json({ error: "id is required", code: "invalid" }, { status: 400 });
			return Response.json({ sync: await syncPublisherAccounts(supabase, userId, id) });
		}
		if (body.action === "connect-url") {
			if (!id) return Response.json({ error: "id is required", code: "invalid" }, { status: 400 });
			const back = new URL(safeReturnPath(typeof body.returnTo === "string" ? body.returnTo : null), request.nextUrl.origin);
			back.searchParams.set("posting", "returned");
			back.searchParams.set("connection", id);
			return Response.json({ url: await publisherConnectUrl(supabase, userId, id, { returnUrl: back.href }) });
		}
		const publisher = typeof body.publisher === "string" ? body.publisher : "";
		if (!publisher) return Response.json({ error: "publisher is required", code: "invalid" }, { status: 400 });
		return Response.json(await createPublisherConnection(supabase, userId, publisher, body));
	} catch (e) {
		if (e instanceof PublisherConnectError) return Response.json({ error: e.message, code: e.code }, { status: e.status });
		console.error("[posting-connections] failed:", e);
		return Response.json({ error: "Could not save that connection" }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "id is required" }, { status: 400 });
	try {
		const result = await removePublisherConnection(getServiceSupabase(), session.internalUserId, id);
		if (result.livePosts > 0) {
			return Response.json(
				{ error: "This connection still has scheduled posts. Cancel them first, then remove it.", code: "live_posts", livePosts: result.livePosts },
				{ status: 409 },
			);
		}
		if (!result.removed) return Response.json({ error: "Connection not found" }, { status: 404 });
		return Response.json({ ok: true });
	} catch (e) {
		console.error("[posting-connections] remove failed:", e);
		return Response.json({ error: "Could not remove that connection" }, { status: 500 });
	}
}
