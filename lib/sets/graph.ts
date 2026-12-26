import { parsePlacement, parseRoom, parseSetGraph, setMediaUrl } from "./parse";
import {
	DEFAULT_CAB,
	DEFAULT_DOOR,
	DEFAULT_ROOM_SIZE,
	DEFAULT_STAIRWELL,
	DEFAULT_STOREY_HEIGHT,
	SET_FACES,
	type PortalKind,
	type SetFace,
	type SetGraph,
	type SetPhoto,
	type SetPlacement,
	type SetPortal,
	type SetRoom,
	type SetWall,
	type Vec3,
	clamp01,
	isPortalKind,
	isSetFace,
	isSetWall,
	newId,
	oppositeWall,
	wallNeighbors,
} from "./types";

export class SetGraphError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "SetGraphError";
		this.status = status;
	}
}

function cloneGraph(graph: SetGraph): SetGraph {
	return structuredClone(graph);
}

function requireRoom(graph: SetGraph, roomId: string): SetRoom {
	const room = graph.rooms.find((r) => r.id === roomId);
	if (!room) throw new SetGraphError(`Room not found: ${roomId}`, 404);
	return room;
}

function pushRoom(
	graph: SetGraph,
	input: {
		name?: string;
		kind?: SetRoom["kind"];
		storey?: number;
		originMeters?: Partial<Vec3>;
		sizeMeters?: Partial<Vec3>;
		photos?: SetPhoto[];
	} = {},
): SetRoom {
	const storey = Number.isFinite(input.storey) ? Math.round(input.storey as number) : 0;
	const kind = input.kind ?? "room";
	const size =
		kind === "stairwell"
			? {
					x: DEFAULT_STAIRWELL.x,
					y: DEFAULT_STOREY_HEIGHT * 2 + 0.2,
					z: DEFAULT_STAIRWELL.z,
				}
			: kind === "shaft"
				? { x: DEFAULT_CAB.x + 0.2, y: DEFAULT_STOREY_HEIGHT * 2 + 0.2, z: DEFAULT_CAB.z + 0.2 }
				: { ...DEFAULT_ROOM_SIZE, ...input.sizeMeters };
	const room: SetRoom = {
		id: newId("room"),
		name: input.name?.trim() || (kind === "stairwell" ? "Stairs" : kind === "shaft" ? "Elevator" : "Room"),
		kind,
		storey,
		originMeters: {
			x: input.originMeters?.x ?? graph.rooms.length * 6,
			y: input.originMeters?.y ?? storey * DEFAULT_STOREY_HEIGHT,
			z: input.originMeters?.z ?? 0,
		},
		sizeMeters: {
			x: size.x ?? DEFAULT_ROOM_SIZE.x,
			y: size.y ?? DEFAULT_ROOM_SIZE.y,
			z: size.z ?? DEFAULT_ROOM_SIZE.z,
		},
		photos: (input.photos ?? []).map((p, i) => ({
			...p,
			face: p.face ?? (i === 0 ? "PosZ" : undefined),
		})),
		glbUrl: null,
		portals: [],
	};
	graph.rooms.push(room);
	return room;
}

export function addRoom(
	graph: SetGraph,
	input: {
		name?: string;
		kind?: SetRoom["kind"];
		storey?: number;
		originMeters?: Partial<Vec3>;
		sizeMeters?: Partial<Vec3>;
		photos?: SetPhoto[];
	} = {},
): { graph: SetGraph; room: SetRoom } {
	const next = cloneGraph(graph);
	const room = pushRoom(next, input);
	return { graph: next, room };
}

