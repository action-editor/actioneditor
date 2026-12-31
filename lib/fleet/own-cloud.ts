/**
 * A user's own cloud machine (RunPod pod, Hugging Face Space, Modal app)
 * running the browser-editor image for that user's jobs only. It is a
 * dedicated box (dedicated_user_id = owner) with provider runpod / hf_space /
 * modal, so the scheduler, claim and entitlement gate already give it only its
 * owner's work and charge no credits (lib/fleet/entitlement-gate.ts
 * boxBelongsToUser).
 *
 * What this adds: a worker job of the owner's that the machine can run is
 * held for it (pinned, `__ownCloudSince`) and the machine is woken; after
 * OWN_CLOUD_WAIT_MS with the machine still down, the cron releases the hold
 * and our cloud takes it on the usual plan rules.
 *
 * Someone with no machine of their own may instead use a Hugging Face Space its
 * owner shared with them (lib/fleet/shared-space.ts): held, woken and called the
 * same way, on the owner's Hugging Face sign-in, which never leaves the server.
 * Nothing here runs for anyone else.
 * Server only.
 */

import { ownKeyAnswersTool } from "@/lib/llm/own-keys/job-gate";
import { appOrigin, requireAppOrigin } from "@/lib/site/app-origin";
import { randomBytes } from "node:crypto";
import { isLegacyV1 } from "@/lib/credentials/legacy-v1";
import { open as openSealed, seal } from "@/lib/credentials/seal";
import { decryptMachineKey } from "@/lib/gpu/machine-connection";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import { laneForTool, runnerKindForMachine, runnerKindsFor, type RunnerKind } from "@/lib/mcp/job-lanes";
import { isBuiltInVoiceJob } from "./browser-editor-replica";
import { EDITOR_VISION_STAMP, EDITOR_VISION_STAMP_AT } from "./editor-vision-fallback";
import { isOwnMachineJob } from "./own-machine-index";
import { isOwnMachineLanguageJob } from "./own-machine-language";
import { isOwnMachineStudioJob } from "./own-machine-studio";
import { hasWorkflowMachineArg } from "./workflow-stamp";
import type { getServiceSupabase } from "@/lib/supabase/service";
import {
	holdArgs,
	isOwnCloudHost,
	OWN_CLOUD_HOSTS,
	OWN_CLOUD_UNCLAIMED_MS,
	OWN_CLOUD_WAIT_ARG,
	OWN_CLOUD_WAKE_EVERY_MS,
	ownCloudControlBase,
	ownCloudHoldExpired,
	ownCloudHoldUnclaimed,
	ownCloudMachineUp,
	type OwnCloudHost,
	type OwnCloudTarget,
	releaseHold,
	shouldHoldForOwnCloud,
	spaceAddress,
} from "./own-cloud-hosts";
import { RunpodClient, runpodNeedsStart } from "./providers/runpod";
import { DEFAULT_REGISTRY_OWNER } from "./clore-image";
import { buildCreateOrderEnv, parseFleetEnv } from "./env";
import { familyImageRef } from "./image-family";
import { recordSharedKeyUse } from "@/lib/keys/shares";
import { machineMayServeUser } from "./machine-owner";
import { asMachine } from "./registry";
import { borrowedSpaceOwner, withSpaceBorrowers } from "./shared-space";
import { isSaladTranscribeTool } from "./transcribe-replica";
import type { MachineView } from "./types";
import { publicFetch } from "@/lib/util/url-bytes";
import { SPACE_PASS_SECONDS, spacePass, wakeSleepingSpace } from "@/lib/compute/hf-worker-space";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

export interface OwnCloudConnection {
	userId: string;
	host: OwnCloudHost;
	instanceId: string;
	podId: string | null;
	gpu: string | null;
	wakeUrl: string | null;
	secretCiphertext: string | null;
	idleMinutes: number;
	enabled: boolean;
	lastWakeAt: number | null;
	lastError: string | null;
}

function asConnection(row: Record<string, unknown>): OwnCloudConnection | null {
	if (!isOwnCloudHost(row.host)) return null;
	const wake = row.last_wake_at ? Date.parse(String(row.last_wake_at)) : Number.NaN;
	return {
		userId: String(row.user_id),
		host: row.host,
		instanceId: String(row.instance_id),
		podId: (row.pod_id as string | null) ?? null,
		gpu: (row.gpu as string | null) ?? null,
		wakeUrl: (row.wake_url as string | null) ?? null,
		secretCiphertext: (row.secret_ciphertext as string | null) ?? null,
		idleMinutes: Number(row.idle_minutes) || 15,
		enabled: row.enabled !== false,
		lastWakeAt: Number.isFinite(wake) ? wake : null,
		lastError: (row.last_error as string | null) ?? null,
	};
}

