/**
 * A scope's own machines on Clore or SaladCloud for HighLevel workflows.
 * They are rented or
 * started in the agency's or location's account with its API key, and billed
 * there. Each scope keeps a pool:
 *
 * - "Keep ready" machines (default 1) stay rented: a fresh one can take an
 *   hour or two to come up, so work should not wait for one.
 * - While workflow jobs wait and every machine is busy, one more is added at a
 *   time, up to "At most" (default 2). Extras go when nothing has waited or run
 *   for 30 minutes.
 * - An optional monthly cap (USD): once this month's estimate reaches it,
 *   every machine is cancelled or stopped and waiting jobs fail saying so.
 *
 * Two pools per connection, each sized on its own (workflow-stamp.ts ids):
 * `wf-<provider>-<c|l>-<id>-editor-<suffix>` run our editor image for voice,
 * renders and transcription; `…-media-<suffix>` our ComfyUI image for AI images
 * and video (stage 4 part 2: off by default, 24 GB cards, 200 GB disk, and only
 * while that image can be pulled without our sign-in). Owned by no person, a
 * machine takes only jobs stamped for its pool, with only the settings its box
 * needs: none of our own keys go onto their machines.
 *
 * Clore: we create the order with the machine's id and control token in its
 * environment. SaladCloud: one container group in their organization whose
 * replicas link themselves with the scope's link code (POST
 * /api/worker/own-cloud-link, `host: "salad"`), each as its own machine.
 */
import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveCloreCreateImage } from "@/lib/fleet/clore-image";
import { openRowSecret, removeBackend } from "./backend-store";
import { familyRentProfile, parseFleetEnv } from "@/lib/fleet/env";
import { ownCloudAppBaseUrl } from "@/lib/fleet/own-cloud";
import { ownCloudMachineUp } from "@/lib/fleet/own-cloud-hosts";
import { CloreClient, orderPublicUrl, orderSshEndpoint } from "@/lib/fleet/providers/clore";
import { asMachine } from "@/lib/fleet/registry";
import { newControlToken, newSshPassword, pickMarketplaceOffer } from "@/lib/fleet/rent";
import {
	WORKFLOW_MACHINE_ARG,
	type WorkflowPoolFamily,
	type WorkflowPoolProvider,
	workflowPoolId,
} from "@/lib/fleet/workflow-stamp";
import { WORKFLOW_LINK_PREFIX, WORKFLOW_MODEL_SOURCE } from "./space";

const SALAD_API = "https://api.salad.com/api/public";

export const POOL_DEFAULT_KEEP = 1;
export const POOL_DEFAULT_MAX = 2;
/** AI images and video need big cards: none kept by default, one while work waits. */
export const MEDIA_DEFAULT_KEEP = 0;
export const MEDIA_DEFAULT_MAX = 1;
/** A ComfyUI box's disk, as our fleet asks of Clore (FLEET_MIN_DISK_GB); SaladCloud allows 250 GB. */
const MEDIA_DISK_GB = 200;
const POOL_LIMIT = 10;
/** A job waits this long, with every machine busy, before one more is added. */
const GROW_AFTER_MS = 10 * 60_000;
/** Extras go after this long with nothing waiting or running. */
const SHRINK_AFTER_MS = 30 * 60_000;
/** A job whose pool had nothing up for this long fails (machines can take an hour or two). */
export const POOL_JOB_WAIT_MS = 3 * 60 * 60_000;
/** A rented machine that never reported in this long is given up. */
const START_TIMEOUT_MS = 3 * 60 * 60_000;
/** After Clore refuses a rental (an empty balance, say), the pool waits this long before it asks again. */
export const RENT_RETRY_MS = 10 * 60_000;
/** A cancel the provider did not confirm is tried again this often, not on every upkeep pass. */
export const CANCEL_RETRY_MS = 5 * 60_000;

type Scope = { scope: "company" | "location"; id: string };
type FetchLike = typeof fetch;

/** The pool's settings, as kept on the connection (details). */
export interface PoolSettings {
	keep: number;
	max: number;
	/** The AI images and video pool: kept ready, and at most (0: none on this provider). */
	mediaKeep: number;
	mediaMax: number;
	/** USD a month, both pools together; null for no cap. */
	cap: number | null;
	/** SaladCloud's project for the container group. */
	project: string;
}

function int(v: unknown, fallback: number): number {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? Math.round(n) : fallback;
}

export function readPoolSettings(details: Record<string, unknown> | null | undefined): PoolSettings {
	const d = details ?? {};
	const keep = Math.min(POOL_LIMIT, Math.max(0, int(d.keep, POOL_DEFAULT_KEEP)));
	const max = Math.min(POOL_LIMIT, Math.max(keep, int(d.max, Math.max(POOL_DEFAULT_MAX, keep))));
	const capRaw = typeof d.cap === "string" || typeof d.cap === "number" ? Number(d.cap) : Number.NaN;
	const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.round(capRaw * 100) / 100 : null;
	const project = typeof d.project === "string" && /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(d.project) ? d.project : "default";
	const mediaKeep = Math.min(POOL_LIMIT, Math.max(0, int(d.mediaKeep, MEDIA_DEFAULT_KEEP)));
	const mediaMax = Math.min(POOL_LIMIT, Math.max(mediaKeep, int(d.mediaMax, Math.max(MEDIA_DEFAULT_MAX, mediaKeep))));
	return { keep, max, mediaKeep, mediaMax, cap, project };
}

/** One pool's sizes, in the shape poolTarget reads. */
export function familySettings(settings: PoolSettings, family: WorkflowPoolFamily): PoolSettings {
	return family === "media" ? { ...settings, keep: settings.mediaKeep, max: settings.mediaMax } : settings;
}

/** A details key for a pool: the editor's as it was, the media pool's prefixed (linkHash → mediaLinkHash). */
export function familyKey(family: WorkflowPoolFamily, key: string): string {
	return family === "media" ? `media${key[0].toUpperCase()}${key.slice(1)}` : key;
}

/**
 * The pool fields a person typed, checked: keep and max whole numbers 0–10 (max at least keep), the
 * cap empty or a positive amount, a SaladCloud project name. As strings, the way details are kept.
 */
