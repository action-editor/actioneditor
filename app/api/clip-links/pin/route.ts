import type { AppRequest } from "@/src/web/http";
import { linkRequestUser } from "@/lib/clip/links/request";
import { removeManualLink, saveManualLink } from "@/lib/clip/links/store";
import { isLinkKind, type LinkNoteInfo } from "@/lib/clip/links/types";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

function noteOf(raw: unknown): LinkNoteInfo | null {
	const r = (raw ?? {}) as Record<string, unknown>;
	const t0 = Number(r.t0);
	const t1 = Number(r.t1);
	if (typeof r.provider !== "string" || typeof r.fileId !== "string" || !r.provider || !r.fileId) return null;
	if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return null;
	return {
		provider: r.provider,
		fileId: r.fileId,
		t0,
		t1,
		...(typeof r.title === "string" ? { title: r.title.slice(0, 160) } : {}),
		...(typeof r.text === "string" ? { text: r.text.slice(0, 400) } : {}),
	};
}

/**
 * POST /api/clip-links/pin { a, b, kind?, why?, hidden?, remove? }
 * Link two moments on purpose, or say they are not related (`hidden`). The
 * signed-in user must be able to reach both files; the pin is theirs alone
 * and survives every rebuild. `remove` takes their pin or "not related" off.
 */
export async function POST(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const a = noteOf(body.a);
	const b = noteOf(body.b);
	if (!a || !b) return Response.json({ error: "a and b each need provider, fileId, t0 and t1" }, { status: 400 });
	if (a.provider === b.provider && a.fileId === b.fileId && a.t0 < b.t1 && b.t0 < a.t1) {
		return Response.json({ error: "The two moments overlap; a link joins two different moments." }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await Promise.all([
			assertFileReachable(supabase, userId, { provider: a.provider, fileId: a.fileId }),
			assertFileReachable(supabase, userId, { provider: b.provider, fileId: b.fileId }),
		]);
		if (body.remove === true) {
			await removeManualLink(supabase, userId, a, b);
			return Response.json({ ok: true, removed: true });
		}
		const kind = isLinkKind(body.kind) ? body.kind : undefined;
		await saveManualLink(supabase, userId, a, b, {
			kind,
			why: typeof body.why === "string" ? body.why.slice(0, 240) : undefined,
			hidden: body.hidden === true,
		});
		return Response.json({ ok: true, pinned: body.hidden !== true, hidden: body.hidden === true });
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't save the link" }, { status: 500 });
	}
}