export async function listOwnCloudConnections(
	supabase: ServiceClient,
	userId: string,
): Promise<OwnCloudConnection[]> {
	const { data } = await supabase.from("own_cloud_connections").select("*").eq("user_id", userId);
	return (data ?? []).map((r) => asConnection(r)).filter((c): c is OwnCloudConnection => c != null);
}

/**
 * The machines this person's work may run on: their own, else the Space shared with them that they
 * chose (its connection names the owner, `userId`). Settings lists listOwnCloudConnections only.
 */
export async function usableCloudConnections(supabase: ServiceClient, userId: string): Promise<OwnCloudConnection[]> {
	const own = (await listOwnCloudConnections(supabase, userId)).filter((c) => c.enabled);
	if (own.length > 0) return own;
	const ownerId = await borrowedSpaceOwner(supabase, userId);
	if (!ownerId) return [];
	return (await listOwnCloudConnections(supabase, ownerId)).filter((c) => c.enabled && c.host === "hf_space");
}

export async function loadOwnCloudMachine(
	supabase: ServiceClient,
	instanceId: string,
): Promise<MachineView | null> {
	const { data } = await supabase
		.from("worker_instances")
		.select("*")
		.eq("instance_id", instanceId)
		.maybeSingle();
	return data ? (await withSpaceBorrowers(supabase, [asMachine(data, {})]))[0] : null;
}

/**
 * The kind of runner the machine claims as. Before its first heartbeat the
 * tier is unknown: a RunPod GPU is taken as a full editor, a Space or Modal
 * app (CPU unless the user chose otherwise) as the light one.
 */
export function ownCloudRunnerKind(conn: OwnCloudConnection, machine: MachineView | null): RunnerKind {
	if (machine?.llmTier) {
		const kind = runnerKindForMachine(machine);
		if (kind) return kind;
	}
	if (conn.host === "runpod" || (conn.host === "modal" && conn.gpu)) return "box_chrome";
	return "box_chrome_light";
}

/** Order: a machine that is up, then RunPod (GPU), then the rest. `only` leaves one machine to pick. */
async function pickConnection(
	supabase: ServiceClient,
	userId: string,
	now: number,
	only?: string | null,
): Promise<{ conn: OwnCloudConnection; machine: MachineView | null } | null> {
	const conns = (await usableCloudConnections(supabase, userId)).filter((c) => !only || c.instanceId === only);
	if (conns.length === 0) return null;
	const withMachines = await Promise.all(
		conns.map(async (conn) => ({ conn, machine: await loadOwnCloudMachine(supabase, conn.instanceId) })),
	);
	withMachines.sort((a, b) => {
		const up = Number(Boolean(b.machine && ownCloudMachineUp(b.machine, now))) -
			Number(Boolean(a.machine && ownCloudMachineUp(a.machine, now)));
		if (up !== 0) return up;
		return OWN_CLOUD_HOSTS.indexOf(a.conn.host) - OWN_CLOUD_HOSTS.indexOf(b.conn.host);
	});
	return withMachines[0] ?? null;
}

/**
 * Called when the relay hands a job to the worker with no box chosen. If the
 * user has an own cloud machine that can run it, returns the args holding it
 * for that machine and wakes the machine; otherwise null (nothing changes).
 * `on`: hold it for this machine of theirs or none (the one their last job ran on).
 */