export function updateRoom(
	graph: SetGraph,
	roomId: string,
	patch: {
		name?: string;
		storey?: number;
		originMeters?: Partial<Vec3>;
		sizeMeters?: Partial<Vec3>;
		photos?: SetRoom["photos"];
		glbUrl?: SetRoom["glbUrl"];
		script?: SetRoom["script"];
		voiceId?: SetRoom["voiceId"];
	},
): SetGraph {
	const next = cloneGraph(graph);
	const room = requireRoom(next, roomId);
	if (typeof patch.name === "string" && patch.name.trim()) room.name = patch.name.trim();
	if (typeof patch.storey === "number" && Number.isFinite(patch.storey)) {
		room.storey = Math.round(patch.storey);
		room.originMeters.y = room.storey * DEFAULT_STOREY_HEIGHT;
	}
	if (patch.originMeters) room.originMeters = { ...room.originMeters, ...patch.originMeters };
	if (patch.sizeMeters) room.sizeMeters = { ...room.sizeMeters, ...patch.sizeMeters };
	if (patch.photos) {
		room.photos = patch.photos.map((p, i) => ({
			...p,
			face: p.face ?? (i === 0 ? "PosZ" : undefined),
		}));
	}
	if (patch.glbUrl !== undefined) room.glbUrl = patch.glbUrl;
	if (patch.script !== undefined) room.script = patch.script;
	if (patch.voiceId !== undefined) room.voiceId = patch.voiceId;
	return next;
}

export function deleteRoom(graph: SetGraph, roomId: string): SetGraph {
	const next = cloneGraph(graph);
	next.rooms = next.rooms.filter((r) => r.id !== roomId);
	for (const room of next.rooms) {
		for (const portal of room.portals) {
			if (portal.toRoomId === roomId) {
				portal.toRoomId = null;
				portal.toPortalId = null;
			}
		}
	}
	next.placements = next.placements.filter((p) => p.roomId !== roomId);
	return next;
}

function addPortalOn(
	room: SetRoom,
	input: {
		kind: PortalKind;
		wall: SetWall;
		u?: number;
		v?: number;
		width?: number;
		height?: number;
		toRoomId?: string | null;
		toPortalId?: string | null;
	},
): SetPortal {
	const portal: SetPortal = {
		id: newId("portal"),
		kind: input.kind,
		wall: input.wall,
		u: clamp01(input.u ?? 0.5),
		v: clamp01(input.v ?? 0),
		width: input.width ?? DEFAULT_DOOR.width,
		height: input.height ?? DEFAULT_DOOR.height,
		toRoomId: input.toRoomId ?? null,
		toPortalId: input.toPortalId ?? null,
	};
	room.portals.push(portal);
	return portal;
}

export function addDoorPortal(
	graph: SetGraph,
	fromRoomId: string,
	input: { wall?: SetWall; u?: number; v?: number; width?: number; height?: number; name?: string } = {},
): { graph: SetGraph; fromPortal: SetPortal; toRoom: SetRoom; toPortal: SetPortal } {
	const next = cloneGraph(graph);
	const from = requireRoom(next, fromRoomId);
	const wall = isSetWall(input.wall) ? input.wall : "PosZ";
	const to = pushRoom(next, {
		name: input.name,
		storey: from.storey,
		originMeters: {
			x: from.originMeters.x + (wall === "PosX" ? from.sizeMeters.x + 1 : wall === "NegX" ? -(DEFAULT_ROOM_SIZE.x + 1) : 0),
			y: from.originMeters.y,
			z: from.originMeters.z + (wall === "PosZ" ? from.sizeMeters.z + 1 : wall === "NegZ" ? -(DEFAULT_ROOM_SIZE.z + 1) : 0),
		},
	});
	const fromPortal = addPortalOn(from, {
		kind: "door",
		wall,
		u: input.u,
		v: input.v,
		width: input.width,
		height: input.height,
		toRoomId: to.id,
	});
	const toPortal = addPortalOn(to, {
		kind: "door",
		wall: oppositeWall(wall),
		u: 1 - (input.u ?? 0.5),
		v: input.v,
		width: input.width,
		height: input.height,
		toRoomId: from.id,
		toPortalId: fromPortal.id,
	});
	fromPortal.toPortalId = toPortal.id;
	return { graph: next, fromPortal, toRoom: to, toPortal };
}