export function poolSettingsInput(input: Record<string, unknown>): { details: Record<string, string> } | { error: string } {
	const has = (k: string) => input[k] !== undefined && input[k] !== null && String(input[k]).trim() !== "";
	const keep = has("keep") ? Number(input.keep) : POOL_DEFAULT_KEEP;
	const max = has("max") ? Number(input.max) : Math.max(POOL_DEFAULT_MAX, keep);
	if (!Number.isInteger(keep) || keep < 0 || keep > POOL_LIMIT) return { error: `Keep ready must be a whole number from 0 to ${POOL_LIMIT}.` };
	if (!Number.isInteger(max) || max < Math.max(1, keep) || max > POOL_LIMIT) {
		return { error: `At most must be a whole number from ${Math.max(1, keep)} to ${POOL_LIMIT}, and not below Keep ready.` };
	}
	const details: Record<string, string> = { keep: String(keep), max: String(max) };
	const mediaKeep = has("mediaKeep") ? Number(input.mediaKeep) : MEDIA_DEFAULT_KEEP;
	const mediaMax = has("mediaMax") ? Number(input.mediaMax) : Math.max(MEDIA_DEFAULT_MAX, mediaKeep);
	if (!Number.isInteger(mediaKeep) || mediaKeep < 0 || mediaKeep > POOL_LIMIT) {
		return { error: `AI images and video, Keep ready, must be a whole number from 0 to ${POOL_LIMIT}.` };
	}
	if (!Number.isInteger(mediaMax) || mediaMax < mediaKeep || mediaMax > POOL_LIMIT) {
		return { error: `AI images and video, At most, must be a whole number from ${mediaKeep} to ${POOL_LIMIT} (0 for none).` };
	}
	details.mediaKeep = String(mediaKeep);
	details.mediaMax = String(mediaMax);
	if (has("cap")) {
		const cap = Number(input.cap);
		if (!Number.isFinite(cap) || cap <= 0 || cap > 100_000) return { error: "The monthly cap must be an amount in US dollars, or empty for none." };
		details.cap = String(Math.round(cap * 100) / 100);
	}
	if (has("project")) {
		const project = String(input.project).trim();
		if (!/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(project)) return { error: "The SaladCloud project name is lowercase letters, digits and dashes." };
		details.project = project;
	}
	return { details };
}

/** The editor pool's id for a scope's connection. */
export function editorPool(provider: WorkflowPoolProvider, scope: Scope): string {
	return workflowPoolId(provider, "editor", scope.scope, scope.id);
}

/** A pool's id for a scope's connection. */
export function poolFor(provider: WorkflowPoolProvider, family: WorkflowPoolFamily, scope: Scope): string {
	return workflowPoolId(provider, family, scope.scope, scope.id);
}

export const POOL_FAMILIES: readonly WorkflowPoolFamily[] = ["editor", "media"];

function imageFamilyOf(family: WorkflowPoolFamily): "browser-editor" | "ai-image-video" {
	return family === "media" ? "ai-image-video" : "browser-editor";
}

const pullable = new Map<string, { ok: boolean; at: number }>();

/**
 * Whether anyone can pull this image with no sign-in (their machines have none of ours). GitHub's registry
 * answers an anonymous token for a public package and refuses a private one; other registries are taken as
 * public. Remembered for 10 minutes.
 */
export async function imagePullable(image: string, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<boolean> {
	const m = /^ghcr\.io\/([^:@]+)(?:[:@](.+))?$/.exec(image);
	if (!m) return true;
	const seen = pullable.get(image);
	if (seen && now - seen.at < 10 * 60_000) return seen.ok;
	let ok = false;
	try {
		const tokenRes = await fetchImpl(`https://ghcr.io/token?scope=repository:${m[1]}:pull`, { signal: AbortSignal.timeout(10_000) });
		const token = tokenRes.ok ? ((await tokenRes.json()) as { token?: string }).token : undefined;
		if (token) {
			const ref = m[2] ?? "latest";
			const res = await fetchImpl(`https://ghcr.io/v2/${m[1]}/manifests/${ref}`, {
				method: "HEAD",
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json",
				},
				signal: AbortSignal.timeout(10_000),
			});
			ok = res.ok;
		}
	} catch {
		ok = false;
	}
	pullable.set(image, { ok, at: now });
	return ok;
}

/** The image our fleet would rent for this pool's family now. */
async function poolImage(family: WorkflowPoolFamily): Promise<{ image: string; imageTag: string } | { error: string }> {
	const cfg = parseFleetEnv();
	if (!cfg.cloreImage) return { error: "This site has no worker image set (CLORE_IMAGE)." };
	const resolved = await resolveCloreCreateImage({ cloreImage: cfg.cloreImage, family: imageFamilyOf(family), hfMirrorBase: cfg.hfMirrorBase });
	return { image: resolved.image, imageTag: resolved.imageTag };
}

/** Whether their machines can pull our media image yet (default for upkeep's media pools). */
export async function mediaImageReady(): Promise<boolean> {
	const image = await poolImage("media").catch(() => ({ error: "no image" }) as const);
	return "error" in image ? false : imagePullable(image.image);
}

/**
 * Only what our editor box needs to run for this pool: its id, its control token and our site. Never
 * our own keys (livestream, model mirrors' tokens, fleet secrets): this machine is in someone else's account.
 *
 * Nor our model mirror: the bytes a box downloads from this site's storage are billed to this site.
 * The editor image is built with the mirror's address in its environment, so leaving HF_MIRROR_BASE
 * out is not enough: it is set to Hugging Face (WORKFLOW_MODEL_SOURCE, ./space.ts). A file Hugging
 * Face does not have falls through to its publisher (workers/ai-image-video/src/model-mirror.mjs). MODEL_PROXY_TOKEN is a placeholder so the
 * box's control token is not what it sends along; this site's /api/model-proxy refuses it either way.
 */
export function workflowBoxEnv(opts: {
	instanceId?: string;
	controlToken?: string;
	appBaseUrl: string;
	family?: WorkflowPoolFamily;
	wanAttention?: string | null;
}): Record<string, string> {
	const env: Record<string, string> = {
		WORKER_IMAGE_FAMILY: opts.family === "media" ? "ai-image-video" : "browser-editor",
		WORKER_APP_BASE_URL: opts.appBaseUrl,
		WORKER_GPU: "1",
		REQUIRE_GPU_HARDWARE: "1",
		WORKER_GLOBAL_DRAIN: "1",
		// Background work is our fleet's spare capacity, not theirs.
		WORKER_BACKGROUND_DRAIN: "0",
		FLEET_ENABLE_COMFY: "0",
		INSTALL_COMFY_ON_BOOT: "0",
		LIVESTREAM_ENABLED: "0",
		HF_MIRROR_BASE: WORKFLOW_MODEL_SOURCE,
		MODEL_PROXY_TOKEN: "none",
		PORT: "3000",
	};
	if (opts.family === "media") {
		env.FLEET_ENABLE_COMFY = "1";
		env.INSTALL_COMFY_ON_BOOT = "1";
		env.INSTALL_COMFY_RIG = "1";
		if (opts.wanAttention) env.WORKER_WAN_ATTENTION = opts.wanAttention;
	}
	if (opts.instanceId) env.WORKER_INSTANCE_ID = opts.instanceId;
	if (opts.controlToken) env.SALAD_CONTROL_TOKEN = opts.controlToken;
	return env;
}

// ── Clore ────────────────────────────────────────────────────────────────

