import {
	EYE_HEIGHT,
	TOUR_ELEVATOR_STOREY_SEC,
	TOUR_PORTAL_CUT_SEC,
	TOUR_ROOM_SEC,
	TOUR_STAIR_STOREY_SEC,
	type SetGraph,
	type SetRoom,
	type Vec3,
} from "./types";

export interface TourWaypoint {
	roomId: string;
	position: Vec3;
	lookAt: Vec3;
	durationSec: number;
	kind: "room" | "door" | "stairs" | "elevator";
}

function roomCenter(room: SetRoom): Vec3 {
	return {
		x: room.originMeters.x + room.sizeMeters.x / 2,
		y: room.originMeters.y + EYE_HEIGHT,
		z: room.originMeters.z + room.sizeMeters.z / 2,
	};
}

/** BFS through portals; returns an eye-height path for set_build_tour. */
export function buildTourPath(graph: SetGraph, startRoomId?: string | null): TourWaypoint[] {
	if (graph.rooms.length === 0) return [];
	const start =
		graph.rooms.find((r) => r.id === startRoomId) ??
		graph.rooms.find((r) => r.glbUrl) ??
		graph.rooms[0];
	if (!start) return [];
	const seen = new Set<string>();
	const queue: string[] = [start.id];
	const out: TourWaypoint[] = [];

	while (queue.length) {
		const id = queue.shift();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const room = graph.rooms.find((r) => r.id === id);
		if (!room) continue;
		const here = roomCenter(room);
		out.push({
			roomId: room.id,
			position: here,
			lookAt: { x: here.x, y: here.y, z: here.z - 1 },
			durationSec: TOUR_ROOM_SEC,
			kind: "room",
		});
		for (const portal of room.portals) {
			if (!portal.toRoomId || seen.has(portal.toRoomId)) continue;
			const dest = graph.rooms.find((r) => r.id === portal.toRoomId);
			if (!dest) continue;
			const there = roomCenter(dest);
			const kind = portal.kind;
			const duration =
				kind === "stairs"
					? TOUR_STAIR_STOREY_SEC * Math.max(1, Math.abs(dest.storey - room.storey))
					: kind === "elevator"
						? TOUR_ELEVATOR_STOREY_SEC * Math.max(1, Math.abs(dest.storey - room.storey)) +
							TOUR_PORTAL_CUT_SEC * 2
						: TOUR_PORTAL_CUT_SEC;
			out.push({
				roomId: dest.id,
				position: there,
				lookAt: { x: there.x, y: there.y, z: there.z - 1 },
				durationSec: duration,
				kind,
			});
			queue.push(dest.id);
		}
	}
	return out;
}

export function tourDurationSec(path: TourWaypoint[]): number {
	return path.reduce((sum, w) => sum + w.durationSec, 0);
}
