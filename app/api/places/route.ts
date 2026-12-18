import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { createPlace, listPlaces, parseLinkedRooms, parseScenes } from "@/lib/places";

async function userId(): Promise<string | null> {
	const cookieStore = await cookies();
	return (await readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value)) ?? (await getCookieUserId());
}

export async function GET() {
	const id = await userId();
	if (!id) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const places = await listPlaces(getServiceSupabase(), id);
		return Response.json({ places });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Failed to list places" }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const id = await userId();
	if (!id) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { name?: string; description?: string; address?: string; city?: string; indoor?: boolean; scenes?: unknown; videos?: unknown; linkedRooms?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const name = body.name?.trim() ?? "";
	if (!name) return Response.json({ error: "Name is required" }, { status: 400 });
	try {
		const place = await createPlace(getServiceSupabase(), id, {
			name,
			description: body.description,
			address: body.address,
			city: body.city,
			indoor: body.indoor === true,
			scenes: parseScenes(body.scenes),
			videos: parseScenes(body.videos),
			linkedRooms: parseLinkedRooms(body.linkedRooms),
		});
		return Response.json({ ok: true, place });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Could not create place" }, { status: 500 });
	}
}
