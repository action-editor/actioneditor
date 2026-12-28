import { fleetHasComfyFeature } from "@/lib/fleet/features";
import { ownMachineTakes } from "@/lib/fleet/own-gpu";
import { machineServesOwnerOnly } from "@/lib/fleet/machine-owner";
import { loadMachines, loadMachinesFor } from "@/lib/fleet/registry";
import { idempotencyArg } from "@/lib/mcp/idempotency";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { refuseExcludedToolInputs } from "@/lib/mcp/training-inputs";
import { McpToolError } from "@/lib/mcp/types";
import { AvatarAccessError } from "@/lib/avatar/access";
import { ObjectAccessError } from "@/lib/object/access";
import { runOnStamps } from "@/lib/mcp/run-on-arg";
import { heldMeshArgs, MESH_NOWHERE, meshRunner, STUDIO_PRODUCT_MESH_TOOL } from "@/lib/object/mesh-route";
import {
	attachMeshToObject,
	ensureMeshDestinationAvatar,
	ensureMeshDestinationObject,
	parseMeshDestination,
	requireMeshDestination,
} from "@/lib/object/mesh-destination";
import { type FiledModel, filedModel } from "@/lib/object/models";
import { MyFilesError } from "@/lib/storage/account/errors";
import { requireModelFolder } from "@/lib/storage/models";
import { outputFileOwner } from "@/lib/storage/output-destination";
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