export async function holdForOwnCloud(
	supabase: ServiceClient,
	opts: { userId: string; tool: string; args: Record<string, unknown>; on?: string | null },
	now = Date.now(),
): Promise<{ args: Record<string, unknown>; host: OwnCloudHost; up: boolean; kind: RunnerKind; borrowed: boolean } | null> {
	// A HighLevel workflow's job runs on the machines its stamp names only, never the linked
	// person's: the stamp refuses this machine, and a pin here would keep the job from the pool it
	// names. Not held on a first try, a retry or a put-back.
	if (hasWorkflowMachineArg(opts.args) || hasWorkflowKeyArg(opts.args)) return null;
	const picked = await pickConnection(supabase, opts.userId, now, opts.on);
	if (!picked) return null;
	const kind = ownCloudRunnerKind(picked.conn, picked.machine);
	// Clip ideas or social copy on the person's own key need only an editor page: the key answers
	// through a one-job pass, so a CPU Space's light tier runs them too (scheduler.ts). The Space
	// is the person's own: it takes nobody else's jobs.
	const keyedPage =
		(opts.tool === "clip_generate_ideas" || opts.tool === "generate_social_meta") &&
		(kind === "box_chrome" || kind === "box_chrome_light") &&
		// Sent here to answer with the page's own model (own-machine-language.ts).
		(isOwnMachineLanguageJob(opts.tool, opts.args) ||
			(kind === "box_chrome_light" && (await ownKeyAnswersTool(supabase as never, opts.userId, opts.tool))));
	// A transcript on a person's own light Space: its page loads Whisper as a tab does, so the
	// CPU tier runs it (scheduler.ts ownLightTakesTranscript), for its owner only.
	const ownTranscript = kind === "box_chrome_light" && isSaladTranscribeTool(opts.tool);
	// A built-in voice, which such a Space makes for its owner as for a HighLevel workflow.
	const ownVoice = kind === "box_chrome_light" && isBuiltInVoiceJob(opts.tool, opts.args);
	// A room or bake only for a Space that reported Blender (studio-space-blender.md stage 4); one
	// without it would hold work for minutes that it can never run.
	// The index, who-is-talking or one of the four asks sent here by name (own-machine-index.ts): any tier's page.
	const ownIndex = (kind === "box_chrome" || kind === "box_chrome_light") && isOwnMachineJob(opts.tool, opts.args);
	// A held studio job (own-machine-studio.ts): the page only sends requests, so any tier's does.
	const ownStudio = (kind === "box_chrome" || kind === "box_chrome_light") && isOwnMachineStudioJob(opts.tool, opts.args);
	const servesJob =
		keyedPage ||
		ownTranscript ||
		ownVoice ||
		ownIndex ||
		ownStudio ||
		(runnerKindsFor(opts.tool, opts.args).includes(kind) &&
			(laneForTool(opts.tool, opts.args) !== "blender" || (await ownCloudRunsBlender(supabase, opts.userId))));
	if (!shouldHoldForOwnCloud({ args: opts.args, servesJob })) return null;
	const up = Boolean(picked.machine && ownCloudMachineUp(picked.machine, now));
	if (!up) void wakeOwnCloud(supabase, picked.conn, now).catch(() => {});
	const held = holdArgs(opts.args, picked.conn.instanceId, now);
	// The machine's page claims a vision job only when it is stamped for that machine.
	if (ownIndex) Object.assign(held, { [EDITOR_VISION_STAMP]: picked.conn.instanceId, [EDITOR_VISION_STAMP_AT]: now });
	const borrowed = picked.conn.userId !== opts.userId;
	if (borrowed) await recordSharedKeyUse(supabase, opts.userId, "huggingface", "space", opts.tool);
	return { args: held, host: picked.conn.host, up, kind, borrowed };
}

/**
 * Asks the person's own cloud machine to start when it is down (at most once a minute,
 * wakeOwnCloud): for work already pinned to it, such as an editor session that lives there.
 * False when they have none or it is up.
 */
export async function wakeOwnCloudOf(supabase: ServiceClient, userId: string, now = Date.now()): Promise<boolean> {
	const picked = await pickConnection(supabase, userId, now);
	if (!picked || (picked.machine && ownCloudMachineUp(picked.machine, now))) return false;
	return (await wakeOwnCloud(supabase, picked.conn, now)).woke;
}

/** Passes to private Spaces, kept by person and address while they last. */
const passes = new Map<string, { pass: string; until: number }>();

/** What gets a call past Hugging Face to a private Space. `who`: whose sign-in it is made with, a person or a HighLevel workflow's machine. */
export async function spacePassFor(who: string, url: string, now: number, hfSignIn: (who: string, spaceUrl?: string | null) => Promise<string | null>): Promise<string | null> {
	const key = `${who} ${url}`;
	const kept = passes.get(key);
	if (kept && kept.until > now) return kept.pass;
	const token = await hfSignIn(who, url).catch(() => null);
	const pass = token ? await spacePass(token, url).catch(() => null) : null;
	for (const [k, old] of passes) if (old.until <= now) passes.delete(k);
	// Asked again a few minutes early: a call may run for two.
	if (pass) passes.set(key, { pass, until: now + (SPACE_PASS_SECONDS - 5 * 60) * 1000 });
	return pass;
}

