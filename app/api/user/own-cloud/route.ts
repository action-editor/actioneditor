import { cookies } from "@/src/web/request";
import { getComputeSecrets } from "@/lib/compute/store";
import { hfStudioConnection } from "@/lib/compute/hf-studio-call";
import { createWorkerSpace, hfAccountOf } from "@/lib/compute/hf-worker-space";
import { personSessionRefusal } from "@/lib/auth/person-session";
import { generateApiKey } from "@/lib/mcp/api-key";
import { EDITOR_SPACE_TO_DUPLICATE } from "@/lib/node-link/browser-spaces";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	listOwnCloudConnections,
	loadOwnCloudMachine,
	ownCloudSecretOf,
	ownCloudRunpodEnv,
	ownCloudAppBaseUrl,
	ownCloudRunpodImage,
	sealOwnCloudSecret,
	stopOwnCloud,
	terminateOwnCloud,
	noMachinesYet,
	upsertOwnCloudWorker,
	wakeOwnCloud,
} from "@/lib/fleet/own-cloud";
import {
	isOwnCloudHost,
	type OwnCloudHost,
	ownCloudInstanceId,
	ownCloudMachineUp,
} from "@/lib/fleet/own-cloud-hosts";
import { isRunpodGpuChoice, RUNPOD_GPU_CHOICES, RunpodClient, RunpodError } from "@/lib/fleet/providers/runpod";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Settings → Your own cloud machine (lib/fleet/own-cloud.ts).
 *
 * GET    → { connections: [... { rooms: "linked" | "blender" | null }], setup: { runpodReferralUrl, hfSpaceUrl, modalAppUrl, gpus } }
 * PUT    { host: "runpod", gpu, idleMinutes? }   creates the pod with the RunPod key saved in Settings → Keys
 *        { host: "hf_space", spaceUrl }
 *        { host: "modal", wakeUrl, wakeSecret }
 * POST   { host, action: "wake" | "stop" }
 *        { host: "hf_space", action: "create" }   "Set up my Space": copies our worker Space into the
 *        account's own Hugging Face account with its Hugging Face sign-in (lib/compute/hf-worker-space.ts),
 *        with a new Action Editor key as its secret, and saves its address → { ok, spaceId, spaceUrl }.
 *        409 { code: "not_connected" | "needs_scope" | "needs_pro" | … } with the words to show.
 *        { host: "hf_space", action: "key" }   a new key named for the Space, for a tab that makes the
 *        Space itself with a sign-in kept in that browser → { key, keyId, appUrl }
 * DELETE ?host=…   RunPod: the pod is terminated (no more storage charges)
 *
 * Session cookie only; secrets are stored encrypted and never returned.
 */

const NO_STORE = { "Cache-Control": "no-store" };

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function bad(error: string, status = 400) {
	return Response.json({ error }, { status, headers: NO_STORE });
}

function httpsUrl(raw: unknown, hosts: RegExp): string | null {
	try {
		const u = new URL(String(raw ?? "").trim());
		if (u.protocol !== "https:" || !hosts.test(u.hostname)) return null;
		return u.toString().replace(/\/$/, "");
	} catch {
		return null;
	}
}

function idleMinutes(raw: unknown): number {
	const n = Math.round(Number(raw));
	return Number.isFinite(n) ? Math.min(240, Math.max(5, n)) : 15;
}

export async function GET() {
	const userId = await sessionUser();
	if (!userId) return bad("Unauthorized", 401);
	const supabase = getServiceSupabase();
	const now = Date.now();
	const conns = await listOwnCloudConnections(supabase, userId);
	// Which machines run Blender (a Docker Space built after studio-space-blender.md stage 4), and
	// whether the account's Hugging Face sign-in can fix their rooms' wall photos on the studio Space.
	const { data: blenderRows } = conns.length
		? await supabase
				.from("machine_capabilities")
				.select("instance_id")
				.in(
					"instance_id",
					conns.map((c) => c.instanceId),
				)
				.eq("feature", "comfy_set_cuboid")
				.eq("status", "pass")
		: { data: [] };
	const withBlender = new Set((blenderRows ?? []).map((r) => String(r.instance_id)));
	const studioLinked = withBlender.size > 0 ? Boolean(await hfStudioConnection(userId).catch(() => null)) : false;
	const connections = await Promise.all(
		conns.map(async (c) => {
			const m = await loadOwnCloudMachine(supabase, c.instanceId);
			return {
				host: c.host,
				instanceId: c.instanceId,
				gpu: c.gpu,
				wakeUrl: c.host === "hf_space" ? c.wakeUrl : c.wakeUrl ? "set" : null,
				idleMinutes: c.idleMinutes,
				enabled: c.enabled,
				state: m && ownCloudMachineUp(m, now) ? "ready" : c.lastWakeAt && now - c.lastWakeAt < 10 * 60_000 ? "starting" : "asleep",
				tier: m?.llmTier ?? null,
				lastError: c.lastError,
				// "linked": Blender here, wall photos on the studio Space; "blender": no Hugging Face sign-in yet.
				rooms: withBlender.has(c.instanceId) ? (studioLinked ? "linked" : "blender") : null,
			};
		}),
	);
	return Response.json(
		{
			connections,
			setup: {
				runpodReferralUrl: process.env.RUNPOD_REFERRAL_URL || "https://runpod.io",
				hfSpaceUrl: process.env.OWN_CLOUD_HF_SPACE_URL || EDITOR_SPACE_TO_DUPLICATE,
				modalAppUrl: process.env.OWN_CLOUD_MODAL_APP_URL || null,
				gpus: RUNPOD_GPU_CHOICES,
			},
		},
		{ headers: NO_STORE },
	);
}

