import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import {
	createStorageConnection,
	listStorageConnections,
	removeStorageConnection,
	storageConnectOptions,
} from "@/lib/storage/connections";
import { type ShareProvider, storageProviders } from "@/lib/storage/providers";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The signed-in person's storage connections (lib/storage/connections.ts):
 * their own Dropbox sign-in, or AWS keys or a role for S3 buckets that are not
 * public. Credentials go in and never come back out.
 *
 * GET — { connections, providers }: what is connected, and what this install
 *   lets them connect (each way marked available or not).
 * POST { provider, method, … } — connect by typing (S3: accessKeyId +
 *   secretAccessKey, or roleArn). Sign-in providers start at their own
 *   /api/<id>/auth/start instead.
 * DELETE ?id= — remove a connection. Links read with it stay and say what to reconnect.
 */
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	try {
		const [connections, providers] = await Promise.all([
			listStorageConnections(getServiceSupabase(), session.internalUserId),
			storageConnectOptions(session.internalUserId),
		]);
		return Response.json({ connections, providers });
	} catch (e) {
		console.error("[storage-connections] list failed:", e);
		return Response.json({ error: "Could not list your storage connections" }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const plugin = storageProviders().find((p) => p.provider === body?.provider || p.id === body?.provider);
	if (!body || !plugin) return Response.json({ error: "Unknown storage provider", code: "invalid" }, { status: 400 });
	try {
		const connection = await createStorageConnection(
			getServiceSupabase(),
			session.internalUserId,
			plugin.provider as ShareProvider,
			body,
		);
		return Response.json({ connection });
	} catch (e) {
		if (e instanceof StorageConnectError) return Response.json({ error: e.message, code: e.code }, { status: e.status });
		console.error("[storage-connections] connect failed:", e);
		return Response.json({ error: "Could not save that connection" }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const id = request.nextUrl.searchParams.get("id") ?? "";
	if (!/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "Missing connection id" }, { status: 400 });
	try {
		const removed = await removeStorageConnection(getServiceSupabase(), session.internalUserId, id);
		if (!removed) return Response.json({ error: "Connection not found" }, { status: 404 });
		return Response.json({ ok: true });
	} catch (e) {
		console.error("[storage-connections] remove failed:", e);
		return Response.json({ error: "Could not remove that connection" }, { status: 500 });
	}
}
