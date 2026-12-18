import type { AppRequest } from "@/src/web/http";
import { AvatarAccessError, assertAvatarAccess } from "@/lib/avatar/access";
import { featureAllowed, featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";
import { userTabCanRun } from "@/lib/mcp/relay";
import { assertObjectAccess, ObjectAccessError } from "@/lib/object/access";
import { enqueueEntityVisionLink } from "@/lib/source/vision/enqueue";
import { resolveEntityIndexFiles } from "@/lib/source/vision/entity-refs";
import { entityPhotoCounts } from "@/lib/source/vision/entity-status";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * The Vision Index button on an avatar or an object: its photos (not its clips
 * or videos) are indexed so the faces and looks in them can be matched to the
 * people in indexed videos. Nothing else indexes them: saving an avatar or
 * object starts no vision work (lib/media/auto-analysis.ts).
 *
 *   GET  ?avatarId= | ?objectId=   how many photos, and how many are indexed
 *   POST { avatarId | objectId }   index the ones that are not
 *
 * Owner only: the index rows belong to the owner.
 */

export const maxDuration = 60;

type Target = { avatarIds: string[] } | { objectIds: string[] };

async function ownedTarget(
	userId: string,
	ids: { avatarId?: unknown; objectId?: unknown },
): Promise<Target | Response> {
	const avatarId = typeof ids.avatarId === "string" ? ids.avatarId.trim() : "";
	const objectId = typeof ids.objectId === "string" ? ids.objectId.trim() : "";
	if (!avatarId === !objectId) {
		return Response.json({ error: "avatarId or objectId required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		if (avatarId) {
			await assertAvatarAccess(supabase, avatarId, userId, "owner");
			return { avatarIds: [avatarId] };
		}
		await assertObjectAccess(supabase, objectId, userId, "owner");
		return { objectIds: [objectId] };
	} catch (e) {
		const err = e instanceof AvatarAccessError || e instanceof ObjectAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Not found" }, { status: err?.status ?? 404 });
	}
}

async function counts(userId: string, target: Target) {
	const supabase = getServiceSupabase();
	const files = await resolveEntityIndexFiles({ supabase, ...target, photosOnly: true });
	if (!files.length) return entityPhotoCounts([], []);
	const { data: rows } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id, status")
		.eq("user_id", userId)
		.in(
			"provider_file_id",
			files.map((f) => f.fileId),
		);
	return entityPhotoCounts(files, rows ?? []);
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const params = request.nextUrl.searchParams;
	const target = await ownedTarget(userId, {
		avatarId: params.get("avatarId") ?? undefined,
		objectId: params.get("objectId") ?? undefined,
	});
	if (target instanceof Response) return target;
	return Response.json(await counts(userId, target));
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { avatarId?: unknown; objectId?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const target = await ownedTarget(userId, body);
	if (target instanceof Response) return target;

	// The same rule as the Index button on a file (source-vision/index): a plan
	// without cloud processing indexes in its own tab when it can, otherwise a
	// trial credit, and when those are gone the upgrade prompt.
	let browserOnly = false;
	if (!(await featureAllowed(userId, "cloud_compute", "source-vision/entity"))) {
		if (await userTabCanRun(userId, "source_index_vision")) {
			browserOnly = true;
		} else {
			const upgrade = await featureGateForRequest(request, userId, "cloud_compute", "source-vision/entity", {
				trial: "vision_index",
			});
			if (upgrade) return upgrade;
		}
	}
	const out = await enqueueEntityVisionLink({
		supabase: getServiceSupabase(),
		userId,
		...target,
		trial: true,
		browserOnly,
	});
	return withTrialNote(request, Response.json({ ...out, ...(await counts(userId, target)) }));
}