const CLORE_BOOT =
	'nvidia-smi; echo DRIVER=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader); if [ -x /root/onstart.sh ]; then exit 0; fi; exec node "$(printf %s src)/boot.mjs"';

/** The funded wallet's currency in their account (not our CLORE_CURRENCY). */
async function cloreCurrency(client: CloreClient): Promise<string> {
	const wallets = await client.wallets();
	const funded = wallets.filter((w) => (w.balance ?? 0) > 0).sort((a, b) => (b.balance ?? 0) - (a.balance ?? 0));
	const w = funded[0] ?? wallets[0];
	return w?.name || w?.currency || "bitcoin";
}

/** Rent one machine for the pool in their Clore account. */
export async function rentPoolClore(
	supabase: SupabaseClient,
	opts: { pool: string; apiKey: string; now: number; client?: CloreClient; family?: WorkflowPoolFamily },
): Promise<{ instanceId: string } | { error: string }> {
	const family = opts.family ?? "editor";
	const base = parseFleetEnv();
	// The editor's small cards, or our ComfyUI boxes' floor (VRAM, disk, RAM) for AI images and video.
	const cfg = familyRentProfile(imageFamilyOf(family), base);
	if (!cfg.cloreImage) return { error: "This site has no Clore image set (CLORE_IMAGE)." };
	const client = opts.client ?? new CloreClient(opts.apiKey);
	let offer: Awaited<ReturnType<typeof pickMarketplaceOffer>>;
	try {
		offer = await pickMarketplaceOffer(cfg, { clore: client });
	} catch (e) {
		return { error: `Clore did not answer: ${e instanceof Error ? e.message : String(e)}` };
	}
	if (!offer) return { error: "No Clore machine on the market fits right now; we try again in a few minutes." };
	const instanceId = `${opts.pool}-${randomBytes(4).toString("hex")}`;
	const controlToken = newControlToken();
	const sshPassword = newSshPassword();
	const resolved = await resolveCloreCreateImage({ cloreImage: cfg.cloreImage, family: imageFamilyOf(family), hfMirrorBase: cfg.hfMirrorBase });
	const mrlHours = offer.offer.mrl || cfg.minMaxRentalHours;
	const expireAt = new Date(opts.now + mrlHours * 3600_000).toISOString();
	const { error } = await supabase.from("worker_instances").insert({
		instance_id: instanceId,
		provider: "clore",
		provider_server_id: String(offer.offer.id),
		status: "provisioning",
		enabled: true,
		control_token: controlToken,
		max_contexts: 1,
		gpu_mode: "idle",
		contexts: 0,
		image_tag: resolved.imageTag,
		image_family: imageFamilyOf(family),
		ssh_password: sshPassword,
		price_usd_per_hour: offer.usdPerHour,
		vram_gb: offer.vramGb,
		gpu_arch: offer.arch,
		gpu_model: offer.offer.specs?.gpu ?? null,
		rented_at: new Date(opts.now).toISOString(),
		expire_at: expireAt,
		retire_at: expireAt,
		last_seen_at: "1970-01-01T00:00:00Z",
		spot: false,
		notes: "HighLevel workflow machine (the scope's own Clore account)",
		dedicated_user_id: null,
	});
	if (error) return { error: error.message };
	try {
		const order = await client.createOrder({
			id: offer.offer.id,
			image: resolved.image,
			env: workflowBoxEnv({
				instanceId,
				controlToken,
				appBaseUrl: ownCloudAppBaseUrl(),
				family,
				wanAttention: cfg.wanAttention,
			}),
			command: CLORE_BOOT,
			spot: false,
			sshPassword,
			currency: await cloreCurrency(client),
		});
		const ssh = orderSshEndpoint(order);
		await supabase
			.from("worker_instances")
			.update({
				provider_order_id: String(order.id ?? offer.offer.id),
				control_url: orderPublicUrl(order),
				ssh_host: ssh?.host ?? null,
				ssh_port: ssh?.port ?? null,
				updated_at: new Date().toISOString(),
			})
			.eq("instance_id", instanceId);
		return { instanceId };
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		// Nothing was rented (an empty balance, a machine taken meanwhile): the row made for it goes,
		// so a rental that keeps failing leaves no trail of rows. The pool's note keeps the reason.
		const { error: gone } = await supabase.from("worker_instances").delete().eq("instance_id", instanceId);
		if (gone) {
			await supabase
				.from("worker_instances")
				.update({ status: "terminated", enabled: false, notes: `create_order failed: ${message}`.slice(0, 2000), updated_at: new Date().toISOString() })
				.eq("instance_id", instanceId);
		}
		return { error: `Clore refused the rental: ${message}` };
	}
}

/** A machine whose cancel the provider did not confirm: off for work, still theirs to be billed for, tried again by upkeep. */
export const CANCEL_PENDING_NOTE = "cancel not confirmed";

export function cancelPending(m: PoolMachine): boolean {
	return m.status !== "terminated" && m.enabled === false && typeof m.notes === "string" && m.notes.startsWith(CANCEL_PENDING_NOTE);
}

async function markCancelPending(supabase: SupabaseClient, instanceId: string, problem: string): Promise<void> {
	await supabase
		.from("worker_instances")
		.update({ enabled: false, notes: `${CANCEL_PENDING_NOTE}: ${problem}`.slice(0, 2000), updated_at: new Date().toISOString() })
		.eq("instance_id", instanceId);
}

async function markTerminated(supabase: SupabaseClient, instanceId: string, at = Date.now()): Promise<void> {
	await supabase
		.from("worker_instances")
		.update({ status: "terminated", enabled: false, updated_at: new Date(at).toISOString() })
		.eq("instance_id", instanceId);
}

/**
 * Cancel one of the pool's Clore rentals. Its row is retired only when Clore took the cancel, or
 * when their own list of orders no longer has it (it had already ended). Otherwise the row stays,
 * turned off and marked (cancelPending), and false comes back: the machine may still be billing
 * them, so upkeep tries again instead of forgetting it.
 */
export async function cancelPoolClore(supabase: SupabaseClient, machine: PoolMachine, apiKey: string, client?: CloreClient): Promise<boolean> {
	const order = Number(machine.provider_order_id);
	let problem: string | null = null;
	// No order number: the rental was never made, so there is nothing at Clore to cancel.
	if (Number.isFinite(order) && order > 0) {
		const clore = client ?? new CloreClient(apiKey);
		try {
			await clore.cancelOrder(order);
		} catch (e) {
			problem = e instanceof Error ? e.message : String(e);
			try {
				const orders = await clore.myOrders();
				if (!orders.some((o) => Number(o.id) === order && o.expired !== true)) problem = null;
			} catch {
				// Their list could not be read either: not confirmed.
			}
		}
	}
	if (problem) {
		await markCancelPending(supabase, machine.instance_id, problem);
		return false;
	}
	await markTerminated(supabase, machine.instance_id);
	return true;
}

// ── SaladCloud ───────────────────────────────────────────────────────────

