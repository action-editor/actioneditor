import { fleetHasComfyFeature } from "@/lib/fleet/features";
import { isUserOwnedMachine } from "@/lib/fleet/machine-owner";
import { loadMachines, loadMachinesFor } from "@/lib/fleet/registry";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { McpToolError } from "@/lib/mcp/types";
import { SetAccessError } from "@/lib/sets/access";
import {
	glbUrlFromResult,
	persistRoomGlb,
	usedBlenderFromResult,
	mergeFilledPhotos,
} from "@/lib/sets/room-destination";
import { encodeCuboidGlb } from "@/lib/sets/cuboid-glb";
import { canStartGenerate, cuboidBakeSpec, markRoomGenerating, missingRoomFaces } from "@/lib/sets/graph";
import { room3dRunner, STUDIO_SET_ROOM_TOOL, TAB_HF_STAMPS } from "@/lib/sets/room3d-route";
import type { SetRoom } from "@/lib/sets/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { MyFilesError } from "@/lib/storage/account/errors";
import { keepGeneratedModel, requireModelFolder } from "@/lib/storage/models";
import { outputFileOwner } from "@/lib/storage/output-destination";
import type { SupabaseClient } from "@supabase/supabase-js";

export const SET_CUBOID_NOT_READY =
	"No GPU box has Blender yet. The room will still bake a photo-mapped cuboid on the server.";

export {
	attachGeneratedRoomFromJob,
	mergeFilledPhotos,
	releaseGeneratingRoom,
	releaseGeneratingRoomFromJob,
} from "@/lib/sets/room-destination";

export async function cuboidFeatureReady(): Promise<boolean> {
	try {
		const machines = await loadMachines(getServiceSupabase());
		// This install's boxes: a person's own Space with Blender is theirs alone (ownCloudRunsBlender),
		// and a HighLevel workflow machine takes no room or bake.
		return fleetHasComfyFeature(
			machines.filter((m) => !isUserOwnedMachine(m) && !isWorkflowMachineId(m.instanceId)),
			"comfy_set_cuboid",
		);
	} catch {
		return false;
	}
}

/** A Clore box has Blender. */
export async function blenderBoxReady(_userId: string): Promise<boolean> {
	try {
		const machines = await loadMachines(getServiceSupabase());
		// This install's boxes: a person's own Space with Blender is theirs alone (ownCloudRunsBlender),
		// and a HighLevel workflow machine takes no room or bake.
		return fleetHasComfyFeature(
			machines.filter((m) => !isUserOwnedMachine(m) && !isWorkflowMachineId(m.instanceId)),
			"comfy_set_cuboid",
		);
	} catch {
		return false;
	}
}

export async function imageEditFeatureReady(userId: string): Promise<boolean> {
	try {
		const machines = await loadMachinesFor(getServiceSupabase(), userId);
		return fleetHasComfyFeature(machines, "comfy_image_edit");
	} catch {
		return false;
	}
}

/** Keeps a room's GLB in a folder of the person's own storage (lib/storage/models.ts). */
export async function uploadSetGlb(opts: {
	supabase: SupabaseClient;
	userId: string;
	setId: string;
	roomId: string;
	bytes: Uint8Array;
}): Promise<string> {
	try {
		const bytes = opts.bytes.buffer.slice(opts.bytes.byteOffset, opts.bytes.byteOffset + opts.bytes.byteLength) as ArrayBuffer;
		return (
			await keepGeneratedModel({
				userId: opts.userId,
				filename: `room-${opts.roomId}-${Date.now()}.glb`,
				bytes,
				ledgerKind: "generated",
				where: "set room bake",
			})
		).url;
	} catch (e) {
		throw new SetAccessError(e instanceof Error ? e.message : String(e), e instanceof MyFilesError ? e.status : 500);
	}
}

export async function bakeRoomCuboid(opts: {
	supabase: SupabaseClient;
	userId: string;
	setId: string;
	room: SetRoom;
}): Promise<string> {
	const bytes = await encodeCuboidGlb(opts.room);
	return uploadSetGlb({
		supabase: opts.supabase,
		userId: opts.userId,
		setId: opts.setId,
		roomId: opts.room.id,
		bytes,
	});
}

