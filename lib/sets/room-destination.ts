/**
 * Where a finished room GLB is filed. HighLevel rejects `.glb`, so the model is
 * kept in a folder of the person's own storage (lib/storage/models.ts, copied
 * there by lib/mcp/persist-generated.ts) and named on `user_sets.rooms[].glbUrl`. Destination ids
 * live on the job args so attach still runs if the dialog closed.
 */

import { persistSetGraph, SetAccessError, assertSetAccess } from "@/lib/sets/access";
import { markRoomGenerating, mergeFilledPhotos } from "@/lib/sets/graph";
import type { SetPhoto, SetPlacement, SetRoom } from "@/lib/sets/types";
import type { SupabaseClient } from "@supabase/supabase-js";

export { mergeFilledPhotos };

export function glbUrlFromResult(result: unknown): string | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (typeof row.glbUrl === "string" && row.glbUrl) return row.glbUrl;
	if (typeof row.url === "string" && row.url) return row.url;
	return null;
}

export function usedBlenderFromResult(result: unknown): boolean {
	if (!result || typeof result !== "object") return false;
	return (result as { usedBlender?: unknown }).usedBlender === true;
}

export async function persistRoomGlb(opts: {
	supabase: SupabaseClient;
	set: {
		id: string;
		rooms: SetRoom[];
		placements: SetPlacement[];
		generating_room_ids: string[];
	};
	roomId: string;
	glbUrl: string;
	photos?: SetPhoto[];
	generating: string[];
}): Promise<void> {
	const rooms = opts.set.rooms.map((r) =>
		r.id === opts.roomId
			? { ...r, glbUrl: opts.glbUrl, ...(opts.photos ? { photos: opts.photos } : {}) }
			: r,
	);
	await persistSetGraph(
		opts.supabase,
		opts.set.id,
		{ rooms, placements: opts.set.placements },
		{ generating_room_ids: markRoomGenerating(opts.generating, opts.roomId, false) },
	);
}

export async function releaseGeneratingRoom(opts: {
	supabase: SupabaseClient;
	userId: string;
	setId: string;
	roomId: string;
}): Promise<void> {
	try {
		const m = await assertSetAccess(opts.supabase, opts.setId, opts.userId, "owner");
		const next = markRoomGenerating(m.set.generating_room_ids, opts.roomId, false);
		await opts.supabase
			.from("user_sets")
			.update({ generating_room_ids: next, updated_at: new Date().toISOString() })
			.eq("id", opts.setId);
	} catch (e) {
		console.warn(
			"[sets] release generating lock failed",
			e instanceof Error ? e.message : e,
		);
	}
}

/** File the finished GLB onto `user_sets.rooms[]`. Idempotent. Unlocks the room. */
export async function attachGeneratedRoomFromJob(opts: {
	supabase: SupabaseClient;
	userId: string;
	args: Record<string, unknown>;
	result: unknown;
}): Promise<Record<string, unknown>> {
	const raw: Record<string, unknown> =
		opts.result && typeof opts.result === "object" && !Array.isArray(opts.result)
			? { ...(opts.result as Record<string, unknown>) }
			: { ok: true };
	const setId =
		typeof opts.args.setId === "string" && opts.args.setId.trim()
			? opts.args.setId.trim()
			: null;
	const roomId =
		typeof opts.args.roomId === "string" && opts.args.roomId.trim()
			? opts.args.roomId.trim()
			: null;
	if (!setId || !roomId) return raw;

	const glb = glbUrlFromResult(raw);
	try {
		if (glb) {
			const m = await assertSetAccess(opts.supabase, setId, opts.userId, "owner");
			const room = m.set.rooms.find((r) => r.id === roomId);
			if (room) {
				await persistRoomGlb({
					supabase: opts.supabase,
					set: m.set,
					roomId,
					glbUrl: glb,
					photos: mergeFilledPhotos(room.photos, raw.photos, (opts.args.room as { photos?: unknown } | undefined)?.photos),
					generating: m.set.generating_room_ids,
				});
			} else {
				await releaseGeneratingRoom({
					supabase: opts.supabase,
					userId: opts.userId,
					setId,
					roomId,
				});
			}
		} else {
			await releaseGeneratingRoom({
				supabase: opts.supabase,
				userId: opts.userId,
				setId,
				roomId,
			});
		}
	} catch (e) {
		await releaseGeneratingRoom({
			supabase: opts.supabase,
			userId: opts.userId,
			setId,
			roomId,
		});
		if (e instanceof SetAccessError) throw e;
		throw e;
	}
	if (glb) raw.glbUrl = glb;
	raw.usedBlender = usedBlenderFromResult(raw);
	return raw;
}

export async function releaseGeneratingRoomFromJob(opts: {
	supabase: SupabaseClient;
	userId: string;
	args: Record<string, unknown>;
}): Promise<void> {
	const setId =
		typeof opts.args.setId === "string" && opts.args.setId.trim()
			? opts.args.setId.trim()
			: null;
	const roomId =
		typeof opts.args.roomId === "string" && opts.args.roomId.trim()
			? opts.args.roomId.trim()
			: null;
	if (!setId || !roomId) return;
	await releaseGeneratingRoom({
		supabase: opts.supabase,
		userId: opts.userId,
		setId,
		roomId,
	});
}
