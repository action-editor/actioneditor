import type { SetRoom, Vec3 } from "./types";

export interface Aabb {
	min: Vec3;
	max: Vec3;
}

export function roomAabb(room: SetRoom): Aabb {
	const o = room.originMeters;
	const s = room.sizeMeters;
	return {
		min: { x: o.x, y: o.y, z: o.z },
		max: { x: o.x + s.x, y: o.y + s.y, z: o.z + s.z },
	};
}

export function pointInAabb(p: Vec3, box: Aabb, pad = 0): boolean {
	return (
		p.x >= box.min.x + pad &&
		p.x <= box.max.x - pad &&
		p.y >= box.min.y &&
		p.y <= box.max.y &&
		p.z >= box.min.z + pad &&
		p.z <= box.max.z - pad
	);
}

const PLAYER_RADIUS = 0.28;

/** Slide a proposed XZ move so it stays inside the room footprint. */
export function resolveMove(room: SetRoom, from: Vec3, to: Vec3): Vec3 {
	const box = roomAabb(room);
	const x = Math.min(box.max.x - PLAYER_RADIUS, Math.max(box.min.x + PLAYER_RADIUS, to.x));
	const z = Math.min(box.max.z - PLAYER_RADIUS, Math.max(box.min.z + PLAYER_RADIUS, to.z));
	const floorY = room.originMeters.y;
	let y = to.y;
	if (room.kind === "stairwell") {
		const span = Math.max(0.1, room.sizeMeters.z - PLAYER_RADIUS * 2);
		const t = (z - box.min.z - PLAYER_RADIUS) / span;
		const rise = Math.max(0, room.sizeMeters.y - 2.2);
		y = floorY + Math.min(rise, Math.max(0, t) * rise);
	} else {
		y = floorY;
	}
	return { x, y, z };
}

export function nearPortal(
	room: SetRoom,
	pos: Vec3,
	radius = 0.55,
): { portalId: string; toRoomId: string | null } | null {
	const box = roomAabb(room);
	for (const portal of room.portals) {
		if (!portal.toRoomId) continue;
		let x = (box.min.x + box.max.x) / 2;
		let z = (box.min.z + box.max.z) / 2;
		if (portal.wall === "PosZ") z = box.max.z;
		else if (portal.wall === "NegZ") z = box.min.z;
		else if (portal.wall === "PosX") x = box.max.x;
		else x = box.min.x;
		const along = portal.wall === "PosX" || portal.wall === "NegX" ? pos.z - z : pos.x - x;
		const dist =
			portal.wall === "PosX" || portal.wall === "NegX"
				? Math.abs(pos.x - x)
				: Math.abs(pos.z - z);
		if (dist < radius && Math.abs(along) < portal.width) {
			return { portalId: portal.id, toRoomId: portal.toRoomId };
		}
	}
	return null;
}
