import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { AvatarAccessError, assertAvatarAccess } from "@/lib/avatar/access";
import { enqueueAvatarLooksInspect } from "@/lib/avatar/looks";

/** Owner-only batch tag. limit is 50 or 100. Skips in-flight and duplicate stills. */
export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	if (!avatarId) return Response.json({ error: "Invalid avatar id" }, { status: 400 });

	let body: Record<string, unknown> = {};
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		body = {};
	}
	const limit = body.limit === 100 ? 100 : 50;

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	try {
		const queued = await enqueueAvatarLooksInspect({
			supabase,
			userId,
			avatarId,
			limit,
		});
		return Response.json({ ok: true, ...queued });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Failed to queue inspect" },
			{ status: 500 },
		);
	}
}
