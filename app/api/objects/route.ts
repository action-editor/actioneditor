import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { syncEntityVisionOnSave } from "@/lib/source/vision/enqueue";
import { parseMediaRefs, parseStringList } from "@/lib/avatar/types";
import {
	ObjectAccessError,
	listAccessibleObjects,
	mapObjectRow,
	priceOrNull,
	publicObject,
	textOrNull,
} from "@/lib/object/access";

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	try {
		const objects = await listAccessibleObjects(supabase, userId);
		return Response.json({ objects: objects.map(publicObject), count: objects.length });
	} catch (e) {
		const err = e instanceof ObjectAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed to list objects") },
			{ status: err?.status ?? 500 },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const name = typeof body.name === "string" ? body.name.trim() : "";
	if (!name) return Response.json({ error: "name is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("user_objects")
		.insert({
			user_id: userId,
			name,
			photos: parseMediaRefs(body.photos),
			videos: parseMediaRefs(body.videos),
			model_url: typeof body.modelUrl === "string" ? body.modelUrl.trim() : null,
			generation_prompts: parseStringList(body.generationPrompts ?? body.generation_prompts),
			platform_name: typeof body.platformName === "string" ? body.platformName.trim() : null,
			platform_url: typeof body.platformUrl === "string" ? body.platformUrl.trim() : null,
			price: priceOrNull(body.price),
			sales_description: textOrNull(body.salesDescription),
		})
		.select("*")
		.single();
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const mapped = mapObjectRow(data as Record<string, unknown>);
	if (mapped.photos.length || mapped.videos.length) {
		void syncEntityVisionOnSave({
			supabase,
			userId,
			objectIds: [mapped.id],
		});
	}

	return Response.json({
		ok: true,
		object: publicObject({
			...mapped,
			shared: false,
			role: "owner",
		}),
	});
}
