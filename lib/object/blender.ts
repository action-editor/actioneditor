/**
 * Locked Blender recipes for library objects. Import + named mesh ops only —
 * never free bpy. Sidecar twin of TRELLIS (`object_generate_mesh`).
 */

import { LIVE_JOB_STATUSES } from "@/lib/mcp/job-queue";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { McpToolError } from "@/lib/mcp/types";
import { assertObjectAccess, ObjectAccessError } from "@/lib/object/access";
import {
	attachMeshToObject,
	ensureMeshDestinationObject,
	requireMeshDestination,
} from "@/lib/object/mesh-destination";
import { type FiledModel, filedModel } from "@/lib/object/models";
import { outputFileOwner } from "@/lib/storage/output-destination";
import { isPrivateImportHost } from "@/lib/util/private-import-host";
import { blenderBoxReady } from "@/lib/sets/generate-room";
import { ROOM3D_NOWHERE, room3dRunner, STUDIO_OBJECT_BAKE_TOOL, TAB_HF_STAMPS } from "@/lib/sets/room3d-route";
import { STUDIO_PRODUCT_MESH_TOOL } from "@/lib/object/mesh-route";
import { RUN_ON_ARG } from "@/lib/mcp/scheduled-run-on";
import { requireModelFolder } from "@/lib/storage/models";
import { getServiceSupabase } from "@/lib/supabase/service";

export const OBJECT_BAKE_KINDS = ["import"] as const;
export type ObjectBakeKind = (typeof OBJECT_BAKE_KINDS)[number];

export const OBJECT_MESH_OPS = [
	"recenter",
	"unitScale",
	"flipY",
	"decimate",
	"reexport",
] as const;
export type ObjectMeshOp = (typeof OBJECT_MESH_OPS)[number];

export const OBJECT_IMPORT_MAX_BYTES = 40 * 1024 * 1024;
export const OBJECT_BAKE_NOT_READY =
	"No GPU box has Blender yet. Wait until photo-room cuboid is ready on a box.";
export const OBJECT_TRELLIS_IN_FLIGHT =
	"A packshot is already generating for this object.";
export const OBJECT_BLENDER_IN_FLIGHT =
	"A Blender bake or edit is already running for this object.";

const TRELLIS_OBJECT_TOOLS = [
	"editor_generate_product_mesh",
	"object_generate_mesh",
	// The same job held for the person's tab and their Hugging Face (lib/object/mesh-route.ts).
	STUDIO_PRODUCT_MESH_TOOL,
] as const;
const BLENDER_OBJECT_TOOLS = [
	"object_bake_blender",
	"object_edit_mesh",
] as const;

export function parseObjectBakeKind(raw: unknown): ObjectBakeKind {
	if (raw === undefined || raw === null || raw === "") return "import";
	if (raw === "import") return "import";
	throw new Error(
		`Unknown bake kind: ${String(raw)}. Only import is supported.`,
	);
}

export function parseObjectMeshOps(
	raw: unknown,
	defaults: readonly ObjectMeshOp[],
): ObjectMeshOp[] {
	if (raw === undefined || raw === null) return [...defaults];
	if (!Array.isArray(raw)) {
		throw new Error("ops must be an array of named operations");
	}
	const out: ObjectMeshOp[] = [];
	for (const item of raw) {
		if (
			typeof item !== "string" ||
			!(OBJECT_MESH_OPS as readonly string[]).includes(item)
		) {
			throw new Error(
				`Unknown mesh op: ${String(item)}. Allowed: ${OBJECT_MESH_OPS.join(", ")}`,
			);
		}
		if (!out.includes(item as ObjectMeshOp)) out.push(item as ObjectMeshOp);
	}
	return out.length ? out : [...defaults];
}

export { isPrivateImportHost };

export function isOwnerStoredHttpsUrl(
	url: string,
	userId: string,
	knownUrls: string[],
): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:") return false;
	if (isPrivateImportHost(parsed.hostname)) return false;
	const normalized = parsed.toString();
	if (
		knownUrls.some((k) => {
			try {
				return new URL(k).toString() === normalized || k === url;
			} catch {
				return k === url;
			}
		})
	) {
		return true;
	}
	// A file in a folder of their own (Google Drive, S3, their Hugging Face…): our address for it
	// has the owner's id signed into it.
	if (userId && outputFileOwner(normalized) === userId) return true;
	const supabase = process.env.PUBLIC_SUPABASE_URL;
	if (!supabase || !userId) return false;
	try {
		const host = new URL(supabase).hostname;
		if (parsed.hostname !== host) return false;
		return parsed.pathname.includes(`/${userId}/`);
	} catch {
		return false;
	}
}