async function saveConnection(
	userId: string,
	host: OwnCloudHost,
	fields: Record<string, unknown>,
): Promise<void> {
	const supabase = getServiceSupabase();
	const now = new Date().toISOString();
	const { error } = await supabase.from("own_cloud_connections").upsert(
		{
			user_id: userId,
			host,
			instance_id: ownCloudInstanceId(host, userId),
			enabled: true,
			last_error: null,
			updated_at: now,
			...fields,
		},
		{ onConflict: "user_id,host" },
	);
	if (error) throw new Error(error.message);
}

export async function PUT(request: Request) {
	const userId = await sessionUser();
	if (!userId) return bad("Unauthorized", 401);
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	if (!isOwnCloudHost(body.host)) return bad("Choose RunPod, Hugging Face or Modal.");
	const host = body.host;
	const supabase = getServiceSupabase();
	const instanceId = ownCloudInstanceId(host, userId);

	try {
		if (host === "runpod") {
			const existing = (await listOwnCloudConnections(supabase, userId)).find((c) => c.host === "runpod");
			// The key saved in Settings → Keys; else the one the machine being replaced was made with.
			const saved = (await getComputeSecrets(supabase, userId, "runpod"))?.secrets.apiKey;
			const apiKey = (saved || (existing ? ownCloudSecretOf(existing) : null) || "").trim();
			if (apiKey.length < 20) return bad("Add your RunPod key in Settings → Keys first.");
			// Before anything is changed: the machine they have now is deleted for the new one.
			const wait = noMachinesYet();
			if (wait) return bad(wait, 500);
			const gpu = isRunpodGpuChoice(body.gpu) ? body.gpu : RUNPOD_GPU_CHOICES[0].id;
			const idle = idleMinutes(body.idleMinutes);
			const controlToken = await upsertOwnCloudWorker(supabase, { userId, host, instanceId });
			if (!controlToken) return bad("Could not prepare your machine. Try again.", 500);
			const client = new RunpodClient(apiKey);
			if (existing?.podId) {
				// Old pod: delete it with the key it was made with, if that still works.
				await terminateOwnCloud(existing).catch(() => {});
			}
			const pod = await client.createPod({
				name: "action-editor",
				image: ownCloudRunpodImage(),
				gpuId: gpu,
				env: ownCloudRunpodEnv({ instanceId, controlToken, idleMinutes: idle }),
			});
			await saveConnection(userId, host, {
				pod_id: pod.id,
				gpu,
				idle_minutes: idle,
				secret_ciphertext: sealOwnCloudSecret(userId, host, apiKey),
				last_wake_at: new Date().toISOString(),
			});
			return Response.json({ ok: true, podId: pod.id }, { headers: NO_STORE });
		}
		if (host === "hf_space") {
			const spaceUrl = httpsUrl(body.spaceUrl, /(^|\.)hf\.space$|^huggingface\.co$/);
			if (!spaceUrl) return bad("Paste your Space address (https://<name>.hf.space).");
			await saveConnection(userId, host, { wake_url: spaceUrl });
			return Response.json({ ok: true }, { headers: NO_STORE });
		}
		const wakeUrl = httpsUrl(body.wakeUrl, /\.modal\.run$/);
		const secret = String(body.wakeSecret ?? "").trim();
		if (!wakeUrl) return bad("Paste the wake address modal deploy printed (https://….modal.run).");
		if (secret.length < 16) return bad("Paste the wake secret you set in Modal.");
		await saveConnection(userId, host, {
			wake_url: wakeUrl,
			secret_ciphertext: sealOwnCloudSecret(userId, host, secret),
			gpu: typeof body.gpu === "string" && body.gpu.trim() ? body.gpu.trim().slice(0, 20) : null,
		});
		return Response.json({ ok: true }, { headers: NO_STORE });
	} catch (e) {
		if (e instanceof RunpodError) return bad(e.message, e.status === 401 || e.status === 403 ? 400 : 502);
		console.error("[own-cloud] connect failed:", e);
		return bad("Could not connect that machine. Try again.", 500);
	}
}

