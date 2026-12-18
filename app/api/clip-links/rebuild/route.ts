import type { AppRequest } from "@/src/web/http";
import { linkRequestUser } from "@/lib/clip/links/request";
import { acceptTypedLinks, rebuildFileLinks, type TypedPair } from "@/lib/clip/links/store";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 120;

/**
 * POST /api/clip-links/rebuild { provider, fileId, typed? }
 * Rebuild one file's links from its saved clip ideas. A browser tab calls it
 * after it saves ideas of its own, so they are linked like the ones a box
 * makes. Without `typed` the reply lists the pairs worth a typed look; the
 * tab asks its model about them and posts again with the answers, which are
 * kept only for pairs this build proposed.
 */
export async function POST(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const provider = typeof body.provider === "string" ? body.provider.trim() : "";
	const fileId = typeof body.fileId === "string" ? body.fileId.trim() : "";
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		const key = await assertFileReachable(supabase, userId, {
			provider,
			fileId,
			sourceId: typeof body.sourceId === "string" ? body.sourceId : undefined,
		});
		const typed = Array.isArray(body.typed) ? body.typed : null;
		let proposed: TypedPair[] = [];
		const built = await rebuildFileLinks(
			supabase,
			userId,
			{ provider, fileId, name: key.name },
			{
				onPairs: (pairs) => {
					proposed = pairs;
				},
				...(typed ? { typePairs: async (pairs: TypedPair[]) => acceptTypedLinks(pairs, typed) } : {}),
			},
		);
		const end = (n: TypedPair["a"]) => ({ provider: n.provider, fileId: n.fileId, t0: n.t0, t1: n.t1, title: n.title, text: n.text });
		return Response.json({
			...built,
			...(typed ? {} : { pairs: proposed.map((p) => ({ a: end(p.a), b: end(p.b) })) }),
		});
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't rebuild the links" }, { status: 500 });
	}
}