export function storedObjectUrls(object: {
	model_url?: string | null;
	photos?: { url?: string }[];
	videos?: { url?: string }[];
}): string[] {
	const out: string[] = [];
	if (object.model_url?.trim()) out.push(object.model_url.trim());
	for (const p of object.photos ?? []) {
		if (p?.url?.trim()) out.push(p.url.trim());
	}
	for (const p of object.videos ?? []) {
		if (p?.url?.trim()) out.push(p.url.trim());
	}
	return out;
}

export function requireOwnerImportUrl(
	url: unknown,
	userId: string,
	knownUrls: string[],
): string {
	if (typeof url !== "string" || !url.trim()) {
		throw new Error(
			"sourceUrl is required (an https GLB already stored for this account)",
		);
	}
	const trimmed = url.trim();
	if (!isOwnerStoredHttpsUrl(trimmed, userId, knownUrls)) {
		throw new Error(
			"sourceUrl must be https and already stored on this account (not file://, not another user's file)",
		);
	}
	return new URL(trimmed).toString();
}

function runningHandle(
	result: unknown,
): { status: "running"; jobId: string } | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (row.status === "running" && typeof row.jobId === "string" && row.jobId) {
		return { status: "running", jobId: row.jobId };
	}
	return null;
}

export type ObjectBlenderJob =
	| { status: "running"; jobId: string; glbUrl: null; objectId: string }
	| { status: "done"; jobId?: string; glbUrl: string | null; objectId: string };

export async function objectHasInFlightMeshJob(opts: {
	userId: string;
	objectId: string;
}): Promise<"trellis" | "blender" | null> {
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id, tool, args, status")
		.eq("user_id", opts.userId)
		.in("status", [...LIVE_JOB_STATUSES])
		.in("tool", [...TRELLIS_OBJECT_TOOLS, ...BLENDER_OBJECT_TOOLS, STUDIO_OBJECT_BAKE_TOOL]);
	for (const row of data ?? []) {
		const args =
			row.args && typeof row.args === "object" && !Array.isArray(row.args)
				? (row.args as Record<string, unknown>)
				: {};
		if (args.objectId !== opts.objectId) continue;
		if (
			TRELLIS_OBJECT_TOOLS.includes(
				row.tool as (typeof TRELLIS_OBJECT_TOOLS)[number],
			)
		) {
			return "trellis";
		}
		if (
			row.tool === STUDIO_OBJECT_BAKE_TOOL ||
			BLENDER_OBJECT_TOOLS.includes(
				row.tool as (typeof BLENDER_OBJECT_TOOLS)[number],
			)
		) {
			return "blender";
		}
	}
	return null;
}

/**
 * Where an agent's bake runs ("Where work runs" → Set rooms in 3D, lib/sets/room3d-route.ts): a tab
 * of the person's on their Hugging Face, or this install's Blender boxes. Neither: refused, saying so.
 */
async function bakeRunner(userId: string, runOn: unknown): Promise<"tab" | "box"> {
	const runner = await room3dRunner(getServiceSupabase(), userId, { [RUN_ON_ARG]: runOn }, () => blenderBoxReady(userId));
	if (runner === "none") throw new McpToolError(runOn === "cloud" ? OBJECT_BAKE_NOT_READY : ROOM3D_NOWHERE, 409);
	return runner;
}

/** Holds a bake for the person's tab, which runs it on their Hugging Face (services/hf-studio-bake.ts). */
async function holdBakeForTab(userId: string, args: Record<string, unknown>, objectId: string): Promise<ObjectBlenderJob> {
	const held = await dispatchBrowserJob({ userId, tool: STUDIO_OBJECT_BAKE_TOOL, args: { ...args, objectId, ...TAB_HF_STAMPS }, handoff: true });
	const running = runningHandle(held);
	if (running) return { status: "running", jobId: running.jobId, glbUrl: null, objectId };
	const glb = held && typeof held === "object" && typeof (held as { glbUrl?: unknown }).glbUrl === "string" ? (held as { glbUrl: string }).glbUrl : null;
	return { status: "done", glbUrl: glb, objectId };
}