function runningHandle(result: unknown): { status: "running"; jobId: string } | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (row.status === "running" && typeof row.jobId === "string" && row.jobId) {
		return { status: "running", jobId: row.jobId };
	}
	return null;
}

export type SetRoomJob =
	| { status: "running"; jobId: string; glbUrl: null; usedBlender: false }
	| { status: "done"; jobId?: string; glbUrl: string; usedBlender: boolean };

export async function generateSetRoom(opts: {
	supabase: SupabaseClient;
	userId: string;
	set: {
		id: string;
		rooms: SetRoom[];
		placements: import("./types").SetPlacement[];
		generating_room_ids: string[];
	};
	roomId: string;
	/** The call's own arguments, for a per-call `runOn` (lib/mcp/run-on-arg.ts). */
	args?: Record<string, unknown>;
	/** The editor's own Bake room, which already found no Hugging Face in its tab: never back to a tab. */
	noTab?: boolean;
}): Promise<SetRoomJob> {
	if (!canStartGenerate(opts.set.generating_room_ids, opts.roomId)) {
		throw new SetAccessError("That room is already generating", 409);
	}
	const room = opts.set.rooms.find((r) => r.id === opts.roomId);
	if (!room) throw new SetAccessError("Room not found", 404);
	// The room is a .glb, which only a folder of the person's own keeps.
	await requireModelFolder(opts.userId).catch((e: unknown) => {
		throw new SetAccessError(e instanceof Error ? e.message : String(e), e instanceof MyFilesError ? e.status : 409);
	});

	// "Where work runs" → Set rooms in 3D (lib/sets/room3d-route.ts). Their Hugging Face: held for a
	// tab of theirs, which holds the room as generating itself (startSetRoomInTab) and files it.
	const routed = await room3dRunner(opts.supabase, opts.userId, opts.args, () => blenderBoxReady(opts.userId));
	const runner = routed === "tab" && opts.noTab ? ((await blenderBoxReady(opts.userId)) ? "box" : "none") : routed;
	if (runner === "tab") {
		const held = await dispatchBrowserJob({
			userId: opts.userId,
			tool: STUDIO_SET_ROOM_TOOL,
			args: { setId: opts.set.id, roomId: room.id, ...TAB_HF_STAMPS },
			handoff: true,
		});
		const running = runningHandle(held);
		if (running) return { status: "running", jobId: running.jobId, glbUrl: null, usedBlender: false };
		const glbUrl = glbUrlFromResult(held);
		if (!glbUrl) throw new SetAccessError("Your tab did not return the room's model. Try again.", 502);
		return { status: "done", glbUrl, usedBlender: true };
	}

	const generating = markRoomGenerating(opts.set.generating_room_ids, opts.roomId, true);
	await opts.supabase
		.from("user_sets")
		.update({ generating_room_ids: generating, updated_at: new Date().toISOString() })
		.eq("id", opts.set.id);

	const unlock = async () => {
		await opts.supabase
			.from("user_sets")
			.update({
				generating_room_ids: markRoomGenerating(generating, opts.roomId, false),
				updated_at: new Date().toISOString(),
			})
			.eq("id", opts.set.id);
	};

	try {
		// "none": no Blender anywhere for it, so the plain room from the photos as they are (D3's last).
		if (runner === "box") {
			try {
				const canEdit = await imageEditFeatureReady(opts.userId);
				const fillMissingFaces = canEdit && missingRoomFaces(room).length > 0;
				const rectifyWalls = canEdit && room.photos.some((p) => p.url);
				const dispatched = await dispatchBrowserJob({
					userId: opts.userId,
					tool: "set_generate_room",
					args: {
						setId: opts.set.id,
						roomId: room.id,
						room: cuboidBakeSpec(room),
						preferContainer: true,
						...(fillMissingFaces ? { fillMissingFaces: true } : {}),
						...(rectifyWalls ? { rectifyWalls: true } : {}),
					},
					handoff: true,
				});
				const running = runningHandle(dispatched);
				if (running) {
					return { status: "running", jobId: running.jobId, glbUrl: null, usedBlender: false };
				}
				const glbUrl = glbUrlFromResult(dispatched);
				if (glbUrl) {
					const photos = mergeFilledPhotos(
						room.photos,
						dispatched && typeof dispatched === "object"
							? (dispatched as { photos?: unknown }).photos
							: undefined,
					);
					await persistRoomGlb({
						supabase: opts.supabase,
						set: opts.set,
						roomId: room.id,
						glbUrl,
						photos,
						generating,
					});
					return {
						status: "done",
						glbUrl,
						usedBlender: usedBlenderFromResult(dispatched),
					};
				}
			} catch (e) {
				if (!(e instanceof McpToolError) || e.status !== 503) {
					throw e;
				}
			}
		}

		const glbUrl = await bakeRoomCuboid({
			supabase: opts.supabase,
			userId: opts.userId,
			setId: opts.set.id,
			room,
		});
		await persistRoomGlb({
			supabase: opts.supabase,
			set: opts.set,
			roomId: room.id,
			glbUrl,
			generating,
		});
		return { status: "done", glbUrl, usedBlender: false };
	} catch (e) {
		await unlock();
		throw e;
	}
}