/** Their group's name: one per scope and pool, in their organization and project. */
export function saladGroupName(scope: Scope, family: WorkflowPoolFamily = "editor"): string {
	const hash = createHash("sha256").update(`${scope.scope}:${scope.id}`).digest("hex").slice(0, 10);
	return `ae-workflows-${scope.scope === "company" ? "c" : "l"}-${hash}${family === "media" ? "-media" : ""}`;
}

/** A GPU class's memory, from its name ("RTX 3060 (12 GB)") or a table of the common cards. */
export function gpuClassVramGb(name: string): number | null {
	const gb = /(\d+)\s*GB/i.exec(name);
	if (gb) return Number(gb[1]);
	const table: Array<[RegExp, number]> = [
		[/5090/, 32],
		[/4090|3090|A5000|A10\b/, 24],
		[/5080|4080|A4000|4060 Ti 16/, 16],
		[/5070|4070|3080 Ti|3060(?! Ti)/, 12],
		[/3080/, 10],
		[/4060|3070|3060 Ti|2080|2070/, 8],
		[/2060|1660/, 6],
	];
	for (const [re, v] of table) if (re.test(name)) return v;
	return null;
}

interface SaladGpuClass {
	id: string;
	name: string;
	prices?: Array<{ priority?: string; price?: string }>;
}

/** The cheapest class with `minGb` or more (8 by default) at low priority, and its price (USD an hour). */
export function cheapestSaladGpu(classes: SaladGpuClass[], minGb = 8): { id: string; name: string; usdPerHour: number } | null {
	let best: { id: string; name: string; usdPerHour: number } | null = null;
	for (const c of classes) {
		const vram = gpuClassVramGb(c.name ?? "");
		if (!c.id || vram === null || vram < minGb) continue;
		const price = Number(c.prices?.find((p) => p.priority === "low")?.price ?? Number.NaN);
		if (!Number.isFinite(price)) continue;
		if (!best || price < best.usdPerHour) best = { id: c.id, name: c.name, usdPerHour: price };
	}
	return best;
}

class SaladError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

export function saladApi(apiKey: string, organization: string, project: string, fetchImpl: FetchLike = fetch) {
	const org = `${SALAD_API}/organizations/${encodeURIComponent(organization)}`;
	const groups = `${org}/projects/${encodeURIComponent(project)}/containers`;
	const req = async (method: string, url: string, body?: unknown, contentType = "application/json") => {
		const res = await fetchImpl(url, {
			method,
			headers: { "Salad-Api-Key": apiKey, ...(body !== undefined ? { "content-type": contentType } : {}) },
			body: body !== undefined ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(30_000),
		});
		const text = await res.text();
		const json = text ? (JSON.parse(text) as unknown) : null;
		if (!res.ok) {
			const detail = (json as { detail?: string; title?: string } | null)?.detail ?? (json as { title?: string } | null)?.title ?? `HTTP ${res.status}`;
			throw new SaladError(`SaladCloud: ${detail}`, res.status);
		}
		return json;
	};
	return {
		gpuClasses: async () => ((await req("GET", `${org}/gpu-classes`)) as { items?: SaladGpuClass[] } | null)?.items ?? [],
		getGroup: async (name: string) => {
			try {
				return (await req("GET", `${groups}/${name}`)) as { replicas?: number; current_state?: { status?: string } } | null;
			} catch (e) {
				if (e instanceof SaladError && e.status === 404) return null;
				throw e;
			}
		},
		createGroup: (body: Record<string, unknown>) => req("POST", groups, body),
		setReplicas: (name: string, replicas: number) => req("PATCH", `${groups}/${name}`, { replicas }, "application/merge-patch+json"),
		start: (name: string) => req("POST", `${groups}/${name}/start`),
		stop: (name: string) => req("POST", `${groups}/${name}/stop`),
		remove: async (name: string) => {
			try {
				await req("DELETE", `${groups}/${name}`);
			} catch (e) {
				if (!(e instanceof SaladError && e.status === 404)) throw e;
			}
		},
	};
}

/**
 * The replica's link step (in the group's AE_LINK_JS): send the scope's code with this replica's machine id,
 * and write the answer (its own machine id and control token, our site) where the start command reads it.
 */
export const SALAD_LINK_JS = [
	'const app = String(process.env.AE_APP_URL || "").replace(/\\/$/, "");',
	"const replica = process.env.SALAD_MACHINE_ID || process.env.HOSTNAME || '';",
	"const q = (v) => \"'\" + String(v).replace(/'/g, \"'\\\\''\") + \"'\";",
	"fetch(app + '/api/worker/own-cloud-link', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.AE_LINK_CODE, 'content-type': 'application/json' }, body: JSON.stringify({ host: 'salad', replica }) })",
	"  .then((r) => (r.ok ? r.json() : r.text().then((t) => Promise.reject(r.status + ' ' + t))))",
	"  .then((a) => require('fs').writeFileSync('/tmp/ae-link.env', ['SALAD_MACHINE_ID', 'WORKER_INSTANCE_ID'].map((k) => 'export ' + k + '=' + q(a.instanceId)).concat(['export SALAD_CONTROL_TOKEN=' + q(a.controlToken), 'export WORKER_APP_BASE_URL=' + q(a.appBaseUrl)]).join('\\n') + '\\n'))",
	"  .catch((e) => { console.error('[workflow] linking failed: ' + e); process.exit(1); });",
].join("\n");

/** Link, then start the box as the image would (WORKDIR /app, node src/boot.mjs). */
export const SALAD_START_COMMAND = ["sh", "-c", 'node -e "$AE_LINK_JS" && . /tmp/ae-link.env && cd /app && exec node src/boot.mjs'];

/**
 * Make their container group for one pool (stopped while its keep is 0), with its own link code. The
 * answer's details are that pool's keys (familyKey): group, gpu, gpuUsdPerHour, replicas, linkHash.
 * Errors say what SaladCloud said.
 */
