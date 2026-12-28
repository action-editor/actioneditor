import type { AppRequest } from "@/src/web/http";
import { HF_STUDIO_FNS, type HfStudioFn, withKeepCopy } from "@/lib/compute/hf-studio";
import { ensureStudioBucket, HfStudioCallError, hfWorkConnection, sendStudioCall } from "@/lib/compute/hf-studio-call";
import { isOwnCloudProvider } from "@/lib/fleet/own-cloud-hosts";
import { machineMayServeUser, type OwnerMachine } from "@/lib/fleet/machine-owner";
import { authenticateWorker } from "@/lib/fleet/worker-auth";
import { studioEditParams } from "@/lib/sets/own-space-room";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/worker/studio-edit?instanceId=…  (Bearer the machine's own control token)
 *   { jobId, fn: "start", data: ["edit", { prompt, images: [https links], … }] }
 *   { jobId, fn: "step" | "stop", data: [studio job id] }
 *   → { answerUrl, eventId }
 *
 * A person's own Docker Space (lib/fleet/own-cloud.ts) building a set room in Blender sends each wall
 * photo fix here. The call goes to their studio Space
 * with their own Hugging Face sign-in, on their ZeroGPU minutes; the token stays here, and the box
 * reads the answer from the studio's queue stream (no token needed), as the tab does.
 *
 * Only the machine's own token, only a Space, pod or app that is the person's, and only for a room
 * of theirs, or of someone the Space is shared with, that this machine is running now. Only `edit` jobs start: the box runs Blender itself.
 * 409 { code: "not_connected" } when the person has no Hugging Face sign-in on their account: the box
 * then builds the room from the photos as they are.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(status: number, error: string, code?: string) {
	return Response.json(code ? { error, code } : { error }, { status, headers: NO_STORE });
}

export async function POST(req: AppRequest) {
	const supabase = getServiceSupabase();
	const who = await authenticateWorker(req, supabase);
	if (!who || who.shared || !who.instanceId) return refuse(401, "Unauthorized");
	const owner = who.machine?.dedicatedUserId ?? null;
	if (!owner || !isOwnCloudProvider(who.machine?.provider)) return refuse(403, "Only a person's own Space, pod or app sends studio calls.");

	const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
	const jobId = typeof body?.jobId === "string" ? body.jobId : "";
	if (!jobId) return refuse(400, "jobId is required.");
	const { data: job } = await supabase.from("mcp_jobs").select("user_id, tool, status, instance_id").eq("id", jobId).maybeSingle();
	if (!job || !machineMayServeUser(who.machine as OwnerMachine, job.user_id as string, { pinnedHere: true }) || job.tool !== "set_generate_room" || job.instance_id !== who.instanceId || job.status !== "running") {
		return refuse(403, "That is not a room this machine is building now.");
	}
	// The owner, or a person this Space is shared with: their sign-in, which may be the owner's shared one.
	const forUser = job.user_id as string;

	const fn = body?.fn as HfStudioFn;
	if (!HF_STUDIO_FNS.includes(fn)) return refuse(400, "fn is one of: start, step, stop.");
	let data = Array.isArray(body?.data) ? (body.data as unknown[]) : [];
	if (fn === "start") {
		const params = data[0] === "edit" ? studioEditParams(data[1]) : null;
		if (!params) return refuse(400, "start takes [\"edit\", { prompt, images }]: up to 3 https picture links.");
		data = ["edit", params];
	} else if (data.length !== 1 || typeof data[0] !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(data[0])) {
		return refuse(400, `${fn} takes [job id].`);
	}

	const connection = await hfWorkConnection(forUser);
	if (!connection) return refuse(409, "Hugging Face is not connected on this account (Settings → My GPU → Connections).", "not_connected");
	try {
		if (fn === "start") data = ["edit", withKeepCopy(data[1] as Record<string, unknown>, await ensureStudioBucket(forUser, connection))];
		return Response.json(await sendStudioCall(connection.token, fn, data), { headers: NO_STORE });
	} catch (err) {
		if (err instanceof HfStudioCallError) return refuse(err.status, err.message, err.code);
		throw err;
	}
}
