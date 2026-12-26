/**
 * The 3D tools an AI agent calls from this tab (the editor's own AI: lib/ai-director/run-mcp-tool.ts)
 * run here on the person's own Hugging Face when "Where work runs" puts it first and it is connected:
 * Set rooms in 3D for a room or a bake, as the set editor's Bake room does, and Product 3D for a
 * product's model from a photo, as the object panel's button does. Anything else goes to our server
 * as before. A call from an agent outside the editor reaches our server, which holds it for a tab
 * when the row says Hugging Face (lib/sets/room3d-route.ts, lib/object/mesh-route.ts): runHeldStudio3dJob.
 */

import { studioJobRunsBeside } from "@/lib/fleet/own-machine-studio";
import type { McpProgress } from "./mcp-relay-client";

export const STUDIO_3D_TOOLS = new Set(["set_generate_room", "object_bake_blender", "object_edit_mesh", "object_generate_mesh", "editor_generate_product_mesh"]);

/** A product's model from a photo: the two tools that ask for one. */
const MESH_TOOLS = new Set(["object_generate_mesh", "editor_generate_product_mesh"]);

/** A photo named by a media id of the open video, read here so it can be sent to the Space. */
async function projectPhoto(ref: string): Promise<Blob | null> {
	try {
		const [{ resolveInitImage }, { getStoreForMutation }] = await Promise.all([import("./mcp-editor-ops/image-generation"), import("./mcp-editor-ops/shared")]);
		return (await resolveInitImage(await getStoreForMutation(), ref)).blob;
	} catch {
		return null;
	}
}

async function meshOnHuggingFace(
	args: Record<string, unknown>,
	/** `beside`: the job runs beside the page's others (studioJobRunsBeside), so the open project is not its own. */
	opts: { signal?: AbortSignal; onProgress?: McpProgress; held?: boolean; beside?: boolean },
): Promise<Record<string, unknown>> {
	const { runProductMeshOnHuggingFace } = await import("./hf-studio-mesh");
	return {
		...(await runProductMeshOnHuggingFace({
			args: { ...args, held: opts.held === true },
			signal: opts.signal,
			onStatus: (message) => opts.onProgress?.({ phase: "huggingface", message }),
			photoBytes: opts.beside ? undefined : projectPhoto,
		})),
	};
}

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

/** The tool's answer when it ran here; null when the row sends it to our server. */
export async function runStudio3dToolInTab(
	tool: string,
	args: Record<string, unknown>,
	opts: { signal?: AbortSignal; onProgress?: McpProgress } = {},
): Promise<Record<string, unknown> | null> {
	if (!STUDIO_3D_TOOLS.has(tool)) return null;
	const [{ machineForKind }, { isHfStudioConfig }] = await Promise.all([import("./gpu-machine"), import("./hf-studio-runner")]);
	const kind = MESH_TOOLS.has(tool) ? "product_mesh" : tool === "set_generate_room" ? "room" : "object_bake";
	if (!isHfStudioConfig((await machineForKind(kind, { signal: opts.signal }))?.config)) {
		return null;
	}
	if (MESH_TOOLS.has(tool)) return meshOnHuggingFace(args, opts);
	const onStatus = (message: string) => opts.onProgress?.({ phase: "huggingface", message });
	if (tool === "set_generate_room") {
		const setId = str(args.setId);
		const roomId = str(args.roomId);
		if (!setId || !roomId) throw new Error("set_generate_room needs setId and roomId.");
		const { runRoomOnHuggingFace } = await import("./hf-studio-room");
		const done = await runRoomOnHuggingFace({ setId, roomId, signal: opts.signal, onStatus });
		return {
			ok: true,
			status: "done",
			glbUrl: done.glbUrl,
			usedBlender: true,
			ranOn: "huggingface",
			...(done.skipped.length ? { keptOldPhoto: done.skipped } : {}),
			...(done.unsaved.length ? { photosNotSaved: done.unsaved } : {}),
		};
	}
	const { runObjectBakeOnHuggingFace } = await import("./hf-studio-bake");
	return { ...(await runObjectBakeOnHuggingFace({ mode: tool === "object_edit_mesh" ? "edit" : "bake", args, signal: opts.signal, onStatus })) };
}

/**
 * A room, bake or product model our server held for this tab (lib/sets/room3d-route.ts,
 * lib/object/mesh-route.ts): an agent outside the editor asked for it, and the person's row puts
 * their Hugging Face first. It runs there, whatever this tab's own settings, since the server read
 * the account's row.
 */
export async function runHeldStudio3dJob(
	tool: "studio_set_room" | "studio_object_bake" | "studio_product_mesh",
	args: Record<string, unknown>,
	opts: { signal?: AbortSignal; onProgress?: McpProgress } = {},
): Promise<Record<string, unknown>> {
	const onStatus = (message: string) => opts.onProgress?.({ phase: "huggingface", message });
	if (tool === "studio_product_mesh") return meshOnHuggingFace(args, { ...opts, held: true, beside: studioJobRunsBeside(tool, args) });
	if (tool === "studio_set_room") {
		const setId = str(args.setId);
		const roomId = str(args.roomId);
		if (!setId || !roomId) throw new Error("This room job names no set or room.");
		const { runRoomOnHuggingFace } = await import("./hf-studio-room");
		const done = await runRoomOnHuggingFace({ setId, roomId, signal: opts.signal, onStatus });
		return {
			ok: true,
			status: "done",
			glbUrl: done.glbUrl,
			usedBlender: true,
			ranOn: "huggingface",
			...(done.skipped.length ? { keptOldPhoto: done.skipped } : {}),
			...(done.unsaved.length ? { photosNotSaved: done.unsaved } : {}),
		};
	}
	const { runObjectBakeOnHuggingFace } = await import("./hf-studio-bake");
	return {
		...(await runObjectBakeOnHuggingFace({
			mode: args.mode === "edit" ? "edit" : "bake",
			args: { ...args, held: true },
			signal: opts.signal,
			onStatus,
		})),
	};
}