export function addStairwell(
	graph: SetGraph,
	fromRoomId: string,
	input: { wall?: SetWall; upStoreys?: number } = {},
): { graph: SetGraph; well: SetRoom; upper: SetRoom } {
	const next = cloneGraph(graph);
	const from = requireRoom(next, fromRoomId);
	const wall = isSetWall(input.wall) ? input.wall : "PosX";
	const up = Math.max(1, Math.round(input.upStoreys ?? 1));
	const well = pushRoom(next, {
		name: "Stairs",
		kind: "stairwell",
		storey: from.storey,
		originMeters: {
			x: from.originMeters.x + (wall === "PosX" ? from.sizeMeters.x + 0.5 : 0),
			y: from.originMeters.y,
			z: from.originMeters.z,
		},
		sizeMeters: {
			x: DEFAULT_STAIRWELL.x,
			y: DEFAULT_STOREY_HEIGHT * (up + 1) + 0.2,
			z: DEFAULT_STAIRWELL.z,
		},
	});
	const lowerFrom = addPortalOn(from, {
		kind: "stairs",
		wall,
		toRoomId: well.id,
	});
	const lowerWell = addPortalOn(well, {
		kind: "stairs",
		wall: oppositeWall(wall),
		toRoomId: from.id,
		toPortalId: lowerFrom.id,
	});
	lowerFrom.toPortalId = lowerWell.id;

	const upperStorey = from.storey + up;
	const upper = pushRoom(next, {
		name: `Hall ${upperStorey + 1}`,
		storey: upperStorey,
		originMeters: {
			x: from.originMeters.x,
			y: upperStorey * DEFAULT_STOREY_HEIGHT,
			z: from.originMeters.z,
		},
	});
	const upperWell = addPortalOn(well, {
		kind: "stairs",
		wall: oppositeWall(wall),
		v: 0.55,
		toRoomId: upper.id,
	});
	const upperHall = addPortalOn(upper, {
		kind: "stairs",
		wall,
		toRoomId: well.id,
		toPortalId: upperWell.id,
	});
	upperWell.toPortalId = upperHall.id;
	return { graph: next, well, upper };
}

export function addElevator(
	graph: SetGraph,
	fromRoomId: string,
	input: { wall?: SetWall; storeys?: number[] } = {},
): { graph: SetGraph; shaft: SetRoom } {
	const next = cloneGraph(graph);
	const from = requireRoom(next, fromRoomId);
	const wall = isSetWall(input.wall) ? input.wall : "NegX";
	const storeys = (input.storeys?.length ? input.storeys : [from.storey, from.storey + 1])
		.map((s) => Math.round(s))
		.sort((a, b) => a - b);
	const min = storeys[0] ?? from.storey;
	const max = storeys[storeys.length - 1] ?? from.storey + 1;
	const shaft = pushRoom(next, {
		name: "Elevator",
		kind: "shaft",
		storey: min,
		originMeters: {
			x: from.originMeters.x + (wall === "NegX" ? -(DEFAULT_CAB.x + 0.8) : from.sizeMeters.x + 0.3),
			y: min * DEFAULT_STOREY_HEIGHT,
			z: from.originMeters.z,
		},
		sizeMeters: {
			x: DEFAULT_CAB.x + 0.2,
			y: DEFAULT_STOREY_HEIGHT * (max - min + 1) + 0.2,
			z: DEFAULT_CAB.z + 0.2,
		},
	});

	for (const storey of storeys) {
		let hall = next.rooms.find((r) => r.kind === "room" && r.storey === storey && r.id !== from.id);
		if (storey === from.storey) hall = next.rooms.find((r) => r.id === from.id);
		if (!hall) {
			hall = pushRoom(next, {
				name: `Hall ${storey + 1}`,
				storey,
				originMeters: { x: from.originMeters.x, y: storey * DEFAULT_STOREY_HEIGHT, z: from.originMeters.z },
			});
		}
		const fromPortal = addPortalOn(hall, {
			kind: "elevator",
			wall,
			toRoomId: shaft.id,
		});
		const shaftPortal = addPortalOn(shaft, {
			kind: "elevator",
			wall: oppositeWall(wall),
			v: (storey - min) / Math.max(1, max - min + 1),
			toRoomId: hall.id,
			toPortalId: fromPortal.id,
		});
		fromPortal.toPortalId = shaftPortal.id;
	}
	return { graph: next, shaft };
}