/**
 * The user's own machines the app can call directly (a Space's /control
 * routes), up now, with what a call to them has to carry. Empty for everyone else.
 * `only`: this one machine, whether it is up or not.
 */
export async function ownCloudControlTargets(
	supabase: ServiceClient,
	userId: string,
	now = Date.now(),
	/** The owner's Hugging Face sign-in kept on the account (default: hfSpaceSignIn). */
	hfSignIn: (userId: string, spaceUrl?: string | null) => Promise<string | null> = accountHfSignIn,
	only?: string,
): Promise<OwnCloudTarget[]> {
	const out: OwnCloudTarget[] = [];
	for (const conn of await usableCloudConnections(supabase, userId)) {
		const url = ownCloudControlBase(conn);
		if (!url || (only && conn.instanceId !== only)) continue;
		const machine = await loadOwnCloudMachine(supabase, conn.instanceId);
		if (!machine?.controlToken || !machineMayServeUser(machine, userId, { pinnedHere: true })) continue;
		if (!only && !ownCloudMachineUp(machine, now)) continue;
		out.push({ instanceId: conn.instanceId, url, token: machine.controlToken, pass: await spacePassFor(conn.userId, url, now, hfSignIn) });
	}
	return out;
}

/** Said when the machine a call needs was asleep: the call that found it so asked it to start. */
export const OWN_MACHINE_STARTING = "Your own cloud machine was asleep and is starting now. Try again in a minute or two.";

/**
 * For a call that found none of the person's machines up (ownCloudControlTargets): asks the one the
 * app can call to start, and gives the sentence to show. Null when they have no such machine, or it
 * is up after all.
 */
export async function startOwnCloudControl(
	supabase: ServiceClient,
	userId: string,
	now = Date.now(),
	hfSignIn: (userId: string, spaceUrl?: string | null) => Promise<string | null> = accountHfSignIn,
): Promise<string | null> {
	for (const conn of await usableCloudConnections(supabase, userId)) {
		if (!ownCloudControlBase(conn)) continue;
		const machine = await loadOwnCloudMachine(supabase, conn.instanceId);
		if (machine && ownCloudMachineUp(machine, now)) return null;
		const { woke, error } = await wakeOwnCloud(supabase, conn, now, fetch, hfSignIn);
		// Asked less than a minute ago already: what that ask found still stands.
		const failed = error ?? (woke ? null : conn.lastError);
		return failed ? `Your own cloud machine is asleep and could not be started: ${failed}` : OWN_MACHINE_STARTING;
	}
	return null;
}

/**
 * The user has an own cloud machine that reported Blender (`comfy_set_cuboid`, a Docker Space built
 * after studio-space-blender.md stage 4), even while it sleeps: their rooms and bakes go there first
 * (D3), held for it and the machine woken (holdForOwnCloud).
 */
export async function ownCloudRunsBlender(supabase: ServiceClient, userId: string): Promise<boolean> {
	const ids = (await usableCloudConnections(supabase, userId)).map((c) => c.instanceId);
	if (ids.length === 0) return false;
	const { data } = await supabase
		.from("machine_capabilities")
		.select("instance_id")
		.in("instance_id", ids)
		.eq("feature", "comfy_set_cuboid")
		.eq("status", "pass")
		.limit(1);
	return (data ?? []).length > 0;
}

/** The user has a machine that counts as theirs even while it sleeps, or a Space shared with them. */
export async function hasOwnCloud(supabase: ServiceClient, userId: string): Promise<boolean> {
	return (await usableCloudConnections(supabase, userId)).length > 0;
}

async function recordWake(
	supabase: ServiceClient,
	conn: OwnCloudConnection,
	at: number,
	error: string | null,
): Promise<void> {
	await supabase
		.from("own_cloud_connections")
		.update({ last_wake_at: new Date(at).toISOString(), last_error: error, updated_at: new Date(at).toISOString() })
		.eq("user_id", conn.userId)
		.eq("host", conn.host);
}

/** lib/credentials/seal.ts purpose of the own_cloud_connections secret (RunPod key, Modal wake secret). */
const OWN_CLOUD_SECRET_PURPOSE = "own-cloud-secret";

/** The row a secret is bound to: `<userId>:<host>`, what makes an own_cloud_connections row unique. */
export function ownCloudSecretAad(userId: string, host: OwnCloudHost): string {
	return `${userId}:${host}`;
}