export async function POST(request: Request) {
	const userId = await sessionUser();
	if (!userId) return bad("Unauthorized", 401);
	const body = ((await request.json().catch(() => null)) ?? {}) as { host?: unknown; action?: unknown };
	if (!isOwnCloudHost(body.host)) return bad("Choose RunPod, Hugging Face or Modal.");
	const supabase = getServiceSupabase();
	if (body.host === "hf_space" && (body.action === "key" || body.action === "create")) {
		// A box's session never makes keys (as for /api/api-keys).
		const refused = await personSessionRefusal((await cookies()).get(SESSION_COOKIE)?.value);
		if (refused) return refused;
	}
	if (body.host === "hf_space" && body.action === "key") {
		let appUrl: string;
		try {
			appUrl = ownCloudAppBaseUrl();
		} catch (e) {
			return bad(e instanceof Error ? e.message : "This site has no public address set.", 500);
		}
		const made = await newSpaceKey(userId);
		return made ? Response.json({ key: made.key, keyId: made.id, appUrl }, { headers: NO_STORE }) : bad("Could not make an API key. Try again.", 500);
	}
	if (body.host === "hf_space" && body.action === "create") return createSpace(userId);
	const conn = (await listOwnCloudConnections(supabase, userId)).find((c) => c.host === body.host);
	if (!conn) return bad("That machine is not connected.", 404);
	if (body.action === "stop") {
		try {
			await stopOwnCloud(conn);
		} catch (e) {
			return bad(e instanceof Error ? e.message : "Stop failed.", 502);
		}
		return Response.json({ ok: true }, { headers: NO_STORE });
	}
	if (body.action !== "wake") return bad("action must be wake or stop.");
	const woke = await wakeOwnCloud(supabase, { ...conn, lastWakeAt: null });
	return woke.error ? bad(woke.error, 502) : Response.json({ ok: true }, { headers: NO_STORE });
}

/** An Action Editor key for one Space: the raw key comes back once, as for Settings → Connect AI apps. */
async function newSpaceKey(userId: string): Promise<{ key: string; id: string } | null> {
	const { key, hash, prefix } = generateApiKey();
	const { data, error } = await getServiceSupabase()
		.from("api_keys")
		.insert({ user_id: userId, name: "Hugging Face Space", key_hash: hash, key_prefix: prefix })
		.select("id")
		.single();
	return error || !data ? null : { key, id: String(data.id) };
}

async function createSpace(userId: string): Promise<Response> {
	const refuse = (code: string, error: string) => Response.json({ code, error }, { status: 409, headers: NO_STORE });
	const connection = await hfStudioConnection(userId).catch(() => null);
	if (!connection) return refuse("not_connected", "Connect Hugging Face first.");
	const account = await hfAccountOf(connection.token);
	if (!account) return refuse("needs_scope", "Hugging Face did not accept this sign-in. Connect Hugging Face again.");
	let appUrl: string;
	try {
		appUrl = ownCloudAppBaseUrl();
	} catch (e) {
		return bad(e instanceof Error ? e.message : "This site has no public address set.", 500);
	}
	const key = await newSpaceKey(userId);
	if (!key) return bad("Could not make an API key. Try again.", 500);
	const made = await createWorkerSpace({ token: connection.token, account, apiKey: key.key, appUrl });
	if (!made.ok) {
		// The key was made for this Space only: it goes with the attempt.
		await getServiceSupabase().from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", key.id).eq("user_id", userId);
		return refuse(made.reason, made.message);
	}
	try {
		await saveConnection(userId, "hf_space", { wake_url: made.spaceUrl });
	} catch (e) {
		console.error("[own-cloud] Space made but not saved:", e);
		return bad(`Your Space ${made.spaceId} was made, but saving its address failed. Paste ${made.spaceUrl} below.`, 500);
	}
	return Response.json({ ok: true, spaceId: made.spaceId, spaceUrl: made.spaceUrl }, { headers: NO_STORE });
}

export async function DELETE(request: Request) {
	const userId = await sessionUser();
	if (!userId) return bad("Unauthorized", 401);
	const host = new URL(request.url).searchParams.get("host");
	if (!isOwnCloudHost(host)) return bad("Choose RunPod, Hugging Face or Modal.");
	const supabase = getServiceSupabase();
	const conn = (await listOwnCloudConnections(supabase, userId)).find((c) => c.host === host);
	if (conn) await terminateOwnCloud(conn).catch(() => {});
	await supabase
		.from("worker_instances")
		.update({ enabled: false, updated_at: new Date().toISOString() })
		.eq("instance_id", ownCloudInstanceId(host, userId));
	await supabase.from("own_cloud_connections").delete().eq("user_id", userId).eq("host", host);
	return Response.json({ ok: true }, { headers: NO_STORE });
}