export async function assertNoInFlight(
	userId: string,
	objectId: string,
): Promise<void> {
	const inflight = await objectHasInFlightMeshJob({ userId, objectId });
	if (inflight === "trellis") {
		throw new McpToolError(OBJECT_TRELLIS_IN_FLIGHT, 409);
	}
	if (inflight === "blender") {
		throw new McpToolError(OBJECT_BLENDER_IN_FLIGHT, 409);
	}
}

export async function startObjectBlenderBake(opts: {
	userId: string;
	kind?: unknown;
	sourceUrl?: unknown;
	objectId?: unknown;
	name?: unknown;
	ops?: unknown;
	/** A per-call `runOn` (lib/mcp/run-on-arg.ts). */
	runOn?: unknown;
}): Promise<ObjectBlenderJob> {
	parseObjectBakeKind(opts.kind);
	requireMeshDestination(opts);
	parseObjectMeshOps(opts.ops, ["recenter", "unitScale"]);
	const runner = await bakeRunner(opts.userId, opts.runOn);
	if (runner === "tab") {
		const plan = await startObjectBakeInTab({ ...opts, mode: "bake" });
		return holdBakeForTab(opts.userId, { mode: "bake", kind: "import", sourceUrl: plan.sourceUrl, name: plan.name, ops: plan.ops }, plan.objectId);
	}
	const dest = requireMeshDestination(opts);
	const ops = parseObjectMeshOps(opts.ops, ["recenter", "unitScale"]);
	await requireModelFolder(opts.userId);
	const supabase = getServiceSupabase();
	const ensured = await ensureMeshDestinationObject({
		supabase,
		userId: opts.userId,
		objectId: dest.objectId,
		name: dest.name,
	});
	await assertNoInFlight(opts.userId, ensured.objectId);

	const { data: row } = await supabase
		.from("user_objects")
		.select("model_url, photos, videos")
		.eq("id", ensured.objectId)
		.maybeSingle();
	const known = storedObjectUrls({
		model_url: (row?.model_url as string | null) ?? null,
		photos: Array.isArray(row?.photos)
			? (row.photos as { url?: string }[])
			: [],
		videos: Array.isArray(row?.videos)
			? (row.videos as { url?: string }[])
			: [],
	});
	const sourceUrl = requireOwnerImportUrl(
		opts.sourceUrl ?? row?.model_url,
		opts.userId,
		known,
	);

	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "object_bake_blender",
		args: {
			objectId: ensured.objectId,
			name: ensured.name,
			sourceUrl,
			ops,
			userId: opts.userId,
			maxBytes: OBJECT_IMPORT_MAX_BYTES,
			preferContainer: true,
		},
		handoff: true,
	});
	const running = runningHandle(result);
	if (running) {
		return {
			status: "running",
			jobId: running.jobId,
			glbUrl: null,
			objectId: ensured.objectId,
		};
	}
	const glb =
		result && typeof result === "object"
			? typeof (result as { glbUrl?: unknown }).glbUrl === "string"
				? (result as { glbUrl: string }).glbUrl
				: typeof (result as { url?: unknown }).url === "string"
					? (result as { url: string }).url
					: null
			: null;
	return { status: "done", glbUrl: glb, objectId: ensured.objectId };
}

export async function startObjectBlenderEdit(opts: {
	userId: string;
	objectId: unknown;
	ops?: unknown;
	/** A per-call `runOn` (lib/mcp/run-on-arg.ts). */
	runOn?: unknown;
}): Promise<ObjectBlenderJob> {
	if (typeof opts.objectId !== "string" || !opts.objectId.trim()) {
		throw new Error("objectId is required");
	}
	const objectId = opts.objectId.trim();
	const ops = parseObjectMeshOps(opts.ops, ["reexport"]);
	if ((await bakeRunner(opts.userId, opts.runOn)) === "tab") {
		const plan = await startObjectBakeInTab({ userId: opts.userId, mode: "edit", objectId, ops: opts.ops });
		return holdBakeForTab(opts.userId, { mode: "edit", ops: plan.ops }, plan.objectId);
	}
	await requireModelFolder(opts.userId);
	const supabase = getServiceSupabase();
	const membership = await assertObjectAccess(
		supabase,
		objectId,
		opts.userId,
		"owner",
	);
	const modelUrl = membership.object.model_url?.trim();
	if (!modelUrl) {
		throw new ObjectAccessError("This object has no 3D model to edit", 400);
	}
	const known = storedObjectUrls(membership.object);
	const sourceUrl = requireOwnerImportUrl(modelUrl, opts.userId, known);
	await assertNoInFlight(opts.userId, objectId);

	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "object_edit_mesh",
		args: {
			objectId,
			name: membership.object.name,
			sourceUrl,
			ops,
			userId: opts.userId,
			maxBytes: OBJECT_IMPORT_MAX_BYTES,
			preferContainer: true,
		},
		handoff: true,
	});
	const running = runningHandle(result);
	if (running) {
		return { status: "running", jobId: running.jobId, glbUrl: null, objectId };
	}
	const glb =
		result && typeof result === "object"
			? typeof (result as { glbUrl?: unknown }).glbUrl === "string"
				? (result as { glbUrl: string }).glbUrl
				: typeof (result as { url?: unknown }).url === "string"
					? (result as { url: string }).url
					: null
			: null;
	return { status: "done", glbUrl: glb, objectId };
}

