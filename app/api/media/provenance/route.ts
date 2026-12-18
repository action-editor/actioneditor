import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { provenanceFor, provenanceLabel, providerLabel } from "@/lib/media-provenance";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Which of a set of stored files a third-party AI account made, for the label a media row and
 * the source previewer show (lib/media-provenance.ts).
 *
 * GET  /api/media/provenance?refs=<address>&refs=<address>
 * POST /api/media/provenance   { refs: string[] }   (the same answer, for a long list)
 *   → { files: { [address]: { provider, providerLabel, trainingExcluded, reason, label } } }
 *
 * Only files with something to say are in the answer: a person's own upload and a file our own
 * engines made from their inputs are absent. `label` is the sentence to show
 * ("Made with HeyGen: cannot be used to train models"), null when the file may be trained on.
 * Read only: nothing here can change whether a file is excluded.
 */

const NO_STORE = { "Cache-Control": "no-store" };
/** Addresses per request. */
const MAX_REFS = 200;

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function refsOf(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out = new Set<string>();
	for (const v of raw) {
		if (typeof v === "string" && v.trim()) out.add(v.trim());
		if (out.size >= MAX_REFS) break;
	}
	return [...out];
}

async function answer(userId: string, refs: string[]): Promise<Response> {
	const found = refs.length ? await provenanceFor(getServiceSupabase(), userId, refs) : {};
	const files: Record<string, { provider: string; providerLabel: string; trainingExcluded: boolean; reason: string; label: string | null }> = {};
	for (const [ref, row] of Object.entries(found)) {
		files[ref] = {
			provider: row.provider,
			providerLabel: providerLabel(row.provider),
			trainingExcluded: row.trainingExcluded,
			reason: row.reason,
			label: row.trainingExcluded ? provenanceLabel(row.provider) : null,
		};
	}
	return Response.json({ files }, { headers: NO_STORE });
}

export async function GET(request: AppRequest) {
	const userId = await sessionUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
	return answer(userId, refsOf(request.nextUrl.searchParams.getAll("refs")));
}

export async function POST(request: AppRequest) {
	const userId = await sessionUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
	const body = (await request.json().catch(() => null)) as { refs?: unknown } | null;
	return answer(userId, refsOf(body?.refs));
}
