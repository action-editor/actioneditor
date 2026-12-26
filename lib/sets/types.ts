/** Shared Set / room / portal types. Safe to import from browser and server. */

export const SET_WALLS = ["PosZ", "NegZ", "PosX", "NegX"] as const;
export type SetWall = (typeof SET_WALLS)[number];

export const SET_FACES = [...SET_WALLS, "floor", "ceiling"] as const;
export type SetFace = (typeof SET_FACES)[number];

export const PORTAL_KINDS = ["door", "stairs", "elevator"] as const;
export type PortalKind = (typeof PORTAL_KINDS)[number];

export const ROOM_KINDS = ["room", "stairwell", "shaft"] as const;
export type RoomKind = (typeof ROOM_KINDS)[number];

export const PLACEMENT_KINDS = ["object", "avatar"] as const;
export type PlacementKind = (typeof PLACEMENT_KINDS)[number];

export const DEFAULT_ROOM_SIZE = { x: 4, y: 2.5, z: 3 } as const;
export const DEFAULT_STOREY_HEIGHT = 3;
export const DEFAULT_DOOR = { width: 0.9, height: 2.1 } as const;
export const DEFAULT_STAIRWELL = { x: 2, z: 4 } as const;
export const DEFAULT_CAB = { x: 1.2, y: 2.2, z: 1.2 } as const;
export const EYE_HEIGHT = 1.6;
export const TOUR_ROOM_SEC = 2.5;
export const TOUR_PORTAL_CUT_SEC = 0.4;
export const TOUR_STAIR_STOREY_SEC = 1.2;
export const TOUR_ELEVATOR_STOREY_SEC = 1.5;
/** Catalog bed for `set_build_tour` — category `ambient`, not scene fill light. */
export const SET_TOUR_AMBIENT_SOUND_ID = "ambient-interior-room-1";

export type Vec3 = { x: number; y: number; z: number };

export interface SetPhoto {
	url: string;
	name?: string;
	face?: SetFace;
	/** The person's own photo a bake made this picture from. The next bake draws from it, never from a picture made before (room-walls.ts roomSources). */
	original?: string;
}

export interface SetPortal {
	id: string;
	kind: PortalKind;
	wall: SetWall;
	u: number;
	v: number;
	width: number;
	height: number;
	toRoomId: string | null;
	toPortalId: string | null;
}

export interface SetRoom {
	id: string;
	name: string;
	kind: RoomKind;
	storey: number;
	originMeters: Vec3;
	sizeMeters: Vec3;
	photos: SetPhoto[];
	glbUrl: string | null;
	portals: SetPortal[];
	script?: string;
	voiceId?: string;
}

export interface SetPlacement {
	id: string;
	kind: PlacementKind;
	refId: string;
	roomId: string;
	x: number;
	y: number;
	z: number;
	rotationY: number;
	scale: number;
}

export interface SetGraph {
	rooms: SetRoom[];
	placements: SetPlacement[];
}

export function oppositeWall(wall: SetWall): SetWall {
	if (wall === "PosZ") return "NegZ";
	if (wall === "NegZ") return "PosZ";
	if (wall === "PosX") return "NegX";
	return "PosX";
}

/** From inside the room, facing this wall: left / right adjacent walls. */
export function wallNeighbors(wall: SetWall): { left: SetWall; right: SetWall } {
	if (wall === "NegZ") return { left: "NegX", right: "PosX" };
	if (wall === "PosZ") return { left: "PosX", right: "NegX" };
	if (wall === "PosX") return { left: "NegZ", right: "PosZ" };
	return { left: "PosZ", right: "NegZ" };
}

export function isSetWall(raw: unknown): raw is SetWall {
	return typeof raw === "string" && (SET_WALLS as readonly string[]).includes(raw);
}

export function isSetFace(raw: unknown): raw is SetFace {
	return typeof raw === "string" && (SET_FACES as readonly string[]).includes(raw);
}

export function isPortalKind(raw: unknown): raw is PortalKind {
	return typeof raw === "string" && (PORTAL_KINDS as readonly string[]).includes(raw);
}

export function isRoomKind(raw: unknown): raw is RoomKind {
	return typeof raw === "string" && (ROOM_KINDS as readonly string[]).includes(raw);
}

export function clamp01(n: number): number {
	if (!Number.isFinite(n)) return 0;
	return Math.min(1, Math.max(0, n));
}

export function newId(prefix: string): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
	}
	return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}
