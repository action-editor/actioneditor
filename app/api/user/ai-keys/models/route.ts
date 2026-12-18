import type { AppRequest } from "@/src/web/http";
import { listOwnKeyModels, ownKeyFailure } from "@/lib/llm/own-keys";
import { ownKeyRouteUser } from "@/lib/llm/own-keys/session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/user/ai-keys/models?provider=anthropic|openai|gemini → { models: [{ id, label }] }
 *
 * The models the account's stored key can use, asked of the provider now. Errors are
 * { error, code }. The session cookie only (lib/llm/own-keys/session.ts).
 */

export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	try {
		const provider = request.nextUrl.searchParams.get("provider");
		const models = await listOwnKeyModels(getServiceSupabase(), who.userId, provider, request.signal);
		return Response.json({ models }, { headers: NO_STORE });
	} catch (err) {
		if (request.signal.aborted) return new Response(null, { status: 499 });
		const failure = ownKeyFailure(err);
		if (failure.status === 500) console.error("[ai-keys] models failed:", err instanceof Error ? err.message : "unknown error");
		return Response.json({ error: failure.error, code: failure.code }, { status: failure.status, headers: NO_STORE });
	}
}