/** Seal a connection's secret for its row (`v2.`). Throws CredentialsKeyMissing with no secret set. */
export function sealOwnCloudSecret(
	userId: string,
	host: OwnCloudHost,
	plain: string,
	env: Record<string, string | undefined> = process.env,
): string {
	return seal(OWN_CLOUD_SECRET_PURPOSE, ownCloudSecretAad(userId, host), plain, env);
}

/**
 * Open a connection's secret: a `v2.` value only on its own row; an older unbound `v1.`
 * value (lib/gpu/machine-connection.ts's key) as before, until the row is next saved.
 */
export function openOwnCloudSecret(
	userId: string,
	host: OwnCloudHost,
	stored: string,
	env: Record<string, string | undefined> = process.env,
): string {
	if (isLegacyV1(stored)) return decryptMachineKey(stored, env.GHL_SHARED_SECRET);
	return openSealed(OWN_CLOUD_SECRET_PURPOSE, ownCloudSecretAad(userId, host), stored, env);
}

/** The key or wake secret a machine was connected with, or null when there is none or it cannot be read here. */
export function ownCloudSecretOf(conn: OwnCloudConnection): string | null {
	if (!conn.secretCiphertext) return null;
	try {
		return openOwnCloudSecret(conn.userId, conn.host, conn.secretCiphertext);
	} catch {
		return null;
	}
}

/**
 * One request to a wake address. The address is the person's own (their Space,
 * their Modal app), and what answers there is theirs to write, a redirect
 * included: it is asked only at a public address and each redirect is checked
 * before it is followed (publicFetch, lib/util/url-bytes.ts). A fetch a test
 * gives is used as it is.
 */
function wakeRequest(
	url: string,
	init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs: number },
	fetchImpl: typeof fetch,
): Promise<Response> {
	if (fetchImpl !== fetch) {
		return fetchImpl(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(init.timeoutMs) });
	}
	return publicFetch(url, init);
}

/**
 * Ask the host to start the machine. RunPod: start the stopped pod with the
 * user's key. Hugging Face: any request to a sleeping Space wakes it. Modal:
 * the app's wake endpoint spawns the worker. At most once a minute.
 */
export async function wakeOwnCloud(
	supabase: ServiceClient,
	conn: OwnCloudConnection,
	now = Date.now(),
	fetchImpl: typeof fetch = fetch,
	/** The owner's Hugging Face sign-in kept on the account, for a private Space (default: hfSpaceSignIn). */
	hfSignIn: (userId: string, spaceUrl?: string | null) => Promise<string | null> = accountHfSignIn,
): Promise<{ woke: boolean; error?: string }> {
	if (conn.lastWakeAt && now - conn.lastWakeAt < OWN_CLOUD_WAKE_EVERY_MS) return { woke: false };
	let error: string | null = null;
	try {
		if (conn.host === "runpod") {
			const key = ownCloudSecretOf(conn);
			if (!key || !conn.podId) throw new Error("Reconnect RunPod in Settings: the key or pod is missing.");
			const client = new RunpodClient(key, fetchImpl);
			const pod = await client.getPod(conn.podId);
			if (runpodNeedsStart(pod.status)) await client.action(conn.podId, "start");
			if (pod.status === "TERMINATED") throw new Error("The RunPod pod was deleted. Reconnect RunPod in Settings.");
		} else if (conn.host === "hf_space") {
			if (!conn.wakeUrl) throw new Error("Add your Space address in Settings.");
			// A visit wakes a public Space. A private one answers a visitor with no sign-in 404 and
			// sleeps on, so with the owner's Hugging Face sign-in the visit carries it (only to the
			// Space's own *.hf.space address) and a Space still asleep is restarted through the Hub.
			const token = spaceAddress(conn.wakeUrl) ? await hfSignIn(conn.userId, conn.wakeUrl).catch(() => null) : null;
			const visit = await wakeRequest(
				conn.wakeUrl,
				{ method: "GET", timeoutMs: 15_000, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) },
				fetchImpl,
			).catch(() => null);
			await visit?.body?.cancel().catch(() => {});
			if (token) {
				let answer = "";
				const woke = await wakeSleepingSpace(token, conn.wakeUrl, fetchImpl, (said) => {
					answer = said;
				});
				if (woke === "paused") throw new Error("Your Space is paused on Hugging Face. Restart it there to use it.");
				if (woke === "not_found") {
					throw new Error(
						"Your Hugging Face sign-in can't see this Space, so it can't wake it. In Settings → My GPU, press Let Action Editor wake my private Space, or check the Space address.",
					);
				}
				if (woke === "refused") {
					throw new Error(
						`Hugging Face did not let this sign-in restart your Space${answer ? ` (it answered ${answer})` : ""}. In Settings → My GPU, press Let Action Editor wake my private Space.`,
					);
				}
			} else if (visit?.status === 404) {
				throw new Error("Your Space is private, so it can be woken only with your Hugging Face sign-in. Connect Hugging Face in Settings → My GPU.");
			}
		} else {
			const secret = ownCloudSecretOf(conn);
			if (!conn.wakeUrl || !secret) throw new Error("Add your Modal wake address in Settings.");
			const res = await wakeRequest(
				conn.wakeUrl,
				{
					method: "POST",
					headers: { "content-type": "application/json", "x-wake-secret": secret },
					body: JSON.stringify({ instanceId: conn.instanceId }),
					timeoutMs: 20_000,
				},
				fetchImpl,
			);
			await res.body?.cancel().catch(() => {});
			if (!res.ok) throw new Error(`Modal wake answered ${res.status}.`);
		}
	} catch (e) {
		error = e instanceof Error ? e.message.slice(0, 300) : "Wake failed.";
	}
	await recordWake(supabase, conn, now, error);
	return error ? { woke: false, error } : { woke: true };
}