/*
 * A bake or edit run from the person's tab on their own Hugging Face ("Where work runs" → Set rooms
 * in 3D): Blender on the studio Space's CPU. The server
 * checks first (a folder of their own could keep the model, the source is theirs, no other job is
 * filing the object) and answers what the Space needs; the tab saves the model to their own folder
 * and the server files it on the object.
 */

/** Checks a bake (`mode: "bake"`, an import into an object) or an edit of an object's model, and answers the Space's settings. */
export async function startObjectBakeInTab(opts: {
	userId: string;
	mode: "bake" | "edit";
	kind?: unknown;
	sourceUrl?: unknown;
	objectId?: unknown;
	name?: unknown;
	ops?: unknown;
	/** The tab running a job our server held for it: that job is the one in flight. */
	held?: boolean;
}): Promise<{ objectId: string; name: string; sourceUrl: string; ops: ObjectMeshOp[] }> {
	await requireModelFolder(opts.userId);
	const supabase = getServiceSupabase();
	if (opts.mode === "edit") {
		if (typeof opts.objectId !== "string" || !opts.objectId.trim()) throw new Error("objectId is required");
		const objectId = opts.objectId.trim();
		const ops = parseObjectMeshOps(opts.ops, ["reexport"]);
		const membership = await assertObjectAccess(supabase, objectId, opts.userId, "owner");
		const modelUrl = membership.object.model_url?.trim();
		if (!modelUrl) throw new ObjectAccessError("This object has no 3D model to edit", 400);
		const sourceUrl = requireOwnerImportUrl(modelUrl, opts.userId, storedObjectUrls(membership.object));
		if (!opts.held) await assertNoInFlight(opts.userId, objectId);
		return { objectId, name: membership.object.name, sourceUrl, ops };
	}
	parseObjectBakeKind(opts.kind);
	const dest = requireMeshDestination(opts);
	const ops = parseObjectMeshOps(opts.ops, ["recenter", "unitScale"]);
	const ensured = await ensureMeshDestinationObject({ supabase, userId: opts.userId, objectId: dest.objectId, name: dest.name });
	if (!opts.held) await assertNoInFlight(opts.userId, ensured.objectId);
	const { data: row } = await supabase.from("user_objects").select("model_url, photos, videos").eq("id", ensured.objectId).maybeSingle();
	const known = storedObjectUrls({
		model_url: (row?.model_url as string | null) ?? null,
		photos: Array.isArray(row?.photos) ? (row.photos as { url?: string }[]) : [],
		videos: Array.isArray(row?.videos) ? (row.videos as { url?: string }[]) : [],
	});
	const sourceUrl = requireOwnerImportUrl(opts.sourceUrl ?? row?.model_url, opts.userId, known);
	return { objectId: ensured.objectId, name: ensured.name, sourceUrl, ops };
}

/** Files a model the tab made on the object: only a file in one of this person's own folders. */
export async function attachObjectBakeFromTab(opts: { userId: string; objectId: unknown; glbUrl: unknown }): Promise<{ objectId: string; glbUrl: string } & FiledModel> {
	if (typeof opts.objectId !== "string" || !opts.objectId.trim()) throw new Error("objectId is required");
	const glbUrl = typeof opts.glbUrl === "string" ? opts.glbUrl.trim() : "";
	if (!glbUrl || outputFileOwner(glbUrl) !== opts.userId) {
		throw new ObjectAccessError("The model must be a file saved in a folder of your own storage.", 400);
	}
	const filed = await attachMeshToObject({ supabase: getServiceSupabase(), userId: opts.userId, objectId: opts.objectId.trim(), glbUrl });
	return { objectId: filed.objectId, glbUrl, ...filedModel(filed.objectId, glbUrl, filed.modelUrl) };
}
