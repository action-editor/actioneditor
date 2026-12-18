/**
 * Owner place library. Coordinates are filled once from the address and then reused.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export type PlaceScene = { url: string; name?: string };
export type LinkedRoom = { setId: string; roomId: string };

export type PlaceRow = {
	id: string;
	userId: string;
	name: string;
	description: string | null;
	address: string | null;
	city: string | null;
	latitude: number | null;
	longitude: number | null;
	scenes: PlaceScene[];
	videos: PlaceScene[];
	linkedRooms: LinkedRoom[];
	indoor: boolean;
};

const USER_AGENT = "ExtensibleContent/1.0 (look-calendar)";

export function parseScenes(raw: unknown): PlaceScene[] {
	if (!Array.isArray(raw)) return [];
	const out: PlaceScene[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const url = (item as { url?: unknown }).url;
		if (typeof url !== "string" || !url.startsWith("http")) continue;
		const name = (item as { name?: unknown }).name;
		out.push({ url, name: typeof name === "string" ? name : undefined });
	}
	return out;
}

export function parseLinkedRooms(raw: unknown): LinkedRoom[] {
	if (!Array.isArray(raw)) return [];
	const out: LinkedRoom[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const setId = (item as { setId?: unknown }).setId;
		const roomId = (item as { roomId?: unknown }).roomId;
		if (typeof setId !== "string" || typeof roomId !== "string" || !setId || !roomId) continue;
		out.push({ setId, roomId });
	}
	return out;
}

export function mapPlace(row: Record<string, unknown>): PlaceRow {
	return {
		id: String(row.id),
		userId: String(row.user_id),
		name: String(row.name ?? ""),
		description: typeof row.description === "string" ? row.description : null,
		address: typeof row.address === "string" ? row.address : null,
		city: typeof row.city === "string" ? row.city : null,
		latitude: typeof row.latitude === "number" ? row.latitude : null,
		longitude: typeof row.longitude === "number" ? row.longitude : null,
		scenes: parseScenes(row.scenes),
		videos: parseScenes(row.videos),
		linkedRooms: parseLinkedRooms(row.linked_rooms),
		indoor: row.indoor === true,
	};
}

export async function geocodePlace(query: string): Promise<{ latitude: number; longitude: number } | null> {
	const q = query.trim();
	if (!q) return null;
	try {
		const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`;
		const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
		if (!res.ok) return null;
		const body = (await res.json()) as Array<{ lat?: string; lon?: string }>;
		const hit = body[0];
		const latitude = Number(hit?.lat);
		const longitude = Number(hit?.lon);
		if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
		return { latitude, longitude };
	} catch {
		return null;
	}
}

export async function listPlaces(supabase: SupabaseClient, userId: string): Promise<PlaceRow[]> {
	const { data, error } = await supabase
		.from("user_places")
		.select("*")
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (error) throw new Error(error.message);
	return (data ?? []).map((row) => mapPlace(row as Record<string, unknown>));
}

export async function createPlace(
	supabase: SupabaseClient,
	userId: string,
	input: {
		name: string;
		description?: string;
		address?: string;
		city?: string;
		scenes?: PlaceScene[];
		videos?: PlaceScene[];
		linkedRooms?: LinkedRoom[];
		indoor?: boolean;
	},
): Promise<PlaceRow> {
	const query = [input.address, input.city].filter(Boolean).join(", ");
	const coords = await geocodePlace(query);
	const { data, error } = await supabase
		.from("user_places")
		.insert({
			user_id: userId,
			name: input.name,
			description: input.description ?? null,
			address: input.address ?? null,
			city: input.city ?? null,
			latitude: coords?.latitude ?? null,
			longitude: coords?.longitude ?? null,
		scenes: input.scenes ?? [],
		videos: input.videos ?? [],
		linked_rooms: input.linkedRooms ?? [],
		indoor: input.indoor === true,
		})
		.select("*")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Could not create place");
	return mapPlace(data as Record<string, unknown>);
}

export async function updatePlace(
	supabase: SupabaseClient,
	userId: string,
	placeId: string,
	input: {
		name?: string;
		description?: string | null;
		address?: string | null;
		city?: string | null;
		scenes?: PlaceScene[];
		videos?: PlaceScene[];
		linkedRooms?: LinkedRoom[];
		indoor?: boolean;
	},
): Promise<PlaceRow> {
	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (typeof input.name === "string") patch.name = input.name;
	if (input.description !== undefined) patch.description = input.description;
	if (input.address !== undefined) patch.address = input.address;
	if (input.city !== undefined) patch.city = input.city;
	if (input.scenes) patch.scenes = input.scenes;
	if (input.videos) patch.videos = input.videos;
	if (input.linkedRooms) patch.linked_rooms = input.linkedRooms;
	if (typeof input.indoor === "boolean") patch.indoor = input.indoor;
	if (input.address !== undefined || input.city !== undefined) {
		const query = [input.address, input.city].filter((part) => typeof part === "string" && part.trim()).join(", ");
		const coords = await geocodePlace(query);
		patch.latitude = coords?.latitude ?? null;
		patch.longitude = coords?.longitude ?? null;
	}
	const { data, error } = await supabase
		.from("user_places")
		.update(patch)
		.eq("id", placeId)
		.eq("user_id", userId)
		.select("*")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Could not update place");
	return mapPlace(data as Record<string, unknown>);
}