/** The owner's Hugging Face sign-in for this Space (they may keep several: the one of the account it is in), or null. */
async function accountHfSignIn(userId: string, spaceUrl?: string | null): Promise<string | null> {
	const { hfSpaceSignIn } = await import("@/lib/compute/hf-studio-call");
	return hfSpaceSignIn(userId, spaceUrl ?? null);
}

/** Stop a RunPod pod (the box asks when idle; Disconnect asks too). Others stop themselves. */
export async function stopOwnCloud(conn: OwnCloudConnection, fetchImpl: typeof fetch = fetch): Promise<void> {
	if (conn.host !== "runpod" || !conn.podId) return;
	const key = ownCloudSecretOf(conn);
	if (!key) return;
	await new RunpodClient(key, fetchImpl).action(conn.podId, "stop");
}

/**
 * Create or refresh the worker row of a user's own cloud machine: provider =
 * host, family browser-editor, dedicated to the user. Returns its control
 * token (the box's only credential, lib/fleet/worker-auth.ts).
 */
export async function upsertOwnCloudWorker(
	supabase: ServiceClient,
	opts: { userId: string; host: OwnCloudHost; instanceId: string },
): Promise<string | null> {
	const now = new Date().toISOString();
	const { data: existing } = await supabase
		.from("worker_instances")
		.select("instance_id, control_token")
		.eq("instance_id", opts.instanceId)
		.maybeSingle();
	if (existing?.control_token) {
		await supabase
			.from("worker_instances")
			.update({ provider: opts.host, dedicated_user_id: opts.userId, enabled: true, updated_at: now })
			.eq("instance_id", opts.instanceId);
		return existing.control_token as string;
	}
	const controlToken = randomBytes(24).toString("base64url");
	const row = {
		instance_id: opts.instanceId,
		provider: opts.host,
		status: "provisioning",
		enabled: true,
		control_token: controlToken,
		max_contexts: 1,
		image_family: "browser-editor",
		dedicated_user_id: opts.userId,
		dedicated_at: now,
		last_seen_at: "1970-01-01T00:00:00Z",
	};
	const { error } = existing
		? await supabase.from("worker_instances").update(row).eq("instance_id", opts.instanceId)
		: await supabase.from("worker_instances").insert(row);
	return error ? null : controlToken;
}

/**
 * How the address a machine calls is looked up: one a machine far away can open, and signs in to. Never one that
 * only a request named (lib/site/app-origin.ts), since a machine may be made while somebody else's request is answered.
 */
const MACHINE_ADDRESS = { worker: true, httpsOnly: true, forOthers: true } as const;

/** What a site needs before a machine can work for it: an https address the machine calls, and the secret it is signed in with. */
export type MachineSetting = "PUBLIC_APP_URL" | "WORKER_TOKEN_SECRET";

/**
 * Which of them this site does not have. Without them a machine would be paid for and do nothing, so until
 * they are set none is rented, no key that is only for one is saved, and a step that needs one is answered
 * at once. `env`: only these variables count; without it also the address saved in /admin → Site.
 */