export function setPortalLink(
	graph: SetGraph,
	fromRoomId: string,
	portalId: string,
	toRoomId: string | null,
): SetGraph {
	const next = cloneGraph(graph);
	const from = requireRoom(next, fromRoomId);
	const portal = from.portals.find((p) => p.id === portalId);
	if (!portal) throw new SetGraphError("Portal not found", 404);
	if (portal.toRoomId && portal.toPortalId) {
		const old = next.rooms.find((r) => r.id === portal.toRoomId);
		const reverse = old?.portals.find((p) => p.id === portal.toPortalId);
		if (reverse) {
			reverse.toRoomId = null;
			reverse.toPortalId = null;
		}
	}
	portal.toRoomId = toRoomId;
	portal.toPortalId = null;
	if (toRoomId) {
		const to = requireRoom(next, toRoomId);
		const reverse = addPortalOn(to, {
			kind: portal.kind,
			wall: oppositeWall(portal.wall),
			u: 1 - portal.u,
			v: portal.v,
			width: portal.width,
			height: portal.height,
			toRoomId: from.id,
			toPortalId: portal.id,
		});
		portal.toPortalId = reverse.id;
	}
	return next;
}

export function deletePortal(graph: SetGraph, roomId: string, portalId: string): SetGraph {
	const next = cloneGraph(graph);
	const room = requireRoom(next, roomId);
	const portal = room.portals.find((p) => p.id === portalId);
	if (!portal) return next;
	if (portal.toRoomId && portal.toPortalId) {
		const other = next.rooms.find((r) => r.id === portal.toRoomId);
		if (other) {
			other.portals = other.portals.filter((p) => p.id !== portal.toPortalId);
		}
	}
	room.portals = room.portals.filter((p) => p.id !== portalId);
	return next;
}

export function upsertPlacement(
	graph: SetGraph,
	input: Omit<SetPlacement, "id"> & { id?: string },
): { graph: SetGraph; placement: SetPlacement } {
	const next = cloneGraph(graph);
	requireRoom(next, input.roomId);
	if (input.id) {
		const existing = next.placements.find((p) => p.id === input.id);
		if (existing) {
			Object.assign(existing, input);
			return { graph: next, placement: existing };
		}
	}
	const placement: SetPlacement = {
		id: input.id ?? newId("place"),
		kind: input.kind,
		refId: input.refId,
		roomId: input.roomId,
		x: input.x,
		y: input.y,
		z: input.z,
		rotationY: input.rotationY,
		scale: input.scale || 1,
	};
	next.placements.push(placement);
	return { graph: next, placement };
}

export function deletePlacement(graph: SetGraph, placementId: string): SetGraph {
	const next = cloneGraph(graph);
	next.placements = next.placements.filter((p) => p.id !== placementId);
	return next;
}

export function markRoomGenerating(ids: string[], roomId: string, busy: boolean): string[] {
	const set = new Set(ids);
	if (busy) set.add(roomId);
	else set.delete(roomId);
	return [...set];
}

export function canStartGenerate(ids: string[], roomId: string): boolean {
	return !ids.includes(roomId);
}

/**
 * A picture a bake made with nothing of the person's behind it: a filled wall, a painted floor or ceiling, or a wall
 * straightened before bakes kept the photo they drew it from (2026-12-26). Known by the name the bake gives it
 * (room-walls.ts roomEditName).
 */