function isBoxPick(runOn: unknown): runOn is "cloud" | "machine" | "desktop" | "gpu" {
	return runOn === "cloud" || runOn === "machine" || runOn === "desktop" || runOn === "gpu";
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

/**
 * Whether a product model can be made now. `trellisReady`: a TRELLIS box is up, or the person's own
 * desktop app is, which makes the model itself (TripoSR, lib/desktop/comfy/fleet-job.ts
 * desktopRunsProductMesh). `imageEditReady`: clear glass can be made, which needs a box for both the
 * stand-in and the model (the desktop app's route draws no stand-in).
 */
export async function productMeshReadiness(userId?: string | null): Promise<{
	trellisReady: boolean;
	imageEditReady: boolean;
}> {
	const db = getServiceSupabase();
	const machines = userId ? await loadMachinesFor(db, userId) : (await loadMachines(db)).filter((m) => !machineServesOwnerOnly(m));
	const boxes = fleetHasComfyFeature(machines, "comfy_trellis");
	const desktop = Boolean(userId) && ownMachineTakes(machines, { userId, tool: "editor_generate_product_mesh", args: { image: DESKTOP_PROBE_PHOTO } }, "", Date.now());
	return {
		trellisReady: boxes || desktop,
		imageEditReady: boxes && fleetHasComfyFeature(machines, "comfy_image_edit"),
	};
}

/** A photo address for asking whether a desktop app takes product models at all. */
const DESKTOP_PROBE_PHOTO = "https://example.com/photo.png";

export async function assertProductMeshReady(opts: {
	clearGlass?: boolean;
	userId?: string | null;
}): Promise<void> {
	const ready = await productMeshReadiness(opts.userId);
	if (!ready.trellisReady) {
		throw new McpToolError(PRODUCT_MESH_NOT_READY, 409);
	}
	if (opts.clearGlass && !ready.imageEditReady) {
		throw new McpToolError(GLASS_PREP_NOT_READY, 409);
	}
}

export async function assertCharacterMeshReady(userId: string): Promise<void> {
	const machines = await loadMachinesFor(getServiceSupabase(), userId);
	if (!fleetHasComfyFeature(machines, "comfy_trellis")) {
		throw new McpToolError(CHARACTER_MESH_NOT_READY, 409);
	}
}

/**
 * Where a product model asked for through our server runs ("Where work runs" → Product 3D,
 * lib/object/mesh-route.ts): a tab of the person's on their Hugging Face, or a box or their desktop
 * app through the relay.
 */
export async function productMeshRunner(userId: string, runOn: unknown, image: string): Promise<"tab" | "box" | "none"> {
	const supabase = getServiceSupabase();
	if (runOn === "hf") return "tab";
	const machines = await loadMachinesFor(supabase, userId);
	return meshRunner(supabase, userId, runOn, {
		boxes: async () => fleetHasComfyFeature(machines, "comfy_trellis"),
		desktop: async () => ownMachineTakes(machines, { userId, tool: "editor_generate_product_mesh", args: { image } }, "", Date.now()),
	});
}

/*
 * A product model run from the person's tab on their own Hugging Face ("Where work runs" → Product
 * 3D): TRELLIS on the studio Space, on their ZeroGPU minutes. The server checks first (a folder of
 * their own could keep the model, the photo may be built from, no other job is filing the object)
 * and makes or opens the object; the tab saves the model to their own folder and the server files it.
 */

/** Checks a product model for the tab and answers the object it will be filed on. */
export async function startObjectMeshInTab(opts: {
	userId: string;
	imageUrl: unknown;
	objectId?: unknown;
	name?: unknown;
	photoName?: unknown;
	photos?: unknown;
	clearGlass?: unknown;
	/** The tab running a job our server held for it: that job is the one in flight. */
	held?: boolean;
}): Promise<{ objectId: string; name: string; image: string; clearGlass: boolean }> {
	const image = parseMeshSourceImageUrl(opts.imageUrl);
	const dest = requireMeshDestination(opts);
	await requireModelFolder(opts.userId);
	const supabase = getServiceSupabase();
	// Before the object row is made: a mesh is never built from a third-party provider's output.
	await refuseExcludedToolInputs(supabase, opts.userId, "editor_generate_product_mesh", { image });
	const ensured = await ensureMeshDestinationObject({
		supabase,
		userId: opts.userId,
		objectId: dest.objectId,
		name: dest.name,
		photoUrl: image,
		photoName: typeof opts.photoName === "string" ? opts.photoName : null,
		photos: opts.photos,
	});
	if (!opts.held) {
		const { assertNoInFlight } = await import("@/lib/object/blender");
		await assertNoInFlight(opts.userId, ensured.objectId);
	}
	return { objectId: ensured.objectId, name: ensured.name, image, clearGlass: parseClearGlass(opts.clearGlass) };
}

/** Files a model the tab made on the object: only a file in one of this person's own folders. */
export async function attachObjectMeshFromTab(opts: { userId: string; objectId: unknown; glbUrl: unknown }): Promise<{ objectId: string; glbUrl: string } & FiledModel> {
	if (typeof opts.objectId !== "string" || !opts.objectId.trim()) throw new Error("objectId is required");
	const glbUrl = typeof opts.glbUrl === "string" ? opts.glbUrl.trim() : "";
	if (!glbUrl || outputFileOwner(glbUrl) !== opts.userId) {
		throw new ObjectAccessError("The model must be a file saved in a folder of your own storage.", 400);
	}
	const filed = await attachMeshToObject({ supabase: getServiceSupabase(), userId: opts.userId, objectId: opts.objectId.trim(), glbUrl });
	return { objectId: filed.objectId, glbUrl, ...filedModel(filed.objectId, glbUrl, filed.modelUrl) };
}

/** Queue TRELLIS packshot (no Mixamo) on the cloud worker, or hold it for the person's tab and their Hugging Face. */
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
	/** A per-call `runOn` (lib/mcp/run-on-arg.ts). */
	runOn?: unknown;
	/** The editor's own button: its tab already chose not to run it, so it never goes back to a tab. */
	noTab?: boolean;
}): Promise<ObjectMeshJob> {
	const image = parseMeshSourceImageUrl(opts.imageUrl);
	const dest = requireMeshDestination(opts);
	const clearGlass = parseClearGlass(opts.clearGlass);
	const watertight = parseWatertight(opts.watertight);
	const runner = opts.noTab ? "box" : await productMeshRunner(opts.userId, opts.runOn, image);
	if (runner === "none") throw new McpToolError(MESH_NOWHERE, 409);
	if (runner === "tab") {
		const plan = await startObjectMeshInTab(opts);
		const held = await dispatchBrowserJob({
			userId: opts.userId,
			tool: STUDIO_PRODUCT_MESH_TOOL,
			args: heldMeshArgs({
				image: plan.image,
				objectId: plan.objectId,
				...(plan.clearGlass ? { clearGlass: true } : {}),
				...idempotencyArg(opts.idempotencyKey),
			}),
			handoff: true,
		});
		const waiting = runningHandle(held);
		if (waiting) return { status: "running", jobId: waiting.jobId, glbUrl: null, objectId: plan.objectId };
		return { status: "done", glbUrl: meshUrlFromResult(held), objectId: plan.objectId };
	}
	await assertProductMeshReady({ clearGlass, userId: opts.userId });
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
			// A per-call pick (site, desktop, machine): the relay reads its stamps and refuses as it does for any job.
			...(isBoxPick(opts.runOn) ? runOnStamps("editor_generate_product_mesh", { image }, opts.runOn) : {}),
		},
		handoff: true,
		meshRouted: true,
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
	await assertCharacterMeshReady(opts.userId);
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