export function missingForMachines(env?: Record<string, string | undefined>): MachineSetting[] {
	const missing: MachineSetting[] = [];
	if (!appOrigin({ env, ...MACHINE_ADDRESS })) missing.push("PUBLIC_APP_URL");
	if (!(env ?? process.env).WORKER_TOKEN_SECRET) missing.push("WORKER_TOKEN_SECRET");
	return missing;
}

const MACHINE_SETTING_IS: Readonly<Record<MachineSetting, string>> = {
	PUBLIC_APP_URL: "PUBLIC_APP_URL (the site's public https address)",
	WORKER_TOKEN_SECRET: "WORKER_TOKEN_SECRET (a long random string)",
};

/** The same as a sentence, for whoever wants to connect or use a machine here: they may not be the site's owner. Null when nothing is missing. */
export function noMachinesYet(): string | null {
	const missing = missingForMachines();
	return missing.length > 0 ? `No machine can work for this site until its owner sets ${missing.map((name) => MACHINE_SETTING_IS[name]).join(" and ")}.` : null;
}

/**
 * The https origin boxes call with their control token. Throws when this site has none set: the token is
 * never handed to a guessed host. All that a machine which is there already, and links, has to be told.
 */
export function machineAppBaseUrl(env?: Record<string, string | undefined>): string {
	return requireAppOrigin({ env, ...MACHINE_ADDRESS }, "Your own cloud machine");
}

/** The same for a machine that is to be made or rented: it throws while anything is missing (missingForMachines). */
export function ownCloudAppBaseUrl(env?: Record<string, string | undefined>): string {
	const origin = machineAppBaseUrl(env);
	if (missingForMachines(env).length > 0) throw new Error("Set WORKER_TOKEN_SECRET on this site to a long random string: your own cloud machines are signed in with it.");
	return origin;
}

/**
 * The newest write to any job the machine holds or held within the unclaimed
 * window (a running job's check-in, a finished job's result), epoch ms; null
 * for none. A failed read counts as activity now, so nothing is given back on it.
 */
/**
 * Take the hold off a job that is still pending. False when the job was
 * claimed between the sweep's read and this write: nothing was given back, so
 * it is neither counted nor logged as such.
 */
async function giveBack(supabase: ServiceClient, id: unknown, args: Record<string, unknown>, now: number): Promise<boolean> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.update({ args: releaseHold(args), updated_at: new Date(now).toISOString() })
		.eq("id", id)
		.eq("status", "pending")
		.select("id");
	return !error && (data?.length ?? 0) > 0;
}

async function lastJobActivityAt(
	supabase: ServiceClient,
	userId: string,
	instanceId: string,
	now: number,
): Promise<number | null> {
	try {
		const { data, error } = await supabase
			.from("mcp_jobs")
			.select("updated_at")
			.eq("user_id", userId)
			.eq("instance_id", instanceId)
			.gte("updated_at", new Date(now - OWN_CLOUD_UNCLAIMED_MS).toISOString())
			.order("updated_at", { ascending: false })
			.limit(1);
		if (error) return now;
		const at = Date.parse(String((data?.[0] as { updated_at?: string } | undefined)?.updated_at ?? ""));
		return Number.isFinite(at) ? at : null;
	} catch {
		return now;
	}
}

/** Whether a held job waits on another live job of its owner (a prerequisite, the render lane): its turn has not come. */
async function heldBehindLiveJob(
	supabase: ServiceClient,
	row: { id: unknown; user_id: string; tool?: unknown; args: Record<string, unknown>; created_at?: unknown; updated_at?: unknown },
): Promise<boolean> {
	try {
		// Imported here: job-staleness imports this file for a retry's hold.
		const { waitingOnLiveJob } = await import("@/lib/mcp/job-staleness");
		return await waitingOnLiveJob(supabase as never, {
			id: String(row.id),
			user_id: row.user_id,
			tool: String(row.tool ?? ""),
			args: row.args,
			attempts: null,
			progress: null,
			status: "pending",
			created_at: typeof row.created_at === "string" ? row.created_at : undefined,
			updated_at: String(row.updated_at ?? row.created_at ?? ""),
		});
	} catch {
		return true;
	}
}

/**
 * Upkeep: wake machines whose held jobs still wait, and give back to our cloud
 * the jobs whose hold ran out (the plan gate then decides, as for anyone): after
 * OWN_CLOUD_WAIT_MS with the machine down, or after OWN_CLOUD_UNCLAIMED_MS with
 * it up but working on nothing.
 */
