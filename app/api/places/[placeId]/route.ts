import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { parseLinkedRooms, parseScenes, updatePlace } from "@/lib/places";

async function userId(): Promise<string | null> {
	const cookieStore = await cookies();
	return (await readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value)) ?? (await getCookieUserId());
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ placeId: string }> },
) {
	const id = await userId();
	if (!id) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { placeId } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	try {
		const place = await updatePlace(getServiceSupabase(), id, placeId, {
			name: typeof body.name === "string" ? body.name : undefined,
			description: body.description === null || typeof body.description === "string" ? body.description : undefined,
			address: body.address === null || typeof body.address === "string" ? body.address : undefined,
			city: body.city === null || typeof body.city === "string" ? body.city : undefined,
			scenes: body.scenes !== undefined ? parseScenes(body.scenes) : undefined,
			videos: body.videos !== undefined ? parseScenes(body.videos) : undefined,
			linkedRooms: body.linkedRooms !== undefined ? parseLinkedRooms(body.linkedRooms) : undefined,
			indoor: typeof body.indoor === "boolean" ? body.indoor : undefined,
		});
		return Response.json({ ok: true, place });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Could not update place" }, { status: 500 });
	}
}
