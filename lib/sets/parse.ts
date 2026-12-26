import {
	DEFAULT_DOOR,
	DEFAULT_ROOM_SIZE,
	DEFAULT_STOREY_HEIGHT,
	type PlacementKind,
	PLACEMENT_KINDS,
	type PortalKind,
	type RoomKind,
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
	isRoomKind,
	isSetFace,
	isSetWall,
} from "./types";
import { isOwnSupabaseStorageUrl } from "@/lib/storage/urls";

function asRecord(raw: unknown): Record<string, unknown> | null {
	return raw && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: null;
}

function num(raw: unknown, fallback: number): number {
	return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function vec3(raw: unknown, fallback: Vec3): Vec3 {
	const o = asRecord(raw);
	if (!o) return { ...fallback };
	return {
		x: num(o.x, fallback.x),
		y: num(o.y, fallback.y),
		z: num(o.z, fallback.z),
	};
}

/**
 * A photo or model address a set may keep: https with no user name or
 * password, or this install's own storage (http on a local Supabase). The
 * buyer tour reads these with no sign-in (app/api/sets/[setId]/file), so
 * anything else is dropped when the set is saved or read.
 */
/** Set by {@link withLocalSetMedia} only: a set kept in this browser names its files `local://`. */
let localMediaAllowed = false;

/**
 * Runs a parse or graph step for a set kept in the browser (services/local-library.ts), where photos
 * and models are `local://` blobs. Never used on the server: there a set keeps https addresses only.
 */
export function withLocalSetMedia<T>(fn: () => T): T {
	const before = localMediaAllowed;
	localMediaAllowed = true;
	try {
		return fn();
	} finally {
		localMediaAllowed = before;
	}
}

export function setMediaUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const url = raw.trim();
	if (!url) return null;
	if (localMediaAllowed && /^local:\/\/[A-Za-z0-9_-]+$/.test(url)) return url;
	if (isOwnSupabaseStorageUrl(url)) return url;
	try {
		const u = new URL(url);
		return u.protocol === "https:" && !u.username && !u.password ? url : null;
	} catch {
		return null;
	}
}

export function parsePhoto(raw: unknown): SetPhoto | null {
	const o = asRecord(raw);
	const url = setMediaUrl(o?.url);
	if (!o || !url) return null;
	const face = isSetFace(o.face) ? (o.face as SetFace) : undefined;
	const original = setMediaUrl(o.original);
	return {
		url,
		name: typeof o.name === "string" ? o.name : undefined,
		face,
		...(original && original !== url ? { original } : {}),
	};
}

export function parsePortal(raw: unknown): SetPortal | null {
	const o = asRecord(raw);
	if (!o || typeof o.id !== "string" || !o.id.trim()) return null;
	const wall: SetWall = isSetWall(o.wall) ? o.wall : "PosZ";
	const kind: PortalKind = isPortalKind(o.kind) ? o.kind : "door";
	return {
		id: o.id.trim(),
		kind,
		wall,
		u: clamp01(num(o.u, 0.5)),
		v: clamp01(num(o.v, 0)),
		width: Math.max(0.3, num(o.width, DEFAULT_DOOR.width)),
		height: Math.max(0.5, num(o.height, DEFAULT_DOOR.height)),
		toRoomId: typeof o.toRoomId === "string" && o.toRoomId.trim() ? o.toRoomId.trim() : null,
		toPortalId:
			typeof o.toPortalId === "string" && o.toPortalId.trim() ? o.toPortalId.trim() : null,
	};
}

export function parseRoom(raw: unknown): SetRoom | null {
	const o = asRecord(raw);
	if (!o || typeof o.id !== "string" || !o.id.trim()) return null;
	const kind: RoomKind = isRoomKind(o.kind) ? o.kind : "room";
	const photos = Array.isArray(o.photos)
		? o.photos.map(parsePhoto).filter((p): p is SetPhoto => !!p)
		: [];
	const portals = Array.isArray(o.portals)
		? o.portals.map(parsePortal).filter((p): p is SetPortal => !!p)
		: [];
	return {
		id: o.id.trim(),
		name: typeof o.name === "string" && o.name.trim() ? o.name.trim() : "Room",
		kind,
		storey: Math.round(num(o.storey, 0)),
		originMeters: vec3(o.originMeters, {
			x: 0,
			y: Math.round(num(o.storey, 0)) * DEFAULT_STOREY_HEIGHT,
			z: 0,
		}),
		sizeMeters: vec3(o.sizeMeters, { ...DEFAULT_ROOM_SIZE }),
		photos,
		glbUrl: setMediaUrl(o.glbUrl),
		portals,
		script: typeof o.script === "string" ? o.script : undefined,
		voiceId: typeof o.voiceId === "string" ? o.voiceId : undefined,
	};
}

export function parsePlacement(raw: unknown): SetPlacement | null {
	const o = asRecord(raw);
	if (!o || typeof o.id !== "string" || !o.id.trim()) return null;
	if (typeof o.refId !== "string" || !o.refId.trim()) return null;
	if (typeof o.roomId !== "string" || !o.roomId.trim()) return null;
	const kind: PlacementKind =
		typeof o.kind === "string" && (PLACEMENT_KINDS as readonly string[]).includes(o.kind)
			? (o.kind as PlacementKind)
			: "object";
	return {
		id: o.id.trim(),
		kind,
		refId: o.refId.trim(),
		roomId: o.roomId.trim(),
		x: num(o.x, 0),
		y: num(o.y, 0),
		z: num(o.z, 0),
		rotationY: num(o.rotationY, 0),
		scale: num(o.scale, 1) || 1,
	};
}

export function parseSetGraph(roomsRaw: unknown, placementsRaw?: unknown): SetGraph {
	const rooms = Array.isArray(roomsRaw)
		? roomsRaw.map(parseRoom).filter((r): r is SetRoom => !!r)
		: [];
	const placements = Array.isArray(placementsRaw)
		? placementsRaw.map(parsePlacement).filter((p): p is SetPlacement => !!p)
		: [];
	return { rooms, placements };
}

export function firstBakedRoomId(rooms: SetRoom[]): string | null {
	return rooms.find((r) => r.glbUrl)?.id ?? rooms[0]?.id ?? null;
}
