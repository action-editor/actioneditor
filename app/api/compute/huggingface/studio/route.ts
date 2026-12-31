import { cookies } from "@/src/web/request";
import { HF_INPUT_PREFIX, HF_STUDIO_FNS, HF_STUDIO_INPUTS, type HfStudioFn, hfStudioInputPrefix, withKeepCopy } from "@/lib/compute/hf-studio";
import { ensureStudioBucket, HfStudioCallError, type HfStudioConnection, hfStudioConnection, hfWorkConnection, sendStudioCall } from "@/lib/compute/hf-studio-call";
import { listSavedJobs, SavedJobsError, savedFileLink, savedJobDetails, savedJobResults } from "@/lib/compute/hf-saved-jobs";
import { failHfKeepCopy } from "@/lib/compute/store";
import { recordSharedKeyUse } from "@/lib/keys/shares";
import { houseCard, noMachineText, workflowSpaceToken } from "@/integrations/highlevel-workflows";
import { workflowMachineOfRequest } from "@/lib/auth/workflow-machine-session";
import { isHouseMachineId, machineInWorkflowTarget, WORKFLOW_MACHINE_ARG, workflowMachineOf } from "@/lib/fleet/workflow-stamp";
import { readSessionCookiePayload, SESSION_COOKIE } from "@/lib/ghl/sso";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PRIVATE } from "@/lib/storage/post-media";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * "My Hugging Face" for the generation rows (lib/compute/hf-studio.ts): sends the tab's calls to the
 * public studio Space with the person's own Hugging Face sign-in, which stays here.
 *
 * POST { op: "inputs", types: ["image/png", …] }   → { inputs: [{ name, path, uploadUrl }] }
 *      Signed uploads (private post-media bucket, hf-studio/<user>/) for up to 3 pictures and a
 *      talking scene's speech, an upscale's video, or a cloned voice's recording. The tab
 *      PUTs each picture to its uploadUrl and names it in the job's settings as `name`.
 * POST { op: "call", fn: "start" | "step" | "stop", data: […] }   → { answerUrl, eventId }
 *      Sends the call with the person's token. For start, each `upload:<path>` of theirs becomes a
 *      one-hour signed link the Space can fetch (it reads it at once). With "Keep a copy in my bucket"
 *      on, the server adds save, save_inputs, save_settings and the person's bucket; the tab's own
 *      save settings are always dropped. The call joins the Space's queue on a session of its own, and
 *      the tab reads the answer for eventId at answerUrl (that session's stream, which says why a call failed).
 * POST { op: "cleanup", paths: [ … ] }   → { ok: true }   (the job's uploads, when it ends)
 * POST { op: "keepCopyFailed", message }   → { ok: true }   (the Space could not save a copy: keeping turns
 *      off, with the reason shown on the Hugging Face card)
 *
 * POST { op: "saved", id? }   → { bucket, jobs: [SavedJob] }   (Open a saved job: the jobs kept in the
 *      account's bucket, newest first, or the one with that job id; lib/compute/hf-saved-jobs.ts)
 * POST { op: "savedJob", folder, all? }   → { bucket, job, details, files: [{ path, url }] }   (its title
 *      and settings, and a short-lived address on Hugging Face's file host for each finished result, or
 *      every output with all; no token)
 *
 * A start's answer also says `keepCopy: "<user>/<bucket>"` when a copy is being saved, so the tab can tell
 * a job that finished without saving one.
 *
 * A HighLevel workflow's job (body.workflow: the job's signed stamp, lib/fleet/workflow-stamp.ts), sent
 * from the agency's or location's own worker Space page: inputs, call and cleanup only, and each call
 * goes out with that scope's Hugging Face sign-in (integrations/highlevel-workflows/space.ts), never
 * the person's: a page on such a machine that names no job is refused. Nothing is kept in a bucket; the
 * page puts the result in the person's library.
 * For a paid run on this site's own machines that is a cloned voice alone, and the answer names the
 * account whose minutes it uses (`account`). `out: [account, …]` with a step says whose minutes ran out
 * in the job: another of the site's own accounts goes on with it, or the call is refused.
 *
 * A Hugging Face sign-in another person shared with the account, once it uses it, sends the calls
 * (lib/keys/shares.ts): its GPU minutes. Nothing is saved to or read from its owner's bucket unless the
 * owner added the bucket to the share; then jobs are saved there and Open a saved job lists it.
 *
 * Signed-in accounts only (a guest's Hugging Face sign-in stays on the device; not wired yet).
 * 409 { code: "not_connected" } when the account has no working Hugging Face connection.
 */

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_INPUTS = 3;
const INPUT_TYPES: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	// A talking scene's speech, spoken in the tab.
	"audio/wav": "wav",
	"audio/mpeg": "mp3",
	"audio/mp4": "m4a",
	// An upscale's video: the editor's 45 s piece of a source.
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
};
const KINDS = new Set(["image", "edit", "video", "talk", "interview", "upscale", "room", "object_bake", "product_mesh", "voice"]);

function refuse(status: number, error: string, code?: string) {
	return Response.json(code ? { error, code } : { error }, { status, headers: NO_STORE });
}

async function session(): Promise<{ userId: string; fromBox: boolean } | null> {
	const cookieStore = await cookies();
	const read = readSessionCookiePayload(cookieStore.get(SESSION_COOKIE)?.value);
	return read ? { userId: read.userId, fromBox: read.from === "box" } : null;
}

/** Whether this is a cloned voice's job, as far as one request can say: its recording, its start, its next call, its stop or its clean-up. */
function isVoiceCall(body: Record<string, unknown>): boolean {
	if (body.op === "inputs") return Array.isArray(body.types) && body.types.length === 1 && body.types[0] === "audio/wav";
	return body.fn !== "start" || (Array.isArray(body.data) && body.data[0] === "voice");
}

/**
 * A workflow job's Hugging Face sign-in: the stamp must be signed for this user and the request must
 * come from a page on the machine it names (where the job runs, `onMachine`). On an account this site
 * runs paid steps on, a cloned voice alone: AI images and video are not paid steps. `account` is that
 * account's name for the page. A string is the refusal.
 */
async function workflowToken(stamp: unknown, userId: string, fromBox: boolean, onMachine: string | null, body: Record<string, unknown>): Promise<{ token: string; account?: string } | { refusal: string; status: number }> {
	const machine = fromBox ? workflowMachineOf({ [WORKFLOW_MACHINE_ARG]: stamp }, userId) : null;
	if (!machine || !onMachine || !machineInWorkflowTarget(onMachine, machine)) return { refusal: "This HighLevel workflow step could not be confirmed. Run the step again.", status: 403 };
	const house = isHouseMachineId(machine);
	if (house && !isVoiceCall(body)) return { refusal: "AI images and video cannot run as a paid step. Connect Hugging Face, Clore or SaladCloud for these HighLevel workflows in the app's settings. Nothing was run.", status: 403 };
	// The job's own uploads go whoever is connected by now, and no call goes out for it.
	if (body.op === "cleanup") return { token: "" };
	const no = (why: string, status: number) => ({ refusal: noMachineText(machine, why), status });
	// Stopping takes no graphics card, so it does not matter whose minutes are left.
	const out = body.fn !== "stop" && Array.isArray(body.out) ? body.out.map(String) : [];
	try {
		if (house && body.fn !== "stop") return (await houseCard(getServiceSupabase(), machine, out)) ?? no("", 409);
		if (out.length > 0) return no("The Hugging Face account of these HighLevel workflows has no graphics-card minutes left for now. They come back over the day; a PRO account has more.", 409);
		const token = await workflowSpaceToken(getServiceSupabase(), machine);
		return token ? { token } : no("Hugging Face is no longer connected for these HighLevel workflows. Connect it again in the app's settings.", 409);
	} catch {
		return no("The Hugging Face sign-in of these HighLevel workflows could not be read right now. Run the step again.", 503);
	}
}

function bucket() {
	return supabaseBucket(POST_MEDIA_BUCKET_PRIVATE);
}

/** The person's own uploads among `paths` (anything else is refused, not skipped). */
function ownPaths(userId: string, paths: unknown): string[] | null {
	if (!Array.isArray(paths) || paths.length > MAX_INPUTS * 4) return null;
	const prefix = hfStudioInputPrefix(userId);
	const out: string[] = [];
	for (const p of paths) {
		if (typeof p !== "string" || !p.startsWith(prefix) || p.includes("..")) return null;
		out.push(p);
	}
	return out;
}

/** The upload a value of a job's settings names, or null: a text may begin with "upload:" too. */
function uploadNamed(v: unknown): string | null {
	return typeof v === "string" && v.startsWith(`${HF_INPUT_PREFIX}${HF_STUDIO_INPUTS}`) ? v.slice(HF_INPUT_PREFIX.length) : null;
}

/** The job's settings with the person's uploads as signed links; null when one is not theirs. */
async function withSignedInputs(userId: string, params: Record<string, unknown>): Promise<Record<string, unknown> | null> {
	const named = new Set<string>();
	const collect = (v: unknown) => {
		const path = uploadNamed(v);
		if (path) named.add(path);
		else if (Array.isArray(v)) v.forEach(collect);
	};
	Object.values(params).forEach(collect);
	const paths = ownPaths(userId, [...named]);
	if (!paths) return null;
	const links = await bucket().signReads(paths, 3600);
	const swap = (v: unknown): unknown => {
		const path = uploadNamed(v);
		return path ? (links.get(path) ?? v) : Array.isArray(v) ? v.map(swap) : v;
	};
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(params)) out[k] = swap(v);
	return out;
}

/** Open a saved job (account way): list, or one job's details and file addresses. */
async function savedJobs(userId: string, body: Record<string, unknown>): Promise<Response> {
	// A shared sign-in in use whose owner added their bucket: jobs are saved there. Else the person's own.
	const working = await hfWorkConnection(userId);
	const connection = working?.savedBucket ? working : await hfStudioConnection(userId);
	if (!connection) return refuse(409, "Connect Hugging Face in Settings → My GPU → Connections.", "not_connected");
	const bucket = connection.savedBucket;
	if (!bucket) return refuse(409, "No bucket yet: press Make my bucket on the Hugging Face card (Settings → My GPU → Connections).", "no_bucket");
	const { token } = connection;
	try {
		if (body.op === "saved") {
			const id = typeof body.id === "string" && body.id.trim() ? body.id.trim().slice(0, 200) : null;
			const jobs = await listSavedJobs({ token, bucket, id });
			return Response.json({ bucket, jobs: jobs.slice(0, 200) }, { headers: NO_STORE });
		}
		const folder = typeof body.folder === "string" ? body.folder.trim() : "";
		const [job] = folder ? await listSavedJobs({ token, bucket, id: folder }) : [];
		if (!job) return refuse(404, "That job is not in your bucket.");
		const text = async (path: string) => {
			const res = await fetch(await savedFileLink({ token, bucket, path })).catch(() => null);
			return res?.ok ? res.text() : null;
		};
		const [jobJson, settingsJson] = await Promise.all([text(`${job.folder}/job.json`), job.hasSettings ? text(`${job.folder}/settings.json`) : null]);
		const paths = body.all === true ? job.outputs : savedJobResults(job);
		const files = await Promise.all(paths.map(async (path) => ({ path, url: await savedFileLink({ token, bucket, path }) })));
		return Response.json({ bucket, job, details: savedJobDetails(jobJson, settingsJson, job.inputs), files }, { headers: NO_STORE });
	} catch (err) {
		return refuse(502, err instanceof SavedJobsError ? err.message : "Hugging Face did not answer. Try again in a minute.");
	}
}

export async function POST(request: Request) {
	const signedIn = await session();
	if (!signedIn) return refuse(401, "Sign in to run work on your Hugging Face.");
	const { userId } = signedIn;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const op = body?.op;
	const onMachine = workflowMachineOfRequest(request);
	const workflow = body?.workflow !== undefined || onMachine ? await workflowToken(body?.workflow, userId, signedIn.fromBox, onMachine, body ?? {}) : null;
	if (workflow && "refusal" in workflow) return refuse(workflow.status, workflow.refusal);
	if (workflow && op !== "inputs" && op !== "call" && op !== "cleanup") return refuse(400, "A HighLevel workflow job takes op inputs, call or cleanup.");

	if (op === "inputs") {
		const types = Array.isArray(body?.types) ? body.types : [];
		if (types.length === 0 || types.length > MAX_INPUTS) return refuse(400, `Send 1 to ${MAX_INPUTS} file types.`);
		const inputs = [];
		for (const type of types) {
			const ext = INPUT_TYPES[String(type)];
			if (!ext) return refuse(400, "Pictures must be PNG, JPEG or WebP; speech WAV, MP3 or M4A; a video MP4, WebM or MOV.");
			const path = `${hfStudioInputPrefix(userId)}${crypto.randomUUID()}.${ext}`;
			const { signedUrl } = await bucket().signUpload(path);
			inputs.push({ name: `${HF_INPUT_PREFIX}${path}`, path, uploadUrl: signedUrl });
		}
		return Response.json({ inputs }, { headers: NO_STORE });
	}

	if (op === "cleanup") {
		const paths = ownPaths(userId, body?.paths);
		if (!paths) return refuse(400, "Not your uploads.");
		await bucket().remove(paths).catch(() => {});
		return Response.json({ ok: true }, { headers: NO_STORE });
	}

	if (op === "keepCopyFailed") {
		const message = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : "The copy could not be saved to your bucket.";
		// Saving is the owner's switch: a person they share with never turns it off.
		if (!(await hfWorkConnection(userId))?.shared) await failHfKeepCopy(getServiceSupabase(), userId, message);
		return Response.json({ ok: true }, { headers: NO_STORE });
	}

	if (op === "saved" || op === "savedJob") return savedJobs(userId, body ?? {});

	if (op !== "call") return refuse(400, "op is one of: inputs, call, cleanup, keepCopyFailed, saved, savedJob.");
	const fn = body?.fn as HfStudioFn;
	if (!HF_STUDIO_FNS.includes(fn)) return refuse(400, "fn is one of: start, step, stop.");
	let data = Array.isArray(body?.data) ? (body.data as unknown[]) : [];
	// A workflow job: the scope's sign-in, and no bucket (the person's library keeps the result).
	const connection: HfStudioConnection | null = workflow ? { token: workflow.token, bucket: null, savedBucket: null } : await hfWorkConnection(userId);
	if (!connection) return refuse(409, "Connect Hugging Face in Settings → My GPU → Connections.", "not_connected");
	if (fn === "start") {
		const [kind, params] = data;
		if (typeof kind !== "string" || !KINDS.has(kind) || !params || typeof params !== "object") {
			return refuse(400, "start takes [kind, settings], kind image, edit, video, talk, interview, upscale, room, object_bake, product_mesh or voice.");
		}
		// Storage before generation (ensureStudioBucket): a workflow job keeps nothing in a bucket.
		if (!workflow) {
			try {
				await ensureStudioBucket(userId, connection);
			} catch (err) {
				if (err instanceof HfStudioCallError) return refuse(err.status, err.message, err.code);
				throw err;
			}
		}
		const signed = await withSignedInputs(userId, params as Record<string, unknown>);
		if (!signed) return refuse(400, "A picture in the settings is not one of your uploads.");
		data = [kind, withKeepCopy(signed, connection.bucket)];
	} else if (data.length !== 1 || typeof data[0] !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(data[0])) {
		return refuse(400, `${fn} takes [job id].`);
	}

	let sent: { answerUrl: string; eventId: string };
	try {
		sent = await sendStudioCall(connection.token, fn, data);
	} catch (err) {
		if (err instanceof HfStudioCallError) return refuse(err.status, err.message, err.code);
		throw err;
	}
	if (fn === "start" && connection.shared) await recordSharedKeyUse(getServiceSupabase(), userId, "huggingface", "generate", String(data[0]));
	const keepCopy = fn === "start" ? connection.bucket : null;
	return Response.json(
		{ ...sent, ...(keepCopy ? { keepCopy } : {}), ...(workflow?.account ? { account: workflow.account } : {}) },
		{ headers: NO_STORE },
	);
}
