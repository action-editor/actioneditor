import type { AppRequest } from "@/src/web/http";
import { personAliases } from "@/lib/cards/people";
import { ensureFileCards, loadCardLinks } from "@/lib/cards/store";
import { aliasSignpost, type Signpost } from "@/lib/cards/types";
import { linkRequestUser } from "@/lib/clip/links/request";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

/**
 * GET /api/cards?provider=&fileId=&sourceId=
 * A file's cards: what each person says, each scene, each on-screen
 * appearance, with the signposts they are filed under. Cut now when the file
 * has none or its transcript or vision index changed.
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const provider = (q.get("provider") ?? "").trim();
	const fileId = (q.get("fileId") ?? "").trim();
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		const key = await assertFileReachable(supabase, userId, { provider, fileId, sourceId: q.get("sourceId") ?? undefined });
		// The cards are shown without their ids: they may come from the source store (lib/source/store/read.ts).
		const out = await ensureFileCards(supabase, userId, { provider, fileId, name: key.name }, { fromStore: true });
		// The list and the graph want the links too, and people as the asker has named them.
		const wantLinks = q.get("links") === "1";
		const [links, aliases] = wantLinks ? await Promise.all([loadCardLinks(supabase, { provider, fileId }, { userId }), personAliases(supabase, userId)]) : [[], null];
		const posts = (list: Signpost[]) => {
			if (!aliases?.size) return list;
			const seen = new Set<string>();
			return list.map((s) => aliasSignpost(s, aliases)).filter((s) => !seen.has(`${s.kind}:${s.key}`) && !!seen.add(`${s.kind}:${s.key}`));
		};
		return Response.json({
			built: out.built,
			labelled: out.labelled,
			refined: out.refined,
			...(wantLinks ? { links: links.map((l) => ({ a: { t0: l.a.t0, t1: l.a.t1 }, b: { t0: l.b.t0, t1: l.b.t1 }, kind: l.kind, why: l.why })) } : {}),
			cards: out.cards.map((c) => ({
				kind: c.kind,
				t0: c.t0,
				t1: c.t1,
				speaker: c.speaker ?? null,
				label: c.label ?? "",
				text: wantLinks ? c.text?.slice(0, 700) : c.text,
				summary: c.summary,
				role: c.role,
				labelled: c.labelled === true,
				signposts: posts(c.signposts),
			})),
		});
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't read the cards" }, { status: 500 });
	}
}
