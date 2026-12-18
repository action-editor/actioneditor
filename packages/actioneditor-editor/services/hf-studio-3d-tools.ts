/**
 * The 3D tools an AI agent calls from this tab (the editor's own AI: lib/ai-director/run-mcp-tool.ts)
 * run here on the person's own Hugging Face when "Where work runs" → Set rooms in 3D puts it first
 * and it is connected, as the set editor's Bake room does. Anything else goes to our server as before. A call from an agent outside the editor reaches
 * our server and runs on our GPU boxes: the server has no way to hand it to a tab (as for every
 * other Hugging Face job).
 */

import type { McpProgress } from "./mcp-relay-client";

export const STUDIO_3D_TOOLS = new Set(["set_generate_room", "object_bake_blender", "object_edit_mesh"]);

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
	if (!isHfStudioConfig((await machineForKind(tool === "set_generate_room" ? "room" : "object_bake", { signal: opts.signal }))?.config)) {
		return null;
	}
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
 * A room or bake our server held for this tab (lib/sets/room3d-route.ts): an agent outside the
 * editor asked for it, and the person's 3D row puts their Hugging Face first. It runs there,
 * whatever this tab's own settings, since the server read the account's row.
 */
export async function runHeldStudio3dJob(
	tool: "studio_set_room" | "studio_object_bake",
	args: Record<string, unknown>,
	opts: { signal?: AbortSignal; onProgress?: McpProgress } = {},
): Promise<Record<string, unknown>> {
	const onStatus = (message: string) => opts.onProgress?.({ phase: "huggingface", message });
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