export async function prepareSaladGroup(
	opts: { apiKey: string; organization: string; settings: PoolSettings; scope: Scope; family?: WorkflowPoolFamily },
	fetchImpl: FetchLike = fetch,
): Promise<{ details: Record<string, string> } | { error: string }> {
	const family = opts.family ?? "editor";
	const sizes = familySettings(opts.settings, family);
	const api = saladApi(opts.apiKey, opts.organization, opts.settings.project, fetchImpl);
	try {
		const cfg = parseFleetEnv();
		const minGb = family === "media" ? cfg.minComfyVramGb : 8;
		const gpu = cheapestSaladGpu(await api.gpuClasses(), minGb);
		if (!gpu) return { error: `SaladCloud offers no GPU class with ${minGb} GB or more to this organization.` };
		const image = await poolImage(family);
		if ("error" in image) return image;
		const name = saladGroupName(opts.scope, family);
		const link = newPoolLinkCode();
		await api.remove(name);
		await api.createGroup({
			name,
			display_name: family === "media" ? "Action Editor workflows: AI images and video" : "Action Editor workflows",
			replicas: sizes.keep,
			restart_policy: "always",
			autostart_policy: sizes.keep > 0,
			container: {
				image: image.image,
				image_caching: true,
				priority: "low",
				command: SALAD_START_COMMAND,
				resources:
					family === "media"
						? { cpu: 8, memory: 32_768, gpu_classes: [gpu.id], storage_amount: MEDIA_DISK_GB * 1024 ** 3 }
						: { cpu: 4, memory: 16_384, gpu_classes: [gpu.id] },
				environment_variables: {
					...workflowBoxEnv({ appBaseUrl: ownCloudAppBaseUrl(), family, wanAttention: cfg.wanAttention }),
					AE_APP_URL: ownCloudAppBaseUrl(),
					AE_LINK_CODE: link.code,
					AE_LINK_JS: SALAD_LINK_JS,
				},
			},
		});
		const k = (key: string) => familyKey(family, key);
		return {
			details: {
				[k("group")]: name,
				[k("gpu")]: gpu.name,
				[k("gpuUsdPerHour")]: String(gpu.usdPerHour),
				[k("replicas")]: String(sizes.keep),
				[k("linkHash")]: link.hash,
			},
		};
	} catch (e) {
		return { error: e instanceof Error ? e.message : "SaladCloud did not answer; try again in a minute." };
	}
}

export function newPoolLinkCode(): { code: string; hash: string } {
	const code = `${WORKFLOW_LINK_PREFIX}${randomBytes(24).toString("base64url")}`;
	return { code, hash: createHash("sha256").update(code).digest("hex") };
}

/**
 * A SaladCloud replica sent its scope's link code: its own machine of the pool (`<pool>-<replica>`), with
 * no owner. Null when no SaladCloud connection has that code.
 */
export async function linkPoolReplica(
	supabase: SupabaseClient,
	code: string,
	replica: unknown,
	now = Date.now(),
): Promise<{ instanceId: string; controlToken: string; appBaseUrl: string } | null> {
	const hash = createHash("sha256").update(code).digest("hex");
	// Each pool's group has its own code: which one matched says which pool the replica is in.
	type LinkRow = { company_id: string | null; location_id: string | null; details: Record<string, string> | null };
	let row: LinkRow | null = null;
	let family: WorkflowPoolFamily = "editor";
	for (const f of POOL_FAMILIES) {
		const { data } = await supabase
			.from("ghl_workflow_backends")
			.select("company_id, location_id, details")
			.eq("provider", "salad")
			.eq(`details->>${familyKey(f, "linkHash")}`, hash)
			.limit(1)
			.maybeSingle();
		if (data) {
			row = data as LinkRow;
			family = f;
			break;
		}
	}
	if (!row) return null;
	const raw = typeof replica === "string" ? replica.replace(/[^A-Za-z0-9]/g, "").toLowerCase() : "";
	if (raw.length < 6) return null;
	const scope: Scope = row.location_id ? { scope: "location", id: row.location_id } : { scope: "company", id: row.company_id as string };
	const instanceId = `${poolFor("salad", family, scope)}-${raw.slice(0, 16)}`;
	const at = new Date(now).toISOString();
	const { data: existing } = await supabase.from("worker_instances").select("control_token").eq("instance_id", instanceId).maybeSingle();
	let controlToken = (existing?.control_token as string | undefined) ?? "";
	const price = Number(row.details?.[familyKey(family, "gpuUsdPerHour")]);
	const fields = {
		provider: "salad",
		enabled: true,
		dedicated_user_id: null,
		image_family: imageFamilyOf(family),
		price_usd_per_hour: Number.isFinite(price) ? price : null,
		updated_at: at,
	};
	if (existing && controlToken) {
		const { error } = await supabase.from("worker_instances").update(fields).eq("instance_id", instanceId);
		if (error) return null;
	} else {
		controlToken = newControlToken();
		const insert = {
			...fields,
			instance_id: instanceId,
			status: "provisioning",
			control_token: controlToken,
			max_contexts: 1,
			rented_at: at,
			last_seen_at: "1970-01-01T00:00:00Z",
			notes: "HighLevel workflow machine (the scope's own SaladCloud account)",
		};
		const { error } = existing
			? await supabase.from("worker_instances").update(insert).eq("instance_id", instanceId)
			: await supabase.from("worker_instances").insert(insert);
		if (error) return null;
	}
	return { instanceId, controlToken, appBaseUrl: ownCloudAppBaseUrl() };
}

// ── Upkeep ───────────────────────────────────────────────────────────────

export interface PoolMachine {
	instance_id: string;
	status: string;
	enabled: boolean;
	contexts?: number | null;
	provider_order_id?: string | null;
	price_usd_per_hour?: number | null;
	rented_at?: string | null;
	updated_at?: string | null;
	last_seen_at?: string | null;
	expire_at?: string | null;
	[k: string]: unknown;
}

/** This month's spend estimate for the pool's machines: their price an hour, over the hours they ran this month. */
export function monthSpendUsd(machines: PoolMachine[], now: number): number {
	const d = new Date(now);
	const month = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
	let total = 0;
	for (const m of machines) {
		const price = Number(m.price_usd_per_hour);
		if (!Number.isFinite(price) || price <= 0) continue;
		const from = Math.max(month, Date.parse(m.rented_at ?? "") || month);
		const ended = m.status === "terminated" ? Date.parse(m.updated_at ?? "") || now : now;
		const to = Math.min(now, ended);
		if (to > from) total += (price * (to - from)) / 3_600_000;
	}
	return Math.round(total * 100) / 100;
}

/**
 * How many machines the pool should have. `waitingSince`: the oldest waiting job (ms) or null;
 * `activeAt`: the last time a job waited or ran.
 */
export function poolTarget(opts: {
	settings: PoolSettings;
	capped: boolean;
	up: number;
	starting: number;
	busy: number;
	waitingSince: number | null;
	activeAt: number | null;
	now: number;
}): number {
	const { settings, now } = opts;
	if (opts.capped) return 0;
	const have = opts.up + opts.starting;
	let want = Math.max(settings.keep, Math.min(have, settings.max));
	// Grow by one when a job has waited a while, everything up is busy, and nothing is on its way.
	if (opts.waitingSince !== null && now - opts.waitingSince >= GROW_AFTER_MS && opts.starting === 0 && opts.busy >= opts.up) {
		want = Math.min(settings.max, have + 1);
	}
	// Back to "Keep ready" once nothing has waited or run for a while.
	if (opts.waitingSince === null && (opts.activeAt === null || now - opts.activeAt >= SHRINK_AFTER_MS)) want = settings.keep;
	// Nothing ready at all and jobs waiting: at least one, even with keep 0.
	if (opts.waitingSince !== null && want === 0) want = Math.min(1, settings.max);
	return want;
}