/*
 * A room run from the person's tab on their own Hugging Face ("Where work runs" → Set rooms in 3D).
 * The tab runs the wall edits and Blender on the
 * studio Space, saves the model to the person's own folder and the edited walls to My Files, and
 * then asks here to file them. The server checks before (a folder of their own could keep the
 * model, the room is not already generating) and holds the room as generating until the tab files
 * it or lets it go.
 */

/** Checks the room can run in the tab and holds it as generating. Answers the spec Blender reads. */
export async function startSetRoomInTab(opts: {
	supabase: SupabaseClient;
	userId: string;
	set: { id: string; rooms: SetRoom[]; generating_room_ids: string[] };
	roomId: string;
}): Promise<{ room: Record<string, unknown> }> {
	if (!canStartGenerate(opts.set.generating_room_ids, opts.roomId)) {
		throw new SetAccessError("That room is already generating", 409);
	}
	const room = opts.set.rooms.find((r) => r.id === opts.roomId);
	if (!room) throw new SetAccessError("Room not found", 404);
	await requireModelFolder(opts.userId).catch((e: unknown) => {
		throw new SetAccessError(e instanceof Error ? e.message : String(e), e instanceof MyFilesError ? e.status : 409);
	});
	await opts.supabase
		.from("user_sets")
		.update({
			generating_room_ids: markRoomGenerating(opts.set.generating_room_ids, opts.roomId, true),
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.set.id);
	return { room: cuboidBakeSpec(room) };
}

/**
 * Files a room the tab made: the model must be a file in one of this person's own folders (an
 * address of ours signed for them), and each edited wall an https address. Unlocks the room.
 */
export async function attachSetRoomFromTab(opts: {
	supabase: SupabaseClient;
	userId: string;
	set: { id: string; rooms: SetRoom[]; placements: import("./types").SetPlacement[]; generating_room_ids: string[] };
	roomId: string;
	glbUrl: unknown;
	photos: unknown;
	/** The room's photos as `op: "tab"` gave them. */
	startedWith?: unknown;
}): Promise<{ glbUrl: string }> {
	const room = opts.set.rooms.find((r) => r.id === opts.roomId);
	if (!room) throw new SetAccessError("Room not found", 404);
	const glbUrl = typeof opts.glbUrl === "string" ? opts.glbUrl.trim() : "";
	if (!glbUrl || outputFileOwner(glbUrl) !== opts.userId) {
		throw new SetAccessError("The room's model must be a file saved in a folder of your own storage.", 400);
	}
	const walls = (Array.isArray(opts.photos) ? opts.photos : []).filter((p) => {
		const url = p && typeof p === "object" ? (p as { url?: unknown }).url : null;
		return typeof url === "string" && /^https:\/\//i.test(url.trim());
	});
	await persistRoomGlb({
		supabase: opts.supabase,
		set: opts.set,
		roomId: room.id,
		glbUrl,
		photos: mergeFilledPhotos(room.photos, walls, opts.startedWith),
		generating: opts.set.generating_room_ids,
	});
	return { glbUrl };
}
