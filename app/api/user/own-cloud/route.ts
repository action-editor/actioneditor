import { cookies } from "@/src/web/request";
import { hfStudioConnection } from "@/lib/compute/hf-studio-call";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	listOwnCloudConnections,
	loadOwnCloudMachine,
	ownCloudRunpodEnv,
	ownCloudRunpodImage,
	sealOwnCloudSecret,
	stopOwnCloud,
	terminateOwnCloud,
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
 * PUT    { host: "runpod", apiKey, gpu, idleMinutes? }   creates the pod with the user's key
 *        { host: "hf_space", spaceUrl }
 *        { host: "modal", wakeUrl, wakeSecret }
 * POST   { host, action: "wake" | "stop" }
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
				hfSpaceUrl: process.env.OWN_CLOUD_HF_SPACE_URL || null,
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
			const apiKey = String(body.apiKey ?? "").trim();
			if (apiKey.length < 20) return bad("Paste your RunPod API key.");
			const gpu = isRunpodGpuChoice(body.gpu) ? body.gpu : RUNPOD_GPU_CHOICES[0].id;
			const idle = idleMinutes(body.idleMinutes);
			const controlToken = await upsertOwnCloudWorker(supabase, { userId, host, instanceId });
			if (!controlToken) return bad("Could not prepare your machine. Try again.", 500);
			const client = new RunpodClient(apiKey);
			const existing = (await listOwnCloudConnections(supabase, userId)).find((c) => c.host === "runpod");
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
