import { cookies } from "@/src/web/request";
import { readHfTokenAnswer } from "@/lib/compute/hf-oauth";
import { COMPUTE_PROVIDER_INFO, COMPUTE_PROVIDERS, isComputeProviderId } from "@/lib/compute/providers";
import {
	ComputeConnectionsUnavailable,
	computeConnectionsAvailable,
	deleteComputeConnection,
	listAllComputeConnections,
	listComputeConnections,
	saveComputeKey,
	saveHuggingFaceOAuth,
	setComputeCap,
	setHfKeepCopy,
	workingHuggingFace,
} from "@/lib/compute/store";
import { NamedKeyError, readSaveAs } from "@/lib/keys/named";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { huggingFaceClientId } from "@/lib/site/manifest";
import { refreshSiteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * A person's compute connections kept on their account:
 * Settings → Connections. lib/compute/store.ts.
 *
 * GET    → { providers: [{ id, label, methods, keyFields, keyPage, connection | null, shared? }], huggingFaceClientId, canKeep }
 *        (shared: { status } when Hugging Face jobs run on a sign-in shared with the account)
 * PUT    { provider, secrets: { <field>: "…" } }                     → { connection }  (a pasted key; asked of the provider first)
 * PUT    { provider: "huggingface", oauth: { access_token, … }, keepCopy? } → { connection }  (tokens from the tab's PKCE sign-in;
 *        keepCopy: true then turns on "Keep a copy in my bucket"; its failure comes back as
 *        keepCopyError, with the connection kept)
 *        Both take connection? | name?, use?: which key it is saved as (lib/keys/named.ts). A sign-in to a Hugging Face
 *        account that is kept already renews that one.
 * PATCH  { provider, monthlyCapUsd: number | null }                  → { ok: true }    (D6)
 * PATCH  { provider: "huggingface", keepCopy: boolean, connection? }              → { ok: true, bucket }  (makes the bucket first;
 *        409 needs_scope: sign in again with contribute-repos; 409 bucket: it could not be made)
 * DELETE ?provider=<id>&connection=<which>                                              → { ok: true }
 *
 * The first-party session cookie only. No answer carries a secret. A guest gets 401 and keeps
 * connections in the device vault instead (lib/compute/device.ts).
 */

const NO_STORE = { "Cache-Control": "no-store" };

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function refuse(status: number, error: string, code?: string) {
	return Response.json(code ? { error, code } : { error }, { status, headers: NO_STORE });
}

export async function GET() {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	try {
		await refreshSiteSettings();
		const supabase = getServiceSupabase();
		const connections = await listComputeConnections(supabase, userId);
		const hf = await workingHuggingFace(supabase, userId);
		const providers = COMPUTE_PROVIDERS.map((id) => {
			const info = COMPUTE_PROVIDER_INFO[id];
			return {
				id,
				label: info.label,
				methods: info.methods,
				keyFields: info.keyFields.map((f) => ({ name: f.name, label: f.label, secret: f.secret, optional: f.optional === true })),
				keyPage: info.keyPage,
				checkable: info.checkable,
				connection: connections.find((c) => c.provider === id) ?? null,
				...(id === "huggingface" && hf && hf.ownerId !== userId ? { shared: { status: hf.status } } : {}),
			};
		});
		return Response.json({ providers, huggingFaceClientId: huggingFaceClientId(), canKeep: computeConnectionsAvailable() }, { headers: NO_STORE });
	} catch (e) {
		console.error("[compute-connections] read failed:", e instanceof Error ? e.message : e);
		return refuse(500, "Could not read your connections");
	}
}

export async function PUT(request: Request) {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	const body = (await request.json().catch(() => null)) as { provider?: unknown; secrets?: unknown; oauth?: unknown; keepCopy?: unknown; connection?: unknown; name?: unknown; use?: unknown } | null;
	const provider = body?.provider;
	if (!isComputeProviderId(provider)) return refuse(404, "That cloud cannot be connected here", "unknown_provider");
	try {
		const supabase = getServiceSupabase();
		if (body?.oauth !== undefined) {
			if (provider !== "huggingface") return refuse(400, "Only Hugging Face signs in with OAuth here", "invalid_request");
			const tokens = readHfTokenAnswer(body.oauth);
			if (!tokens) return refuse(400, "The sign-in sent no token", "invalid_request");
			const result = await saveHuggingFaceOAuth(supabase, userId, tokens, fetch, readSaveAs(body));
			if (!("connection" in result.body) || body.keepCopy !== true) return Response.json(result.body, { status: result.status, headers: NO_STORE });
			const which = result.body.connection.connection;
			await refreshSiteSettings();
			const keep = await setHfKeepCopy(supabase, userId, true, { hfClientId: huggingFaceClientId(), connection: which });
			const connection = (await listAllComputeConnections(supabase, userId)).find((c) => c.provider === "huggingface" && c.connection === which) ?? null;
			return Response.json(keep.ok ? { connection } : { connection, keepCopyError: keep.message }, { headers: NO_STORE });
		}
		const result = await saveComputeKey(supabase, userId, provider, body?.secrets, fetch, readSaveAs(body));
		return Response.json(result.body, { status: result.status, headers: NO_STORE });
	} catch (e) {
		if (e instanceof NamedKeyError) return refuse(e.status, e.message, "invalid_request");
		if (e instanceof ComputeConnectionsUnavailable) return refuse(503, e.message, "unavailable");
		// The message only: the body holds the key and is never logged.
		console.error("[compute-connections] save failed:", e instanceof Error ? e.message : "error");
		return refuse(500, "Could not keep the connection on your account");
	}
}

export async function PATCH(request: Request) {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	const body = (await request.json().catch(() => null)) as { provider?: unknown; monthlyCapUsd?: unknown; keepCopy?: unknown; connection?: unknown } | null;
	if (!isComputeProviderId(body?.provider)) return refuse(404, "That cloud cannot be connected here", "unknown_provider");
	if (body.provider === "huggingface" && typeof body.keepCopy === "boolean") {
		try {
			await refreshSiteSettings();
			const done = await setHfKeepCopy(getServiceSupabase(), userId, body.keepCopy, { hfClientId: huggingFaceClientId(), connection: typeof body.connection === "string" ? body.connection : null });
			if (!done.ok) return refuse(409, done.message, done.code);
			return Response.json({ ok: true, bucket: done.bucket }, { headers: NO_STORE });
		} catch (e) {
			console.error("[compute-connections] keep copy failed:", e instanceof Error ? e.message : e);
			return refuse(500, "Could not save the choice");
		}
	}
	const cap = body?.monthlyCapUsd;
	if (cap !== null && !(typeof cap === "number" && Number.isFinite(cap) && cap > 0)) return refuse(400, "A monthly cap is a positive amount, or null for none", "invalid_request");
	try {
		await setComputeCap(getServiceSupabase(), userId, body.provider, cap);
		return Response.json({ ok: true }, { headers: NO_STORE });
	} catch (e) {
		console.error("[compute-connections] cap failed:", e instanceof Error ? e.message : e);
		return refuse(500, "Could not set the cap");
	}
}

export async function DELETE(request: Request) {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	const query = new URL(request.url).searchParams;
	const provider = query.get("provider");
	if (!isComputeProviderId(provider)) return refuse(400, "Say which cloud to disconnect", "invalid_request");
	try {
		await deleteComputeConnection(getServiceSupabase(), userId, provider, query.get("connection"));
		return Response.json({ ok: true }, { headers: NO_STORE });
	} catch (e) {
		console.error("[compute-connections] remove failed:", e instanceof Error ? e.message : e);
		return refuse(500, "Could not remove the connection");
	}
}