interface BackendRowFull {
	company_id: string | null;
	location_id: string | null;
	provider: string;
	secret_sealed: string;
	details: Record<string, string> | null;
}

function scopeOfRow(row: BackendRowFull): Scope {
	return row.location_id ? { scope: "location", id: row.location_id } : { scope: "company", id: row.company_id as string };
}

async function saveDetails(supabase: SupabaseClient, row: BackendRowFull, patch: Record<string, string | null>): Promise<void> {
	const details: Record<string, string> = { ...(row.details ?? {}) };
	let changed = false;
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) {
			if (k in details) {
				delete details[k];
				changed = true;
			}
		} else if (details[k] !== v) {
			details[k] = v;
			changed = true;
		}
	}
	if (!changed) return;
	row.details = details;
	let up = supabase.from("ghl_workflow_backends").update({ details, updated_at: new Date().toISOString() }).eq("provider", row.provider);
	up = row.location_id ? up.eq("location_id", row.location_id) : up.eq("company_id", row.company_id as string).is("location_id", null);
	await up.then(undefined, () => undefined);
}

async function failJobs(supabase: SupabaseClient, ids: string[], message: string, now: number): Promise<number> {
	let failed = 0;
	for (const id of ids) {
		const { error } = await supabase
			.from("mcp_jobs")
			.update({ status: "error", error: message, updated_at: new Date(now).toISOString() })
			.eq("id", id)
			.eq("status", "pending");
		if (!error) failed++;
	}
	return failed;
}

export interface PoolDeps {
	rentClore?: typeof rentPoolClore;
	cancelClore?: typeof cancelPoolClore;
	salad?: typeof saladApi;
	/** Whether their machines can pull our media image (mediaImageReady). */
	mediaReady?: () => Promise<boolean>;
	/** Make a SaladCloud group for a pool (prepareSaladGroup). */
	prepareSalad?: typeof prepareSaladGroup;
}

/**
 * Upkeep for every scope's Clore and SaladCloud pool: keep the machines it should have, add one when work
 * waits, let extras go when quiet, hold to the monthly cap, and fail jobs nothing could take.
 */
