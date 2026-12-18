import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { accountStoreFor, accountStores, myFilesStore } from "@/lib/storage/account";
import { destinationConnections } from "@/lib/storage/connections";
import {
	type DestinationRole,
	clearOutputDestination,
	loadOutputDestination,
	saveOutputDestination,
	storageWriter,
	writableProviders,
} from "@/lib/storage/output-destination";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Where the signed-in person's files are written when it is their own
 * storage (lib/storage/output-destination.ts): `output` (renders, exports,
 * generated files) and `input` (uploads; My Files then browses it).
 *
 * GET — { destination, input, writable, choices, account }: the output and
 *   input destinations (null: account storage), the providers a destination
 *   can be on here, the person's connections that can be chosen (with the
 *   fields each provider asks for: `bucket`, `folder`), and the name of the account storage each role uses now
 *   (`account.input`, `account.output`: "HighLevel" on the hosted site; null
 *   where this install keeps no files of its own, so a folder of the person's
 *   own is the only place they are saved).
 * PUT { role?, connectionId, bucket, prefix?, keepCopy? } — set one (role
 *   "output" by default; keepCopy: account storage keeps the file and this
 *   folder gets a copy, for either role). The connection is proved
 *   able to write there first (a small marker file is written and removed).
 * DELETE ?role= — back to account storage. Files already written stay where they are.
 */

function roleOf(value: unknown): DestinationRole {
	return value === "input" ? "input" : "output";
}
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	try {
		const supabase = getServiceSupabase();
		const [destination, input, connections, prefs] = await Promise.all([
			loadOutputDestination(supabase, session.internalUserId, "output"),
			loadOutputDestination(supabase, session.internalUserId, "input"),
			destinationConnections(supabase, session.internalUserId),
			supabase.from("users").select("preferred_storage").eq("id", session.internalUserId).maybeSingle(),
		]);
		const writable = writableProviders();
		const choices = connections
			.filter((c) => writable.includes(c.provider) && c.status === "ok")
			.map((c) => ({
				id: c.id,
				provider: c.provider,
				label: c.label,
				displayName: c.displayName,
				fields: storageWriter(c.provider)?.locationFields ?? ["bucket", "folder"],
			}));
		const stores = accountStores();
		// My Files uploads start at the install's My Files store; what is made follows preferred_storage.
		// null: this install keeps no files of its own for that role (no HighLevel),
		// so only a folder of the person's own keeps them.
		const account: { input: string | null; output: string | null } = {
			input: (() => {
				try {
					return myFilesStore(stores).label;
				} catch {
					return null;
				}
			})(),
			output: (accountStoreFor((prefs.data?.preferred_storage as string | null) ?? null, stores) ?? stores[0])?.label ?? null,
		};
		return Response.json({ destination, input, writable, choices, account });
	} catch (e) {
		console.error("[output-destination] load failed:", e);
		return Response.json({ error: "Could not load your storage destination" }, { status: 500 });
	}
}

export async function PUT(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) return Response.json({ error: "Invalid JSON", code: "invalid" }, { status: 400 });
	// "Keep a copy" means account storage keeps the file: with none on this install, the folder is the file's only home.
	if (accountStores().length === 0) body.keepCopy = false;
	try {
		const destination = await saveOutputDestination(getServiceSupabase(), session.internalUserId, body, roleOf(body.role));
		return Response.json({ destination });
	} catch (e) {
		if (e instanceof StorageConnectError) return Response.json({ error: e.message, code: e.code }, { status: e.status });
		console.error("[output-destination] save failed:", e);
		return Response.json({ error: "Could not save that destination" }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	try {
		await clearOutputDestination(getServiceSupabase(), session.internalUserId, roleOf(request.nextUrl.searchParams.get("role")));
		return Response.json({ ok: true });
	} catch (e) {
		console.error("[output-destination] clear failed:", e);
		return Response.json({ error: "Could not clear the destination" }, { status: 500 });
	}
}
