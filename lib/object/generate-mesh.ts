import { fleetHasComfyFeature } from "@/lib/fleet/features";
import { loadMachines } from "@/lib/fleet/registry";
import { idempotencyArg } from "@/lib/mcp/idempotency";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { refuseExcludedToolInputs } from "@/lib/mcp/training-inputs";
import { McpToolError } from "@/lib/mcp/types";
import { AvatarAccessError } from "@/lib/avatar/access";
import { ObjectAccessError } from "@/lib/object/access";
import {
	ensureMeshDestinationAvatar,
	ensureMeshDestinationObject,
	parseMeshDestination,
	requireMeshDestination,
} from "@/lib/object/mesh-destination";
import { MyFilesError } from "@/lib/storage/account/errors";
import { requireModelFolder } from "@/lib/storage/models";
import { getServiceSupabase } from "@/lib/supabase/service";

export const PRODUCT_MESH_NOT_READY =
	"The product 3D model is still downloading on the GPU box.";
export const CHARACTER_MESH_NOT_READY =
	"The character 3D model is still downloading on the GPU box.";
export const GLASS_PREP_NOT_READY = "Glass prep is still downloading.";
export const GLASS_STANDIN_PROMPT =
	"Replace clear or see-through packaging with opaque frosted plastic of the same silhouette. Keep the printed label, cap, and outline. Do not show the background or contents through the container.";

export function parseClearGlass(raw: unknown): boolean {
	return raw === true;
}

export function parseWatertight(raw: unknown): boolean {
	return raw === true;
}

export function parseMeshSourceImageUrl(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new Error("imageUrl is required");
	}
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new Error("imageUrl must be an http(s) URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("imageUrl must be an http(s) URL");
	}
	return parsed.toString();
}

export function meshUrlFromResult(result: unknown): string | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (typeof row.glbUrl === "string" && row.glbUrl) return row.glbUrl;
	if (typeof row.url === "string" && row.url) return row.url;
	return null;
}

function runningHandle(result: unknown): { status: "running"; jobId: string } | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (row.status === "running" && typeof row.jobId === "string" && row.jobId) {
		return { status: "running", jobId: row.jobId };
	}
	return null;
}

export type ObjectMeshJob =
	| { status: "running"; jobId: string; glbUrl: null; objectId: string }
	| { status: "done"; jobId?: string; glbUrl: string | null; objectId: string };

export type AvatarMeshJob =
	| { status: "running"; jobId: string; glbUrl: null; avatarId: string }
	| { status: "done"; jobId?: string; glbUrl: string | null; avatarId: string };

export async function productMeshReadiness(): Promise<{
	trellisReady: boolean;
	imageEditReady: boolean;
}> {
	const machines = await loadMachines(getServiceSupabase());
	return {
		trellisReady: fleetHasComfyFeature(machines, "comfy_trellis"),
		imageEditReady: fleetHasComfyFeature(machines, "comfy_image_edit"),
	};
}

export async function assertProductMeshReady(opts: {
	clearGlass?: boolean;
}): Promise<void> {
	const ready = await productMeshReadiness();
	if (!ready.trellisReady) {
		throw new McpToolError(PRODUCT_MESH_NOT_READY, 409);
	}
	if (opts.clearGlass && !ready.imageEditReady) {
		throw new McpToolError(GLASS_PREP_NOT_READY, 409);
	}
}

export async function assertCharacterMeshReady(): Promise<void> {
	const machines = await loadMachines(getServiceSupabase());
	if (!fleetHasComfyFeature(machines, "comfy_trellis")) {
		throw new McpToolError(CHARACTER_MESH_NOT_READY, 409);
	}
}

/** Queue TRELLIS packshot (no Mixamo) on the cloud worker. */
export async function startObjectMeshGeneration(opts: {
	userId: string;
	imageUrl: unknown;
	objectId?: unknown;
	name?: unknown;
	photoName?: unknown;
	photos?: unknown;
	clearGlass?: unknown;
	watertight?: unknown;
	/** Carried on the job so a repeat with the same key finds it (lib/mcp/idempotency.ts). */
	idempotencyKey?: string | null;
}): Promise<ObjectMeshJob> {
	const image = parseMeshSourceImageUrl(opts.imageUrl);
	const dest = requireMeshDestination(opts);
	const clearGlass = parseClearGlass(opts.clearGlass);
	const watertight = parseWatertight(opts.watertight);
	await assertProductMeshReady({ clearGlass });
	await requireModelFolder(opts.userId);
	// Before the object row is made: a mesh is never built from a third-party provider's output.
	await refuseExcludedToolInputs(getServiceSupabase(), opts.userId, "editor_generate_product_mesh", { image });
	const ensured = await ensureMeshDestinationObject({
		supabase: getServiceSupabase(),
		userId: opts.userId,
		objectId: dest.objectId,
		name: dest.name,
		photoUrl: image,
		photoName: typeof opts.photoName === "string" ? opts.photoName : null,
		photos: opts.photos,
	});
	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "editor_generate_product_mesh",
		args: {
			image,
			preferContainer: true,
			objectId: ensured.objectId,
			...(clearGlass ? { clearGlass: true } : {}),
			...(watertight ? { watertight: true } : {}),
			...idempotencyArg(opts.idempotencyKey),
		},
		handoff: true,
	});
	const running = runningHandle(result);
	if (running) {
		return { status: "running", jobId: running.jobId, glbUrl: null, objectId: ensured.objectId };
	}
	return { status: "done", glbUrl: meshUrlFromResult(result), objectId: ensured.objectId };
}

/** Queue TRELLIS character mesh + Mixamo + visemes onto a library avatar. */
export async function startAvatarMeshGeneration(opts: {
	userId: string;
	imageUrl: unknown;
	avatarId?: unknown;
	name?: unknown;
	photoName?: unknown;
	idempotencyKey?: string | null;
}): Promise<AvatarMeshJob> {
	const image = parseMeshSourceImageUrl(opts.imageUrl);
	const dest = parseMeshDestination({
		objectId: opts.avatarId,
		name: opts.name,
	});
	if (!dest.objectId && !dest.name) {
		throw new Error("Choose an avatar to save the 3D character to, or name a new one");
	}
	await assertCharacterMeshReady();
	await requireModelFolder(opts.userId);
	// Before the avatar row is made: a character is never built from a third-party provider's output.
	await refuseExcludedToolInputs(getServiceSupabase(), opts.userId, "editor_generate_mesh", { image });
	const ensured = await ensureMeshDestinationAvatar({
		supabase: getServiceSupabase(),
		userId: opts.userId,
		avatarId: dest.objectId,
		name: dest.name,
		photoUrl: image,
		photoName: typeof opts.photoName === "string" ? opts.photoName : null,
	});
	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "editor_generate_mesh",
		args: { image, preferContainer: true, avatarId: ensured.avatarId, ...idempotencyArg(opts.idempotencyKey) },
		handoff: true,
	});
	const running = runningHandle(result);
	if (running) {
		return { status: "running", jobId: running.jobId, glbUrl: null, avatarId: ensured.avatarId };
	}
	return { status: "done", glbUrl: meshUrlFromResult(result), avatarId: ensured.avatarId };
}

export function meshGenerationHttpStatus(err: unknown): number {
	if (err instanceof McpToolError) return err.status;
	if (err instanceof ObjectAccessError || err instanceof AvatarAccessError || err instanceof MyFilesError) return err.status;
	return 400;
}