export async function runWorkflowPools(
	supabase: SupabaseClient,
	now = Date.now(),
	deps: PoolDeps = {},
): Promise<Array<{ pool: string; want: number; have: number; action: string }>> {
	const out: Array<{ pool: string; want: number; have: number; action: string }> = [];
	const { data: rows } = await supabase
		.from("ghl_workflow_backends")
		.select("company_id, location_id, provider, secret_sealed, details")
		.in("provider", ["clore", "salad"]);
	const backends = (rows ?? []) as BackendRowFull[];
	if (backends.length === 0) return out;

	// Every stamped workflow job that waits or runs, by the pool it names.
	const { data: jobs } = await supabase
		.from("mcp_jobs")
		.select("id, status, created_at, args")
		.in("status", ["pending", "running"])
		.not(`args->>${WORKFLOW_MACHINE_ARG}`, "is", null)
		.limit(1000);
	const byPool = new Map<string, Array<{ id: string; status: string; created: number }>>();
	for (const j of (jobs ?? []) as Array<{ id: string; status: string; created_at: string; args: Record<string, unknown> | null }>) {
		const stamp = j.args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | undefined;
		const pool = typeof stamp?.instance === "string" ? stamp.instance : "";
		if (!pool) continue;
		const list = byPool.get(pool) ?? [];
		list.push({ id: j.id, status: j.status, created: Date.parse(j.created_at) || now });
		byPool.set(pool, list);
	}

	let mediaReady: boolean | null = null;
	const isMediaReady = async () => {
		if (mediaReady === null) mediaReady = await (deps.mediaReady ?? mediaImageReady)().catch(() => false);
		return mediaReady;
	};

	for (const row of backends) {
		const provider = row.provider as WorkflowPoolProvider;
		const scope = scopeOfRow(row);
		const settings = readPoolSettings(row.details);
		const label = provider === "clore" ? "Clore" : "SaladCloud";
		const waitingIds = () =>
			POOL_FAMILIES.flatMap((f) => (byPool.get(poolFor(provider, f, scope)) ?? []).filter((j) => j.status === "pending").map((j) => j.id));
		let opened: string | null = null;
		try {
			opened = await openRowSecret(supabase, row);
		} catch {
			opened = null;
		}
		// The app was uninstalled while a cancel could not be confirmed (closeScopePoolsForUninstall):
		// nothing is rented or resized here any more. The close is tried again until the provider
		// confirms it, and only then is the connection forgotten.
		if (row.details?.closing) {
			const ids = waitingIds();
			if (ids.length) {
				await failJobs(supabase, ids, `The app was uninstalled, so your ${label} machines for HighLevel workflows are being closed and this step did not run.`, now);
			}
			if (now - (Number(row.details.closeTriedAt) || 0) >= CANCEL_RETRY_MS) {
				await saveDetails(supabase, row, { closeTriedAt: String(now) });
				const closed = await closePool(supabase, provider, scope, opened, row.details, deps);
				if (closed.left === 0) await removeBackend(supabase, scope, provider);
				out.push({
					pool: poolFor(provider, "editor", scope),
					want: 0,
					have: closed.left,
					action: closed.left === 0 ? "closed" : `closing: ${closed.left} not confirmed`,
				});
			}
			continue;
		}
		if (opened === null) {
			// Their key cannot be opened (removed from the account it was linked from, or it needs
			// connecting again): nothing can be rented, resized or cancelled with it. Steps that wait
			// for these machines fail now, saying why, and the settings page shows the same.
			const ids = waitingIds();
			if (ids.length) {
				await failJobs(
					supabase,
					ids,
					`The ${label} key connected for HighLevel workflows could not be read (it was removed, or needs connecting again), so this step did not run. Connect ${label} again in the app's settings, then run it again.`,
					now,
				);
			}
			await saveDetails(supabase, row, {
				note: `The ${label} key for these machines could not be read (it was removed, or needs connecting again). Nothing is rented, resized or cancelled, and waiting steps fail, until it is connected again.`,
			});
			continue;
		}
		const key: string = opened;
		const isUp = (m: PoolMachine) => ownCloudMachineUp(asMachine(m as never, {}), now);

		// Both pools' machines: the cap is for the connection as a whole.
		const machines = new Map<WorkflowPoolFamily, PoolMachine[]>();
		for (const family of POOL_FAMILIES) {
			const pool = poolFor(provider, family, scope);
			const { data: ms } = await supabase.from("worker_instances").select("*").like("instance_id", `${pool}-%`);
			machines.set(family, (ms ?? []) as PoolMachine[]);
		}
		const spend = monthSpendUsd([...machines.values()].flat(), now);
		const capped = settings.cap !== null && spend >= settings.cap;
		await saveDetails(supabase, row, {
			spendUsd: String(spend),
			note: capped ? `This month's ${label} spend (about $${spend}) reached the $${settings.cap} cap: machines are stopped until next month or a higher cap.` : null,
		});

		for (const family of POOL_FAMILIES) {
			const pool = poolFor(provider, family, scope);
			const k = (name: string) => familyKey(family, name);
			const sizes = familySettings(settings, family);
			const all = machines.get(family) ?? [];
			const alive = all.filter((m) => m.status !== "terminated" && m.enabled !== false);
			const up = alive.filter(isUp);
			const starting = alive.filter((m) => !isUp(m) && now - (Date.parse(m.rented_at ?? "") || now) < START_TIMEOUT_MS);
			const busy = up.filter((m) => Number(m.contexts ?? 0) > 0).length;
			const poolJobs = byPool.get(pool) ?? [];
			const waiting = poolJobs.filter((j) => j.status === "pending");
			const waitingSince = waiting.length ? Math.min(...waiting.map((j) => j.created)) : null;
			const activeAt = poolJobs.length ? now : Number(row.details?.[k("activeAt")]) || null;
			if (poolJobs.length) await saveDetails(supabase, row, { [k("activeAt")]: String(now) });

			// AI images and video only once their machines can pull our media image, and only when asked for.
			// (The registry is asked only when a media machine is wanted or kept.)
			const mediaWanted = family === "media" && sizes.max > 0 && (sizes.keep > 0 || waiting.length > 0 || alive.length > 0);
			const notReady = mediaWanted && !(await isMediaReady());
			if (family === "media") {
				await saveDetails(supabase, row, {
					mediaNote: notReady ? "AI images and video on these machines wait for our media image to be published; nothing is rented for them yet." : null,
				});
			}
			const want = notReady
				? 0
				: poolTarget({ settings: sizes, capped, up: up.length, starting: starting.length, busy, waitingSince, activeAt, now });
			const have = up.length + starting.length;
			let action = "none";

			if (provider === "clore") {
				// A cancel Clore did not confirm leaves its machine marked (cancelPending) and counted as
				// theirs. Each is asked for again, once per CANCEL_RETRY_MS for the pool, not on every pass.
				let unconfirmed = 0;
				let cancelTried = false;
				const cancel = async (m: PoolMachine) => {
					cancelTried = true;
					if ((await (deps.cancelClore ?? cancelPoolClore)(supabase, m, key)) === false) unconfirmed++;
				};
				const leaving = all.filter(cancelPending);
				if (now - (Number(row.details?.[k("cancelTriedAt")]) || 0) >= CANCEL_RETRY_MS) for (const m of leaving) await cancel(m);
				else unconfirmed += leaving.length;
				// Rentals that ended at Clore, or never reported in, are retired here.
				for (const m of alive) {
					const expired = m.expire_at && Date.parse(m.expire_at) <= now;
					const stuck = !isUp(m) && now - (Date.parse(m.rented_at ?? "") || now) >= START_TIMEOUT_MS;
					if (expired || stuck) await cancel(m);
				}
				if (have < want) {
					// A rental Clore refused (an empty balance, nothing on the market) is not asked for again
					// on every pass: the pool waits RENT_RETRY_MS, and the settings page keeps the reason.
					const lastError = row.details?.[k("rentError")];
					const waitMs = RENT_RETRY_MS - (now - (Number(row.details?.[k("rentTriedAt")]) || 0));
					if (lastError && waitMs > 0) {
						action = `rent waits ${Math.ceil(waitMs / 60_000)} min after: ${lastError}`;
					} else {
						const rented = await (deps.rentClore ?? rentPoolClore)(supabase, { pool, apiKey: key, now, family });
						action = "error" in rented ? `rent failed: ${rented.error}` : `rented ${rented.instanceId}`;
						await saveDetails(supabase, row, {
							[k("rentError")]: "error" in rented ? rented.error.slice(0, 300) : null,
							[k("rentTriedAt")]: "error" in rented ? String(now) : null,
						});
					}
				} else if (have > want) {
					// The newest idle one goes first; a busy machine is never cancelled mid-job (unless capped).
					const idle = [...up.filter((m) => Number(m.contexts ?? 0) === 0), ...starting].sort(
						(a, b) => (Date.parse(b.rented_at ?? "") || 0) - (Date.parse(a.rented_at ?? "") || 0),
					);
					const victims = capped ? alive : idle.slice(0, have - want);
					for (const m of victims) await cancel(m);
					if (victims.length) action = `cancelled ${victims.length}`;
				}
				await saveDetails(supabase, row, {
					[k("cancelError")]:
						unconfirmed > 0
							? `Clore did not confirm the cancel of ${unconfirmed} ${family === "media" ? "AI images and video " : ""}machine${unconfirmed === 1 ? "" : "s"}. We try again every few minutes; until then ${unconfirmed === 1 ? "it" : "they"} may still be billed, so check your orders on Clore.`
							: null,
					...(cancelTried && unconfirmed > 0 ? { [k("cancelTriedAt")]: String(now) } : {}),
				});
			} else {
				const organization = row.details?.organization ?? "";
				let group = row.details?.[k("group")];
				// The media pool's group is made the first time it is wanted (its image public by then).
				if (organization && !group && family === "media" && want > 0) {
					const made = await (deps.prepareSalad ?? prepareSaladGroup)({ apiKey: key, organization, settings: { ...settings, mediaKeep: 0 }, scope, family });
					if ("error" in made) {
						action = `group failed: ${made.error}`;
						await saveDetails(supabase, row, { [k("rentError")]: made.error.slice(0, 300) });
					} else {
						await saveDetails(supabase, row, { ...made.details, [k("rentError")]: null });
						group = made.details[k("group")];
					}
				}
				if (organization && group) {
					const api = (deps.salad ?? saladApi)(key, organization, settings.project);
					const replicas = Number(row.details?.[k("replicas")] ?? Number.NaN);
					if (replicas !== want) {
						try {
							await api.setReplicas(group, want);
							if (want > 0 && !(replicas > 0)) await api.start(group).catch(() => undefined);
							if (want === 0) await api.stop(group).catch(() => undefined);
							await saveDetails(supabase, row, { [k("replicas")]: String(want), [k("rentError")]: null });
							action = `replicas ${want}`;
						} catch (e) {
							action = `replicas failed: ${e instanceof Error ? e.message : String(e)}`;
							await saveDetails(supabase, row, { [k("rentError")]: action.slice(0, 300) });
						}
					}
				}
				// A replica moved to another machine leaves its old row: retire rows quiet for a day.
				for (const m of alive) {
					if (!isUp(m) && now - (Date.parse(m.last_seen_at ?? "") || 0) > 24 * 3600_000 && now - (Date.parse(m.rented_at ?? "") || 0) > 24 * 3600_000) {
						await markTerminated(supabase, m.instance_id, now);
					}
				}
			}
			out.push({ pool, want, have, action });

			// Jobs nothing could take: capped now, none allowed, the image not out yet, or nothing up for the whole wait.
			if (waiting.length && up.length === 0) {
				const old = waiting.filter((j) => capped || sizes.max === 0 || notReady || now - j.created >= POOL_JOB_WAIT_MS).map((j) => j.id);
				if (old.length) {
					const what = family === "media" ? "AI images and video" : "machines";
					const message = capped
						? `Your ${label} machines for HighLevel workflows reached this month's $${settings.cap} cap, so this step did not run. Raise the cap in the app's settings, then run it again.`
						: sizes.max === 0
							? `AI images and video are off for your ${label} machines (At most is 0 in the app's settings), so this step did not run. Allow at least one, or connect Hugging Face for them, then run it again.`
							: notReady
								? `AI images and video on your ${label} machines are not available yet, so this step did not run and nothing was rented. Connect Hugging Face for them meanwhile, then run it again.`
								: `No ${label} ${what} machine of yours for HighLevel workflows came online within 3 hours, so this step did not run. Check your ${label} account (balance, available machines), then run it again.`;
					await failJobs(supabase, old, message, now);
				}
			}
		}
	}
	return out;
}