export function isMadePhoto(photo: { name?: unknown; original?: unknown }): boolean {
	return !photo.original && typeof photo.name === "string" && /^(PosZ|NegZ|PosX|NegX|floor|ceiling) (wall|fill|surface)$/.test(photo.name);
}

const EXTRA_FACES: SetFace[] = ["NegX", "PosX", "NegZ", "floor", "ceiling"];

export function assignPhotoFaces(photos: SetPhoto[]): SetPhoto[] {
	return photos.map((p, i) => ({
		...p,
		face: isSetFace(p.face)
			? p.face
			: i === 0
				? ("PosZ" as SetFace)
				: (EXTRA_FACES[i - 1] ?? "PosZ"),
	}));
}

/** Where photos with no face named go, one after another: the far wall first, as assignPhotoFaces has it. */
const PHOTO_ORDER: SetFace[] = ["PosZ", ...EXTRA_FACES];

export interface RoomPhotoChange {
	/** One per face. With no face it goes on the first that has no photo of the person's yet. */
	photos?: Array<{ url?: unknown; face?: unknown; name?: unknown }>;
	/** Faces whose picture is taken off. */
	remove?: readonly unknown[];
}

/**
 * Put photos on a room's walls, floor or ceiling (set_update_room). A photo replaces whatever its face showed and
 * the other faces keep theirs; a picture a bake made (isMadePhoto) does not count as a photo there. Answers the
 * faces the photos went on, in their order.
 */
export function putRoomPhotos(graph: SetGraph, roomId: string, change: RoomPhotoChange): { graph: SetGraph; faces: SetFace[] } {
	const room = requireRoom(graph, roomId);
	const face = (raw: unknown): SetFace => {
		if (isSetFace(raw)) return raw;
		throw new SetGraphError(`No such face: ${String(raw)}. A room has ${SET_FACES.join(", ")}.`);
	};
	const removed = new Set((change.remove ?? []).map(face));
	const put: SetPhoto[] = [];
	const named = (change.photos ?? []).map((photo, i) => {
		const url = setMediaUrl(photo?.url);
		if (!url) throw new SetGraphError(`photos[${i}].url must be the https address of a picture.`);
		return { url, name: typeof photo.name === "string" ? photo.name.trim() : "", face: photo.face == null || photo.face === "" ? null : face(photo.face) };
	});
	const kept = assignPhotoFaces(room.photos).filter((p) => !removed.has(p.face as SetFace));
	const taken = new Set<SetFace>(named.flatMap((p) => (p.face ? [p.face] : [])));
	if (taken.size < named.filter((p) => p.face).length) throw new SetGraphError("Two photos name the same face. A face shows one.");
	for (const p of kept) if (!isMadePhoto(p)) taken.add(p.face as SetFace);
	for (const photo of named) {
		const on = photo.face ?? PHOTO_ORDER.find((f) => !taken.has(f));
		if (!on) throw new SetGraphError("Every wall, the floor and the ceiling have a photo already. Name the face to replace.");
		taken.add(on);
		// A name a bake gives its own pictures would have the next bake take this photo for one of them.
		put.push({ url: photo.url, face: on, ...(photo.name && !isMadePhoto({ name: photo.name }) ? { name: photo.name } : {}) });
	}
	const faces = put.map((p) => p.face as SetFace);
	return { graph: updateRoom(graph, roomId, { photos: [...kept.filter((p) => !faces.includes(p.face as SetFace)), ...put] }), faces };
}

const FACE_FILL_LABEL: Record<SetFace, string> = {
	PosZ: "the far wall",
	NegZ: "the near wall (camera side)",
	PosX: "the right wall",
	NegX: "the left wall",
	floor: "the floor",
	ceiling: "the ceiling",
};

