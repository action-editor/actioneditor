import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import {
	SetAccessError,
	assertSetAccess,
	listAccessibleSets,
	persistSetGraph,
	publicSet,
	setGraphOf,
} from "@/lib/sets/access";
import {
	SetGraphError,
	addDoorPortal,
	addElevator,
	addRoom,
	addStairwell,
	putRoomPhotos,
	updateRoom,
	upsertPlacement,
} from "@/lib/sets/graph";
import { generateSetRoom } from "@/lib/sets/generate-room";
import { assertModelRefsUsable, placementRefs } from "@/lib/sets/model-refs";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	reqString,
} from "../types";
import { isSetWall, SET_FACES } from "@/lib/sets/types";
import { sessionIdProp } from "./editor/shared";

async function assertEditor(ctx: McpToolContext, pipelineId: string) {
	try {
		return await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) throw new McpToolError(e.message, e.status);
		throw e;
	}
}

function accessErr(e: unknown): never {
	if (e instanceof SetAccessError || e instanceof SetGraphError) {
		throw new McpToolError(e.message, e.status);
	}
	throw e;
}

const SET_OUT: JsonSchemaNode = { type: "object", additionalProperties: true };

export const setTools: ToolDef[] = [
	{
		name: "set_list",
		description:
			"List 3D Sets you own or that were shared with you. A Set is a graph of photo-mapped rooms (not a Scene3D clip). Read action-editor://skills/sets first.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: {
			type: "object",
			properties: {
				sets: { type: "array", items: SET_OUT },
				count: { type: "number" },
			},
			required: ["sets"],
		},
		async handler(_args, ctx) {
			const sets = await listAccessibleSets(ctx.supabase, ctx.userId);
			return { sets: sets.map(publicSet), count: sets.length };
		},
	},
	{
		name: "set_get",
		description: "Get one Set (rooms, portals, placements, tour flag).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { setId: { type: "string" } },
			required: ["setId"],
		},
		outputSchema: { type: "object", properties: { set: SET_OUT }, required: ["set"] },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "user");
				return { set: publicSet({ ...m.set, shared: m.role !== "owner", role: m.role }) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_create",
		description: "Create an empty Set. Then set_add_room, set_update_room for its photos, and set_generate_room.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { name: { type: "string" } },
			required: ["name"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" }, set: SET_OUT }, required: ["ok"] },
		async handler(args, ctx) {
			const name = reqString(args, "name");
			const { data, error } = await ctx.supabase
				.from("user_sets")
				.insert({ user_id: ctx.userId, name })
				.select("*")
				.single();
			if (error || !data) throw new McpToolError(error?.message ?? "Failed to create set", 500);
			const { mapSetRow } = await import("@/lib/sets/access");
			return {
				ok: true,
				set: publicSet({
					...mapSetRow(data as Record<string, unknown>),
					shared: false,
					role: "owner",
				}),
				nextStep: {
					tool: "set_add_room",
					label: "Add the first room",
					hint: "Pass setId and a name. Then put its photos on the walls with set_update_room, and build it with set_generate_room.",
				},
			};
		},
	},
	{
		name: "set_update",
		description: "Rename a Set, set walkerAvatarId, startRoomId, or tourEnabled (owner).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				name: { type: "string" },
				walkerAvatarId: { type: "string" },
				startRoomId: { type: "string" },
				tourEnabled: { type: "boolean" },
			},
			required: ["setId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" }, set: SET_OUT }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
				if (typeof args.name === "string" && args.name.trim()) patch.name = args.name.trim();
				if (typeof args.walkerAvatarId === "string" || args.walkerAvatarId === null) {
					const walker =
						typeof args.walkerAvatarId === "string" ? args.walkerAvatarId.trim() || null : null;
					// The tour serves this avatar's model to anyone: only one the saver may use.
					if (walker && walker !== m.set.walker_avatar_id) {
						await assertModelRefsUsable(ctx.supabase, ctx.userId, [{ kind: "avatar", refId: walker }]);
					}
					patch.walker_avatar_id = walker;
				}
				if (typeof args.startRoomId === "string" || args.startRoomId === null) {
					patch.start_room_id = args.startRoomId;
				}
				if (typeof args.tourEnabled === "boolean") patch.tour_enabled = args.tourEnabled;
				const { data, error } = await ctx.supabase
					.from("user_sets")
					.update(patch)
					.eq("id", m.set.id)
					.select("*")
					.single();
				if (error || !data) throw new McpToolError(error?.message ?? "Failed", 500);
				const { mapSetRow } = await import("@/lib/sets/access");
				return {
					ok: true,
					set: publicSet({
						...mapSetRow(data as Record<string, unknown>),
						shared: false,
						role: "owner",
					}),
				};
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_delete",
		description: "Delete a Set you own.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { setId: { type: "string" } },
			required: ["setId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const { error } = await ctx.supabase.from("user_sets").delete().eq("id", m.set.id);
				if (error) throw new McpToolError(error.message, 500);
				return { ok: true };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_share",
		description: "Create an account-share invite token for a Set (not the buyer tour link).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { setId: { type: "string" }, email: { type: "string" } },
			required: ["setId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			const { generateInviteToken } = await import("@/lib/share/members");
			const { data, error } = await ctx.supabase
				.from("set_invites")
				.insert({
					set_id: reqString(args, "setId"),
					role: "user",
					token: generateInviteToken(),
					email: typeof args.email === "string" ? args.email.trim().toLowerCase() : null,
					created_by: ctx.userId,
					expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
				})
				.select("id, token")
				.single();
			if (error || !data) throw new McpToolError(error?.message ?? "Failed", 500);
			return { ok: true, path: `/set-invite/${data.token}`, token: data.token };
		},
	},
	{
		name: "set_add_room",
		description:
			"Add a room, door (stub adjoining room), stairwell, or elevator. roomId in the answer is the new room (the stairwell or the shaft for those two); set_update_room puts photos on its walls.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				op: { type: "string", enum: ["room", "door", "stairs", "elevator"], default: "room" },
				name: { type: "string" },
				fromRoomId: { type: "string" },
				wall: { type: "string" },
			},
			required: ["setId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const graph = setGraphOf(m.set);
				const op = typeof args.op === "string" ? args.op : "room";
				const fromRoomId =
					typeof args.fromRoomId === "string" ? args.fromRoomId : graph.rooms[0]?.id;
				let next = graph;
				if (op === "door") {
					if (!fromRoomId) throw new McpToolError("fromRoomId is required", 400);
					next = addDoorPortal(graph, fromRoomId, {
						wall: isSetWall(args.wall) ? args.wall : undefined,
						name: typeof args.name === "string" ? args.name : undefined,
					}).graph;
				} else if (op === "stairs") {
					if (!fromRoomId) throw new McpToolError("fromRoomId is required", 400);
					next = addStairwell(graph, fromRoomId).graph;
				} else if (op === "elevator") {
					if (!fromRoomId) throw new McpToolError("fromRoomId is required", 400);
					next = addElevator(graph, fromRoomId).graph;
				} else {
					next = addRoom(graph, { name: typeof args.name === "string" ? args.name : undefined }).graph;
				}
				const saved = await persistSetGraph(ctx.supabase, m.set.id, next);
				// The first room added is the one asked for: a stairwell's or an elevator's halls come after it.
				const roomId = next.rooms.find((r) => !graph.rooms.some((had) => had.id === r.id))?.id;
				return { ok: true, ...(roomId ? { roomId } : {}), set: publicSet({ ...saved, shared: false, role: "owner" }) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_update_room",
		description:
			"Put photos on a room's walls, floor or ceiling, take them off, rename the room or change its size. A photo replaces what its face showed; the other faces keep theirs. set_generate_room then builds the room from the photos: walls without one are filled in. Use the url of a picture in My Files (folder_browse), or any https picture.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				roomId: { type: "string" },
				photos: {
					type: "array",
					maxItems: SET_FACES.length,
					items: {
						type: "object",
						properties: {
							url: { type: "string", description: "https address of the picture." },
							face: {
								type: "string",
								enum: [...SET_FACES],
								description: "PosZ far wall, NegZ near wall (the camera's side), PosX right, NegX left. Left out: the next one without a photo, far wall first.",
							},
							name: { type: "string" },
						},
						required: ["url"],
					},
				},
				removePhotos: { type: "array", items: { type: "string", enum: [...SET_FACES] }, description: "Faces to take the photo off." },
				name: { type: "string" },
				sizeMeters: {
					type: "object",
					description: "The room's width (x), height (y) and depth (z).",
					properties: {
						x: { type: "number", minimum: 0.5, maximum: 100 },
						y: { type: "number", minimum: 0.5, maximum: 100 },
						z: { type: "number", minimum: 0.5, maximum: 100 },
					},
				},
			},
			required: ["setId", "roomId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const roomId = reqString(args, "roomId");
				const photos = Array.isArray(args.photos) ? (args.photos as Array<{ url?: unknown; face?: unknown; name?: unknown }>) : [];
				const remove = Array.isArray(args.removePhotos) ? args.removePhotos : [];
				const size = (args.sizeMeters && typeof args.sizeMeters === "object" ? args.sizeMeters : {}) as Record<string, unknown>;
				const sizeMeters = Object.fromEntries((["x", "y", "z"] as const).flatMap((axis) => (typeof size[axis] === "number" && size[axis] > 0 ? [[axis, size[axis]]] : [])));
				const name = typeof args.name === "string" ? args.name.trim() : "";
				if (!photos.length && !remove.length && !name && !Object.keys(sizeMeters).length) {
					throw new McpToolError("Nothing to change: pass photos, removePhotos, name or sizeMeters.", 400);
				}
				// Its pictures are put back when it is done, over whatever was put on meanwhile.
				if (m.set.generating_room_ids.includes(roomId)) {
					throw new McpToolError("That room is being built. Wait for its job to finish, then change it.", 409);
				}
				const put = putRoomPhotos(setGraphOf(m.set), roomId, { photos, remove });
				const next = updateRoom(put.graph, roomId, { name: name || undefined, sizeMeters });
				const saved = await persistSetGraph(ctx.supabase, m.set.id, next);
				return { ok: true, roomId, putOn: put.faces, room: saved.rooms.find((r) => r.id === roomId) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_set_portal",
		description: "Link or clear a portal (creates the reverse doorway).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				roomId: { type: "string" },
				portalId: { type: "string" },
				toRoomId: { type: "string" },
			},
			required: ["setId", "roomId", "portalId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const { setPortalLink } = await import("@/lib/sets/graph");
				const next = setPortalLink(
					setGraphOf(m.set),
					reqString(args, "roomId"),
					reqString(args, "portalId"),
					typeof args.toRoomId === "string" ? args.toRoomId : null,
				);
				const saved = await persistSetGraph(ctx.supabase, m.set.id, next);
				return { ok: true, set: publicSet({ ...saved, shared: false, role: "owner" }) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_generate_room",
		description:
			"Bake a photo-mapped cuboid GLB for one room. Where it runs follows the person's Settings → Where work runs → Set rooms in 3D: on their Hugging Face, the job waits for a tab of theirs (Action Editor open) and the tab runs the wall edits (Qwen) and Blender there; on this site, the install's Blender boxes when it runs any (usedBlender is true only after a Blender bake). When comfy_image_edit is pass on Clore, the compose model (FLUX.2 klein) flattens each uploaded wall and locks its vertical edges to the neighboring walls, fills any missing wall, and paints orthographic floor/ceiling surfaces. Otherwise a server cuboid. Does not cancel or rerent boxes.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { setId: { type: "string" }, roomId: { type: "string" } },
			required: ["setId", "roomId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const result = await generateSetRoom({
					supabase: ctx.supabase,
					userId: ctx.userId,
					set: m.set,
					roomId: reqString(args, "roomId"),
					args,
				});
				if (result.status === "running") {
					return {
						status: "running",
						jobId: result.jobId,
						usedBlender: false,
					};
				}
				return { ok: true, glbUrl: result.glbUrl, usedBlender: result.usedBlender };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_place_object",
		description: "Place a library object or avatar in a room (metres).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				kind: { type: "string", enum: ["object", "avatar"] },
				refId: { type: "string" },
				roomId: { type: "string" },
				x: { type: "number" },
				y: { type: "number" },
				z: { type: "number" },
				rotationY: { type: "number" },
				scale: { type: "number" },
			},
			required: ["setId", "kind", "refId", "roomId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "user");
				const { graph } = upsertPlacement(setGraphOf(m.set), {
					kind: args.kind === "avatar" ? "avatar" : "object",
					refId: reqString(args, "refId"),
					roomId: reqString(args, "roomId"),
					x: typeof args.x === "number" ? args.x : 0,
					y: typeof args.y === "number" ? args.y : 0,
					z: typeof args.z === "number" ? args.z : 0,
					rotationY: typeof args.rotationY === "number" ? args.rotationY : 0,
					scale: typeof args.scale === "number" ? args.scale : 1,
				});
				// A tour serves placed models with no sign-in: only ones the saver may use.
				await assertModelRefsUsable(
					ctx.supabase,
					ctx.userId,
					placementRefs(graph.placements),
					placementRefs(m.set.placements),
				);
				const saved = await persistSetGraph(ctx.supabase, m.set.id, graph);
				return { ok: true, set: publicSet({ ...saved, shared: m.role !== "owner", role: m.role }) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_enable_tour",
		description:
			"Turn the public buyer WASD tour on or off. nextStep is the host-relative /set/{id} URL. Unpublished ids 404.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { setId: { type: "string" }, enabled: { type: "boolean" } },
			required: ["setId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const m = await assertSetAccess(ctx.supabase, reqString(args, "setId"), ctx.userId, "owner");
				const enabled = args.enabled !== false;
				await ctx.supabase
					.from("user_sets")
					.update({ tour_enabled: enabled, updated_at: new Date().toISOString() })
					.eq("id", m.set.id);
				const path = `/set/${m.set.id}`;
				return {
					ok: true,
					tourEnabled: enabled,
					path,
					nextStep: enabled
						? { tool: "set_get", label: `Buyer tour ${path}`, hint: "Open that path on the current host." }
						: undefined,
				};
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "set_build_tour",
		description:
			"Place the Set on the open editor canvas as a Scene3D listing video (camera path through rooms, interior ambient bed from the sound catalog). Replaces the previous tour clips. Buyer WASD is /set/{id}, not this tool.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				sessionId: sessionIdProp,
			},
			required: ["setId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				sceneId: { type: "string" },
				durationSec: { type: "number" },
			},
			additionalProperties: true,
		},
	},
	{
		name: "pipeline_attach_sets",
		description:
			"Set which Sets this pipeline uses. Not pipeline_set_sets.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				setIds: { type: "array", items: { type: "string" } },
			},
			required: ["pipelineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertEditor(ctx, pipelineId);
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
			const requestedIds = Array.isArray(args.setIds)
				? args.setIds.filter((id): id is string => typeof id === "string")
				: null;
			if (requestedIds) {
				const { error } = await ctx.supabase
					.from("pipeline_configs")
					.update({
						generation_settings: { ...gen, setIds: requestedIds },
						updated_at: new Date().toISOString(),
					})
					.eq("id", pipelineId);
				if (error) throw new McpToolError(error.message, 500);
			}
			const kit = await loadPipelineSourceKit(ctx.supabase, pipelineId);
			return { ok: true, effectiveSetIds: kit?.kit.setIds ?? requestedIds ?? [] };
		},
	},
];