export async function sweepOwnCloudHolds(
	supabase: ServiceClient,
	now = Date.now(),
): Promise<{ held: number; released: number; woken: number }> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, created_at, updated_at")
		.eq("status", "pending")
		.not(`args->>${OWN_CLOUD_WAIT_ARG}`, "is", null)
		.limit(200);
	const rows = data ?? [];
	const activity = new Map<string, number | null>();
	let released = 0;
	let woken = 0;
	const wokenUsers = new Set<string>();
	for (const row of rows) {
		const args = (row.args ?? {}) as Record<string, unknown>;
		const userId = String(row.user_id);
		const instanceId = typeof args.__instanceId === "string" ? args.__instanceId : null;
		const machine = instanceId ? await loadOwnCloudMachine(supabase, instanceId) : null;
		const up = Boolean(machine && ownCloudMachineUp(machine, now));
		// Held for a Space that is not shared with this person any more: not for that machine.
		if (machine && !machineMayServeUser(machine, userId, { pinnedHere: true })) {
			if (await giveBack(supabase, row.id, args, now)) released++;
			continue;
		}
		if (!up && ownCloudHoldExpired(args, now)) {
			if (await giveBack(supabase, row.id, args, now)) released++;
			continue;
		}
		// Up, yet it has claimed nothing for the whole wait and this job is not
		// waiting behind another: the job would sit pending for as long as the
		// machine keeps checking in.
		if (up && instanceId && ownCloudHoldExpired(args, now, OWN_CLOUD_UNCLAIMED_MS)) {
			if (!activity.has(instanceId)) activity.set(instanceId, await lastJobActivityAt(supabase, userId, instanceId, now));
			if (
				ownCloudHoldUnclaimed(args, now, activity.get(instanceId) ?? null) &&
				!(await heldBehindLiveJob(supabase, { ...row, user_id: userId, args }))
			) {
				if (await giveBack(supabase, row.id, args, now)) {
					released++;
					console.warn(`[own-cloud] ${instanceId} is up but claimed nothing in ${Math.round(OWN_CLOUD_UNCLAIMED_MS / 60_000)} min; job ${row.id} given back`);
				}
			}
			continue;
		}
		if (!up && !wokenUsers.has(userId)) {
			wokenUsers.add(userId);
			const conn = (await usableCloudConnections(supabase, userId)).find((c) => c.instanceId === instanceId);
			if (conn && (await wakeOwnCloud(supabase, conn, now)).woke) woken++;
		}
	}
	return { held: rows.length, released, woken };
}

/** The image a RunPod pod runs: the published browser-editor image, unchanged. */
export function ownCloudRunpodImage(env: Record<string, string | undefined> = process.env): string {
	return (
		env.RUNPOD_BROWSER_EDITOR_IMAGE?.trim() ||
		familyImageRef(DEFAULT_REGISTRY_OWNER, "browser-editor")
	);
}

/**
 * The pod's env: the same box env a Clore editor order gets
 * (lib/fleet/env.ts buildCreateOrderEnv), plus stop-when-idle through
 * /api/worker/own-cloud-idle (the user's RunPod key never goes to the pod).
 */
export function ownCloudRunpodEnv(opts: {
	instanceId: string;
	controlToken: string;
	idleMinutes: number;
	env?: Record<string, string | undefined>;
}): Record<string, string> {
	const cfg = parseFleetEnv(opts.env ?? process.env);
	const base = buildCreateOrderEnv({
		instanceId: opts.instanceId,
		controlToken: opts.controlToken,
		vramGb: 24,
		cfg: { ...cfg, workerAppBaseUrl: ownCloudAppBaseUrl(opts.env), livestreamEnabled: false },
		family: "browser-editor",
	});
	return {
		...base,
		WORKER_IDLE_EXIT_MS: String(Math.max(5, opts.idleMinutes) * 60_000),
		WORKER_IDLE_EXIT_CMD:
			'curl -fsS -X POST -H "authorization: Bearer $SALAD_CONTROL_TOKEN" "$WORKER_APP_BASE_URL/api/worker/own-cloud-idle?instanceId=$WORKER_INSTANCE_ID"',
	};
}

/** Delete a RunPod pod (Disconnect, or replacing it): no more storage charges. */
export async function terminateOwnCloud(conn: OwnCloudConnection, fetchImpl: typeof fetch = fetch): Promise<void> {
	if (conn.host !== "runpod" || !conn.podId) return;
	const key = ownCloudSecretOf(conn);
	if (!key) return;
	await new RunpodClient(key, fetchImpl).action(conn.podId, "terminate");
}