/**
 * The scope removed its Clore or SaladCloud connection, or the app was uninstalled: cancel and stop
 * everything of its pool. A machine's row is retired only when the provider confirmed (the Clore
 * cancel was taken or the order is gone; the SaladCloud group was deleted or is not there). What
 * could not be confirmed, or could not be asked for without a readable key, stays: turned off,
 * marked (cancelPending) and counted in `left`, because it may still be billing them.
 */
export async function closePool(
	supabase: SupabaseClient,
	provider: WorkflowPoolProvider,
	scope: Scope,
	key: string | null,
	details: Record<string, string> | null,
	deps: PoolDeps = {},
): Promise<{ left: number }> {
	let left = 0;
	for (const family of POOL_FAMILIES) {
		const pool = poolFor(provider, family, scope);
		const { data } = await supabase.from("worker_instances").select("*").like("instance_id", `${pool}-%`).neq("status", "terminated");
		const rows = (data ?? []) as PoolMachine[];
		if (provider === "clore") {
			for (const m of rows) {
				if (!key) {
					await markCancelPending(supabase, m.instance_id, "the Clore key could not be read");
					left++;
				} else if ((await (deps.cancelClore ?? cancelPoolClore)(supabase, m, key)) === false) {
					left++;
				}
			}
			continue;
		}
		// SaladCloud: the machines are one group's replicas, and deleting the group ends them all.
		const group = details?.[familyKey(family, "group")];
		let problem: string | null = null;
		if (group) {
			if (!key || !details?.organization) {
				problem = "the SaladCloud key could not be read";
			} else {
				try {
					await (deps.salad ?? saladApi)(key, details.organization, readPoolSettings(details).project).remove(group);
				} catch (e) {
					problem = e instanceof Error ? e.message : String(e);
				}
			}
		}
		for (const m of rows) {
			if (problem) await markCancelPending(supabase, m.instance_id, problem);
			else await markTerminated(supabase, m.instance_id);
		}
		if (problem) left += Math.max(1, rows.length);
	}
	return { left };
}

async function scopeRow(supabase: SupabaseClient, provider: WorkflowPoolProvider, scope: Scope): Promise<BackendRowFull | null> {
	let q = supabase.from("ghl_workflow_backends").select("company_id, location_id, provider, secret_sealed, details").eq("provider", provider);
	q = scope.scope === "company" ? q.eq("company_id", scope.id).is("location_id", null) : q.eq("location_id", scope.id);
	const { data } = await q.maybeSingle();
	return (data as BackendRowFull | null) ?? null;
}

/** closePool for the scope's own stored connection (before it is removed). `left`: what the provider did not confirm. */
export async function closeScopePool(
	supabase: SupabaseClient,
	provider: WorkflowPoolProvider,
	scope: Scope,
	deps: PoolDeps = {},
): Promise<{ left: number }> {
	const row = await scopeRow(supabase, provider, scope);
	if (!row) return { left: 0 };
	let key: string | null = null;
	try {
		key = await openRowSecret(supabase, row);
	} catch {}
	return closePool(supabase, provider, scope, key, row.details, deps);
}

/**
 * The app was uninstalled for this scope: close its Clore and SaladCloud pools so nothing keeps
 * billing them, and forget each connection once its machines are confirmed gone. A connection whose
 * close was not confirmed is kept, marked `closing` and unusable for new steps (needs_reconnect):
 * its key is the only way to cancel what is left, and upkeep (runWorkflowPools) tries again every
 * CANCEL_RETRY_MS, then removes it. The mark is written before the provider is asked, so a request
 * cut short half way still leaves the close to upkeep, not a pool kept at its size. Never throws.
 */
export async function closeScopePoolsForUninstall(
	supabase: SupabaseClient,
	scope: Scope,
	deps: PoolDeps = {},
	now = Date.now(),
	/** One provider only, and why: an admin disconnected it in settings (the same close, the same retries). */
	only?: { provider: WorkflowPoolProvider; why: string },
): Promise<{ closing: WorkflowPoolProvider[] }> {
	const closing: WorkflowPoolProvider[] = [];
	for (const provider of only ? [only.provider] : (["clore", "salad"] as const)) {
		try {
			const row = await scopeRow(supabase, provider, scope);
			if (!row) continue;
			const label = provider === "clore" ? "Clore" : "SaladCloud";
			await saveDetails(supabase, row, {
				closing: "1",
				closeTriedAt: String(now),
				note: `${only?.why ?? "The app was uninstalled"}: your ${label} machines for HighLevel workflows are being closed.`,
			});
			let up = supabase.from("ghl_workflow_backends").update({ status: "needs_reconnect", updated_at: new Date(now).toISOString() }).eq("provider", provider);
			up = row.location_id ? up.eq("location_id", row.location_id) : up.eq("company_id", row.company_id as string).is("location_id", null);
			await up.then(undefined, () => undefined);
			let key: string | null = null;
			try {
				key = await openRowSecret(supabase, row);
			} catch {}
			const { left } = await closePool(supabase, provider, scope, key, row.details, deps);
			if (left === 0) {
				await removeBackend(supabase, scope, provider);
				continue;
			}
			closing.push(provider);
			await saveDetails(supabase, row, {
				note: `The app was uninstalled, and ${label} did not confirm that ${left === 1 ? "a machine was" : `${left} machines were`} closed. We keep trying; check your ${label} account so nothing keeps billing you.`,
			});
		} catch (e) {
			closing.push(provider);
			console.warn(`[highlevel-workflows] ${provider} pool of ${scope.scope} ${scope.id} not closed on uninstall:`, e instanceof Error ? e.message : e);
		}
	}
	return { closing };
}
