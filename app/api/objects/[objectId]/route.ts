import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { syncEntityVisionOnSave } from "@/lib/source/vision/enqueue";
import { parseMediaRefs, parseStringList } from "@/lib/avatar/types";
import {
	ObjectAccessError,
	assertObjectAccess,
	mapObjectRow,
	priceOrNull,
	publicObject,
	textOrNull,
} from "@/lib/object/access";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ objectId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { objectId } = await params;
	const supabase = getServiceSupabase();
	try {
		const m = await assertObjectAccess(supabase, objectId, userId, "user");
		return Response.json({
			object: publicObject({
				...m.object,
				shared: m.role !== "owner",
				role: m.role,
			}),
		});
	} catch (e) {
		const err = e instanceof ObjectAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Not found" }, { status: err?.status ?? 500 });
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ objectId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { objectId } = await params;

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertObjectAccess(supabase, objectId, userId, "owner");
	} catch (e) {
		const err = e instanceof ObjectAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
	if (body.photos !== undefined) patch.photos = parseMediaRefs(body.photos);
	if (body.videos !== undefined) patch.videos = parseMediaRefs(body.videos);
	if (typeof body.modelUrl === "string" || body.modelUrl === null) {
		patch.model_url = typeof body.modelUrl === "string" ? body.modelUrl.trim() : null;
	}
	if (body.generationPrompts !== undefined || body.generation_prompts !== undefined) {
		patch.generation_prompts = parseStringList(body.generationPrompts ?? body.generation_prompts);
	}
	if (typeof body.platformName === "string" || body.platformName === null) {
		patch.platform_name = typeof body.platformName === "string" ? body.platformName.trim() : null;
	}
	if (typeof body.platformUrl === "string" || body.platformUrl === null) {
		patch.platform_url = typeof body.platformUrl === "string" ? body.platformUrl.trim() : null;
	}
	if (body.price !== undefined) patch.price = priceOrNull(body.price);
	if (body.salesDescription !== undefined) patch.sales_description = textOrNull(body.salesDescription);

	const { data, error } = await supabase
		.from("user_objects")
		.update(patch)
		.eq("id", objectId)
		.select("*")
		.single();
	if (error) return Response.json({ error: error.message }, { status: 500 });

	if (patch.photos !== undefined || patch.videos !== undefined) {
		void syncEntityVisionOnSave({
			supabase,
			userId,
			objectIds: [objectId],
		});
	}

	return Response.json({
		ok: true,
		object: publicObject({
			...mapObjectRow(data as Record<string, unknown>),
			shared: false,
			role: "owner",
		}),
	});
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ objectId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { objectId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertObjectAccess(supabase, objectId, userId, "owner");
	} catch (e) {
		const err = e instanceof ObjectAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const { error } = await supabase.from("user_objects").delete().eq("id", objectId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