/** Faces that still have no still — Qwen fills these before Blender UV-bakes. */
export function missingRoomFaces(room: Pick<SetRoom, "photos">): SetFace[] {
	const tagged = assignPhotoFaces(room.photos ?? []);
	const have = new Set(
		tagged.filter((p) => typeof p.url === "string" && p.url.trim()).map((p) => p.face),
	);
	return SET_FACES.filter((face) => !have.has(face));
}

export function fillWallPrompt(face: SetFace): string {
	if (face === "floor") {
		return "Orthographic top-down photograph of only this room's empty floor surface, filling the entire frame. Match the flooring material and lighting. A flat texture.";
	}
	if (face === "ceiling") {
		return "Orthographic looking-up photograph of only this room's empty ceiling surface, filling the entire frame. Match the ceiling's own paint colour and lighting. A flat texture.";
	}
	return `Flat, front-on photograph of only ${FACE_FILL_LABEL[face]} of this room, filling the entire frame. Orthographic — no fisheye, no floor, no ceiling, no adjacent walls. Empty architectural surface only — no people, no text, no furniture.`;
}

/** Compose edit (klein): flatten an uploaded wall still and lock its vertical edges to the neighbors. */
export function rectifyWallPrompt(face: SetFace): string {
	if (face === "floor" || face === "ceiling") return fillWallPrompt(face);
	const { left, right } = wallNeighbors(face as SetWall);
	return `Rectify Picture 1 into a flat, front-on photograph of only ${FACE_FILL_LABEL[face]}, filling the entire frame. Orthographic — no fisheye, no floor, no ceiling, no adjacent walls. Picture 2 is the left-adjacent wall (${FACE_FILL_LABEL[left]}); the left edge of the result must continue Picture 2's right edge (same paint, trim, and lighting). Picture 3 is the right-adjacent wall (${FACE_FILL_LABEL[right]}); the right edge of the result must continue Picture 3's left edge. Keep furniture that sits against this wall. No people, no new text, no objects from another wall.`;
}

/** Spec the Blender sidecar (`set-cuboid.py`) reads. */
export function cuboidBakeSpec(room: SetRoom): Record<string, unknown> {
	return {
		id: room.id,
		name: room.name,
		kind: room.kind,
		storey: room.storey,
		sizeMeters: room.sizeMeters,
		photos: assignPhotoFaces(room.photos).filter((p) => p.url),
	};
}

/**
 * A room's photos with the surfaces a bake made laid over them, face by face. A made picture remembers the
 * person's own photo it stands in for: with that gone, each bake edited the last one's result, and after a few
 * the walls were all white outlines and dots (2026-12-26).
 */
export function mergeFilledPhotos(existing: SetPhoto[], incoming: unknown): SetPhoto[] {
	if (!Array.isArray(incoming)) return assignPhotoFaces(existing);
	let next = assignPhotoFaces(existing);
	for (const raw of incoming) {
		if (!raw || typeof raw !== "object") continue;
		const row = raw as Record<string, unknown>;
		const url = typeof row.url === "string" ? row.url.trim() : "";
		const face = isSetFace(row.face) ? row.face : null;
		if (!url || !face) continue;
		// The photo the bake drew it from: the person's own on that face, the newest of two (roomSources).
		const own = next.filter((p) => p.face === face && !isMadePhoto(p)).at(-1);
		const before = own ?? next.filter((p) => p.face === face).at(-1);
		if (before?.url === url) continue;
		const original = own ? (own.original ?? own.url) : undefined;
		const photo: SetPhoto = {
			url,
			face,
			name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : `${face} fill`,
			...(original ? { original } : {}),
		};
		const i = next.findIndex((p) => p.face === face);
		next = i >= 0 ? next.flatMap((p, at) => (at === i ? [photo] : p.face === face ? [] : [p])) : [...next, photo];
	}
	return assignPhotoFaces(next);
}

export function parsePortalKind(raw: unknown): PortalKind {
	if (isPortalKind(raw)) return raw;
	throw new SetGraphError("kind must be door, stairs, or elevator");
}

export { parseRoom, parsePlacement, parseSetGraph };
