import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { handleProviderGenerate } from "@/lib/generators/provider-http";

/**
 * Start a generation on the signed-in person's own AI account, with their key.
 *
 * POST { model, input, idempotencyKey? } → { ok: true, jobId, requestId, status: "running" }
 *                                          or { ok: false, code, message, error }
 * POST ?estimate=1 (same body) → { ok: true, estimate: { amount, unit } | null }; nothing is submitted.
 *
 * The first-party session cookie only. The account is the session's, never the body's.
 * The work is in lib/generators/provider-http.ts and lib/generators/external-job.ts.
 */

export const maxDuration = 60;

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: Request, { params }: { params: Promise<{ provider: string }> }) {
	const { provider } = await params;
	return handleProviderGenerate(request, provider, await sessionUser());
}
