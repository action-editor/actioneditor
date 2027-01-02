/**
 * A scope's own machines on Clore or SaladCloud for HighLevel workflows.
 * They are rented or
 * started in the agency's or location's account with its API key, and billed
 * there. Each scope keeps a pool:
 *
 * - "Keep ready" machines (default 1) stay rented: a fresh one can take an
 *   hour or two to come up, so work should not wait for one.
 * - While workflow jobs wait and every machine is busy, one more is added at a
 *   time, up to "At most" (default 2), if it would be given one of them: all of
 *   one account's editor work runs on one machine. Extras go when nothing has
 *   waited or run for 30 minutes.
 * - An optional monthly cap (USD): once this month's estimate reaches it,
 *   waiting jobs fail saying so and every machine is cancelled or stopped,
 *   one that runs a job once that job has ended.
 *
 * This site's own pools, for paid runs (company id WORKFLOW_HOUSE), one for each Clore account
 * its owner connected, are kept the same way: with none ready while paid runs are switched off,
 * and none at all while the owner has the account switched off (lib/site/paid-accounts.ts). A step
 * that would fail there goes to another account first (house.ts).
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
import { DEFAULT_REGISTRY_OWNER, resolveCloreCreateImage } from "@/lib/fleet/clore-image";
import { type BackendScope, LINKED_KEY, LINKED_USER, onlyScope, openRowSecret, rowScope } from "./backend-store";
import { familyRentProfile, type FleetEnv, parseFleetEnv } from "@/lib/fleet/env";
import { familyImageRef } from "@/lib/fleet/image-family";
import { machineAppBaseUrl, ownCloudAppBaseUrl } from "@/lib/fleet/own-cloud";
import { ownCloudMachineUp } from "@/lib/fleet/own-cloud-hosts";
import { CloreClient, type CloreOrder, cloreRefusedOrder, orderPublicUrl, orderSshEndpoint, parseOrderEnv } from "@/lib/fleet/providers/clore";
import { lastHeardAt } from "@/lib/fleet/quiet";
import { asMachine } from "@/lib/fleet/registry";
import { newControlToken, newSshPassword, pickMarketplaceOffer } from "@/lib/fleet/rent";
import {
	isHouseScope,
	isWorkflowPoolId,
	splitKeyedScopeId,
	WORKFLOW_MACHINE_ARG,
	WORKFLOW_MACHINE_PREFIX,
	type WorkflowPoolFamily,
	type WorkflowPoolProvider,
	workflowPoolId,
} from "@/lib/fleet/workflow-stamp";
import { siteName } from "@/lib/site/name";
import { accountRef } from "@/lib/site/paid-accounts";
import { siteSettings, siteSettingsLoaded } from "@/lib/site/settings";
import { loadHouse } from "./backend-store";
import { spendMonthOf, startableAccounts } from "./paid";
import { endSteps, WORKFLOW_LINK_PREFIX, WORKFLOW_MODEL_SOURCE } from "./space";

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
export const GROW_AFTER_MS = 10 * 60_000;
/** Extras go after this long with nothing waiting or running. */
export const SHRINK_AFTER_MS = 30 * 60_000;
/** A job whose pool had nothing up for this long fails (machines can take an hour or two). */
export const POOL_JOB_WAIT_MS = 3 * 60 * 60_000;
/** A rented machine that never reported in this long is given up. */
const START_TIMEOUT_MS = 3 * 60 * 60_000;
/**
 * How long a machine that reported before may stay silent before it is given up, counted from the first
 * upkeep pass that finds it silent. When this site was away, every machine is silent at first; giving
 * them up then would cost hours of waiting for new ones.
 */
export const QUIET_GRACE_MS = 15 * 60_000;
/** After Clore refuses a rental (an empty balance, say), the pool waits this long before it asks again. */
export const RENT_RETRY_MS = 10 * 60_000;
/** A cancel the provider did not confirm is tried again this often, not on every upkeep pass. */
export const CANCEL_RETRY_MS = 5 * 60_000;
/** An order Clore made shows in its list by now. */
export const ORDER_LISTED_MS = 10 * 60_000;
/** A machine is rented, or a group made, by one server at a time. A claim this old is from a pass that was cut off. */
export const CLAIM_MS = 2 * 60_000;
/** A key that could not be read for this long is gone. For a moment, a database that does not answer looks the same. */
export const KEY_LOST_MS = 5 * 60_000;
/** A server that never brought our image up is left out for this long. It may be the best offer there is, every time. */
const AVOID_SERVER_MS = 3 * 24 * 3600_000;
/** How long a SaladCloud group is not made smaller because one of its replicas runs a job: the others are billed meanwhile. */
export const SHRINK_WAIT_MS = 60 * 60_000;
/** How long the settings page names the orders left in another Clore account. */
const OTHER_ACCOUNT_MS = 30 * 24 * 3600_000;
/** Connections looked after side by side, so that a provider that does not answer holds up its own only. */
const LANES = 8;

type Scope = BackendScope;
/** Whose connection is read or written here: a pool's, or a Space's for a note on it (house.ts). */
type MachineProvider = WorkflowPoolProvider | "huggingface";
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
		if (!Number.isFinite(cap) || Math.round(cap * 100) < 1 || cap > 100_000) return { error: "The monthly cap must be an amount in US dollars, or empty for none." };
		details.cap = String(Math.round(cap * 100) / 100);
	}
	if (has("project")) {
		const project = String(input.project).trim();
		if (!/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(project)) return { error: "The SaladCloud project name is lowercase letters, digits and dashes." };
		details.project = project;
	}
	return { details };
}

/**
 * The sizes for a scope's machines: what was typed, over what its connection has now. A field that was not sent, or left
 * empty, stays as it was; an empty cap is none. This site's own keep none ready unless its owner says so, and never make
 * AI images or video.
 */
function poolSizes(scope: Scope, typed: Record<string, unknown>, now: Record<string, string>): ReturnType<typeof poolSettingsInput> {
	const house = isHouseScope(scope);
	const sent = Object.entries(typed).filter(([k, v]) => v !== undefined && (k === "cap" || house || String(v ?? "").trim() !== ""));
	const all: Record<string, unknown> = { ...now, ...Object.fromEntries(sent) };
	return poolSettingsInput(house ? { ...all, keep: String(all.keep ?? "").trim() || "0", mediaKeep: 0, mediaMax: 0 } : all);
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
 * public. Remembered for 10 minutes. When the registry does not say (no answer, too many requests, a fault
 * of its own), its last answer stands; null when there is none.
 */
export async function imagePullable(image: string, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<boolean | null> {
	const m = /^ghcr\.io\/([^:@]+)(?:[:@](.+))?$/.exec(image);
	if (!m) return true;
	const seen = pullable.get(image);
	if (seen && now - seen.at < 10 * 60_000) return seen.ok;
	const says = (res: Response): boolean | null => (res.ok ? true : [401, 403, 404].includes(res.status) ? false : null);
	let ok: boolean | null = null;
	try {
		const tokenRes = await fetchImpl(`https://ghcr.io/token?scope=repository:${m[1]}:pull`, { signal: AbortSignal.timeout(10_000) });
		const token = tokenRes.ok ? ((await tokenRes.json()) as { token?: string }).token : undefined;
		if (says(tokenRes) === false) ok = false;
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
			ok = says(res);
		}
	} catch {}
	if (ok === null) return seen?.ok ?? null;
	pullable.set(image, { ok, at: now });
	return ok;
}

/**
 * What this site's fleet rents by, for a pool. A pool is rented with an account somebody connected for it, so
 * where the site names no image of its own (CLORE_IMAGE) it runs the project's published one, by its standing
 * tag, as a person's own RunPod machine does (ownCloudRunpodImage): a pin on this site's mirror is about
 * images of its own. The site's own fleet (lib/fleet/rent.ts) still rents nothing without CLORE_IMAGE.
 */
function poolFleet(): FleetEnv {
	const cfg = parseFleetEnv();
	return cfg.cloreImage ? cfg : { ...cfg, cloreImage: familyImageRef(DEFAULT_REGISTRY_OWNER, "browser-editor"), hfMirrorBase: "" };
}

/** The image a machine of this pool's family runs now. */
async function poolImage(family: WorkflowPoolFamily): Promise<string> {
	const cfg = poolFleet();
	return (await resolveCloreCreateImage({ cloreImage: cfg.cloreImage, family: imageFamilyOf(family), hfMirrorBase: cfg.hfMirrorBase })).image;
}

/** Whether their machines can pull our media image yet (default for upkeep's media pools). Null: nobody could say. */
async function mediaImageReady(): Promise<boolean | null> {
	const image = await poolImage("media").catch(() => null);
	return image ? imagePullable(image) : null;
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

/**
 * What a machine costs an hour. Clore's `on_demand_usd` is US dollars a day, and an offer's `usdPerHour`
 * (lib/fleet/selection.ts) is that same number. The monthly cap multiplies a machine's price by hours
 * (monthSpendUsd), so a pool's machine is kept with a 24th of it.
 */
function cloreUsdPerHour(offer: { usdPerHour: number }): number {
	return offer.usdPerHour / 24;
}

const POOL_MAX_USD_PER_DAY: Record<WorkflowPoolFamily, number> = { editor: 3, media: 6 };

/**
 * The most a pool's Clore machine may cost a day, in US dollars. FLEET_MAX_OFFER_USD_PER_HOUR is compared
 * with Clore's price a day too (lib/fleet/selection.ts), and its default, 0.1, refuses every machine there
 * is: the ones we have rented cost $1.40 to $3.60 a day. The setting can raise this, not lower it.
 */
export function poolMaxUsdPerDay(family: WorkflowPoolFamily): number {
	return Math.max(parseFleetEnv().maxOfferUsdPerHour, POOL_MAX_USD_PER_DAY[family]);
}

/** Write down an order's number and where its machine is reached. When that fails, upkeep finds the order in Clore's list (confirmRentals). */
async function keepOrder(supabase: SupabaseClient, instanceId: string, order: CloreOrder): Promise<boolean> {
	const ssh = orderSshEndpoint(order);
	for (let tries = 0; tries < 3; tries++) {
		const { error } = await supabase
			.from("worker_instances")
			.update({
				provider_order_id: String(order.id),
				control_url: orderPublicUrl(order),
				ssh_host: ssh?.host ?? null,
				ssh_port: ssh?.port ?? null,
				updated_at: new Date().toISOString(),
			})
			.eq("instance_id", instanceId);
		if (!error) return true;
	}
	return false;
}

/**
 * Rent one machine for the pool in their Clore account. Its row is written first, and goes again only when Clore
 * refused the order: after any other error the order may have been made and billed, so the machine counts as on its
 * way, and upkeep looks for the order in their list (confirmRentals).
 */
export async function rentPoolClore(
	supabase: SupabaseClient,
	opts: {
		pool: string;
		apiKey: string;
		now: number;
		client?: CloreClient;
		family?: WorkflowPoolFamily;
		/** Clore's servers to leave out: they never brought our image up. */
		avoid?: readonly string[];
	},
): Promise<{ instanceId: string } | { error: string }> {
	const family = opts.family ?? "editor";
	const base = poolFleet();
	// The editor's small cards, or our ComfyUI boxes' floor (VRAM, disk, RAM) for AI images and video. What this
	// site's own fleet may cost in all is no limit here: the pool is another account's, with a cap of its own.
	const cfg = familyRentProfile(imageFamilyOf(family), {
		...base,
		maxOfferUsdPerHour: poolMaxUsdPerDay(family),
		maxUsdPerHour: null,
		serverDenylist: [...base.serverDenylist, ...(opts.avoid ?? [])],
	});
	let appBaseUrl: string;
	try {
		appBaseUrl = ownCloudAppBaseUrl();
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
	const client = opts.client ?? new CloreClient(opts.apiKey);
	let offer: Awaited<ReturnType<typeof pickMarketplaceOffer>>;
	let currency = "";
	try {
		offer = await pickMarketplaceOffer(cfg, { clore: client });
		if (offer) currency = await cloreCurrency(client);
	} catch (e) {
		return { error: `Clore did not answer: ${e instanceof Error ? e.message : String(e)}` };
	}
	if (!offer) return { error: "No Clore machine on the market fits right now; we try again in a few minutes." };
	const instanceId = `${opts.pool}-${randomBytes(4).toString("hex")}`;
	const controlToken = newControlToken();
	const sshPassword = newSshPassword();
	const resolved = await resolveCloreCreateImage({ cloreImage: cfg.cloreImage, family: imageFamilyOf(family), hfMirrorBase: cfg.hfMirrorBase });
	// The longest its owner rents it out for; an offer without one has no end.
	const hours = offer.offer.mrl ?? 0;
	const expireAt = hours > 0 ? new Date(opts.now + hours * 3600_000).toISOString() : null;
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
		price_usd_per_hour: cloreUsdPerHour(offer),
		price_native_per_day: offer.usdPerHour,
		currency: "usd",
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
	let order: CloreOrder;
	try {
		order = await client.createOrder({
			id: offer.offer.id,
			image: resolved.image,
			env: workflowBoxEnv({
				instanceId,
				controlToken,
				appBaseUrl,
				family,
				wanAttention: cfg.wanAttention,
			}),
			command: CLORE_BOOT,
			spot: false,
			sshPassword,
			currency,
		});
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		if (!cloreRefusedOrder(e)) {
			console.warn(`[highlevel-workflows] order for ${instanceId} not confirmed, looked for in their list:`, message);
			return { instanceId };
		}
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
	await keepOrder(supabase, instanceId, order);
	return { instanceId };
}

/** Written on a machine's row while its cancel is not confirmed, for whoever reads it. What counts is that it is off (cancelPending). */
export const CANCEL_PENDING_NOTE = "cancel not confirmed";

/**
 * A machine that is off and not known to be gone: it takes no further work, may still be billed, and is cancelled
 * by upkeep. That goes by its state and not by a note, which others write over. One that is known to be gone is
 * terminated as well, and no report of it is listened to any more (rentalIsOver in lib/fleet/worker-auth.ts).
 */
export function cancelPending(m: PoolMachine): boolean {
	return m.status !== "terminated" && m.enabled === false;
}

/** Off for work, with the reason on its row. False when that could not be written. */
async function turnOff(supabase: SupabaseClient, instanceId: string, why: string): Promise<boolean> {
	const { error } = await supabase
		.from("worker_instances")
		.update({ enabled: false, notes: why.slice(0, 2000), updated_at: new Date().toISOString() })
		.eq("instance_id", instanceId);
	return !error;
}

async function markTerminated(supabase: SupabaseClient, instanceId: string, at = Date.now()): Promise<void> {
	await supabase
		.from("worker_instances")
		.update({ status: "terminated", enabled: false, updated_at: new Date(at).toISOString() })
		.eq("instance_id", instanceId);
}

const rentedAt = (m: PoolMachine) => Date.parse(m.rented_at ?? "") || 0;
/** It reported at least once since it was rented. */
const reported = (m: PoolMachine) => (Date.parse(m.last_seen_at ?? "") || 0) > rentedAt(m);

/**
 * A machine's live order in their list: by its number or, when that was never written down, by the machine's id in
 * the order's environment, or by Clore's server when the list shows none.
 */
function liveOrder(orders: readonly CloreOrder[], m: PoolMachine): CloreOrder | undefined {
	const live = orders.filter((o) => o.expired !== true);
	const id = Number(m.provider_order_id);
	if (id > 0) return live.find((o) => Number(o.id) === id);
	return live.find((o) => {
		const named = parseOrderEnv(o).WORKER_INSTANCE_ID;
		return named ? named === m.instance_id : Number(m.provider_server_id) > 0 && Number(o.server ?? o.si) === Number(m.provider_server_id);
	});
}

/**
 * Cancel one of the pool's Clore rentals. Its row is retired only when Clore took the cancel, or
 * when their own list of orders no longer has it (it had already ended). Otherwise the row stays,
 * turned off (cancelPending), and false comes back: the machine may still be billing them, so
 * upkeep tries again instead of forgetting it.
 */
export async function cancelPoolClore(
	supabase: SupabaseClient,
	machine: PoolMachine,
	apiKey: string,
	client?: CloreClient,
	now = Date.now(),
): Promise<boolean> {
	const clore = client ?? new CloreClient(apiKey);
	const order = Number(machine.provider_order_id);
	// An order that was made a few minutes ago may not be in the list yet.
	const listedByNow = now - rentedAt(machine) >= ORDER_LISTED_MS;
	let problem: string | null = null;
	try {
		const id = order > 0 ? order : Number(liveOrder(await clore.myOrders(), machine)?.id ?? 0);
		if (id > 0) await clore.cancelOrder(id);
		else if (!listedByNow) problem = "its order is not in Clore's list yet";
	} catch (e) {
		problem = e instanceof Error ? e.message : String(e);
		// A list that cannot be read either confirms nothing.
		const listed = await clore.myOrders().then(
			(orders) => Boolean(liveOrder(orders, machine)),
			() => true,
		);
		if (!listed && listedByNow) problem = null;
	}
	if (problem) {
		await turnOff(supabase, machine.instance_id, `${CANCEL_PENDING_NOTE}: ${problem}`);
		return false;
	}
	await markTerminated(supabase, machine.instance_id, now);
	return true;
}

/**
 * Rentals whose order number is not written down: Clore did not confirm the order, the number could not be saved, or
 * the pass was cut off in between. Clore's list says which order is whose. One that is not in it by ORDER_LISTED_MS
 * was never made. `machines`: every machine of the account's pools, changed here as their rows are.
 */
async function confirmRentals(supabase: SupabaseClient, clore: Pick<CloreClient, "myOrders">, machines: PoolMachine[], now: number): Promise<void> {
	const open = machines.filter((m) => m.status !== "terminated" && !(Number(m.provider_order_id) > 0) && now - rentedAt(m) >= CLAIM_MS);
	if (open.length === 0) return;
	const orders = await clore.myOrders().catch(() => null);
	if (!orders) return;
	const taken = new Set(machines.map((m) => String(m.provider_order_id ?? "")));
	const free = orders.filter((o) => !taken.has(String(o.id)));
	for (const m of open) {
		const order = liveOrder(free, m);
		if (order) {
			if (await keepOrder(supabase, m.instance_id, order)) m.provider_order_id = String(order.id);
		} else if (!reported(m) && now - rentedAt(m) >= ORDER_LISTED_MS) {
			await markTerminated(supabase, m.instance_id, rentedAt(m));
			Object.assign(m, { status: "terminated", enabled: false, updated_at: m.rented_at });
		}
	}
}

/**
 * Orders that Clore lists though it took their cancel. Nothing a machine sends counts once it was given back, so only
 * this list shows that one goes on running and is billed. Each is looked for once, ORDER_LISTED_MS after its end. One
 * that is still there is off again and not known to be gone, and is cancelled again (cancelPending). `seenTo`: the end
 * of the last one that was looked for before. Answers that of the last one now.
 */
async function findStillListed(supabase: SupabaseClient, clore: Pick<CloreClient, "myOrders">, machines: PoolMachine[], seenTo: number, now: number): Promise<number> {
	const endedAt = (m: PoolMachine) => Date.parse(m.updated_at ?? "") || 0;
	const over = machines.filter((m) => !isRented(m) && hasNumber(m) && endedAt(m) > seenTo && now - endedAt(m) >= ORDER_LISTED_MS);
	if (over.length === 0) return seenTo;
	const last = Math.max(...over.map(endedAt));
	const orders = await clore.myOrders().catch(() => null);
	if (!orders) return seenTo;
	for (const m of over) {
		if (!liveOrder(orders, m)) continue;
		const back = { status: "unhealthy", enabled: false, notes: `${CANCEL_PENDING_NOTE}: Clore still lists its order`, updated_at: new Date(now).toISOString() };
		const { error } = await supabase.from("worker_instances").update(back).eq("instance_id", m.instance_id);
		if (error) return seenTo;
		Object.assign(m, back);
	}
	return last;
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
		let json: unknown = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			if (res.ok) throw new SaladError("SaladCloud sent no readable answer", res.status);
		}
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
 * Errors say what SaladCloud said; `gone`: the pool's earlier group had been deleted by then.
 */
export async function prepareSaladGroup(
	opts: { apiKey: string; organization: string; settings: PoolSettings; scope: Scope; family?: WorkflowPoolFamily },
	fetchImpl: FetchLike = fetch,
): Promise<{ details: Record<string, string> } | { error: string; gone?: boolean }> {
	const family = opts.family ?? "editor";
	const sizes = familySettings(opts.settings, family);
	const api = saladApi(opts.apiKey, opts.organization, opts.settings.project, fetchImpl);
	const name = saladGroupName(opts.scope, family);
	let gone = false;
	try {
		const cfg = parseFleetEnv();
		const minGb = family === "media" ? cfg.minComfyVramGb : 8;
		const gpu = cheapestSaladGpu(await api.gpuClasses(), minGb);
		if (!gpu) return { error: `SaladCloud offers no GPU class with ${minGb} GB or more to this organization.` };
		const image = await poolImage(family);
		const appBaseUrl = ownCloudAppBaseUrl();
		const link = newPoolLinkCode();
		await api.remove(name);
		gone = true;
		await api.createGroup({
			name,
			display_name: family === "media" ? "Action Editor workflows: AI images and video" : "Action Editor workflows",
			replicas: sizes.keep,
			restart_policy: "always",
			autostart_policy: sizes.keep > 0,
			container: {
				image,
				image_caching: true,
				priority: "low",
				command: SALAD_START_COMMAND,
				resources:
					family === "media"
						? { cpu: 8, memory: 32_768, gpu_classes: [gpu.id], storage_amount: MEDIA_DISK_GB * 1024 ** 3 }
						: { cpu: 4, memory: 16_384, gpu_classes: [gpu.id] },
				environment_variables: {
					...workflowBoxEnv({ appBaseUrl, family, wanAttention: cfg.wanAttention }),
					AE_APP_URL: appBaseUrl,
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
		const error = e instanceof Error ? e.message : "SaladCloud did not answer; try again in a minute.";
		if (!gone) return { error };
		// It may have been made all the same, with only the answer lost: nobody here would ever size or delete it.
		const removed = await api.remove(name).then(
			() => true,
			() => false,
		);
		return { error: removed ? error : `${error} The container group ${name} may be there all the same, and billed: connect again, or delete it in SaladCloud's portal.`, gone };
	}
}

export function newPoolLinkCode(): { code: string; hash: string } {
	const code = `${WORKFLOW_LINK_PREFIX}${randomBytes(24).toString("base64url")}`;
	return { code, hash: createHash("sha256").update(code).digest("hex") };
}

/**
 * A SaladCloud replica sent its scope's link code: its own machine of the pool (`<pool>-<replica>`), with
 * no owner. Null when no SaladCloud connection has that code, or its group is to have no replicas now. Throws when
 * that could not be read or written.
 */
export async function linkPoolReplica(
	supabase: SupabaseClient,
	code: string,
	replica: unknown,
	now = Date.now(),
): Promise<{ instanceId: string; controlToken: string; appBaseUrl: string } | null> {
	const hash = createHash("sha256").update(code).digest("hex");
	// Each pool's group has its own code: which one matched says which pool the replica is in.
	type LinkRow = { company_id: string | null; location_id: string | null; details: Record<string, string> | null; status?: string };
	let row: LinkRow | null = null;
	let family: WorkflowPoolFamily = "editor";
	for (const f of POOL_FAMILIES) {
		const { data, error } = await supabase
			.from("ghl_workflow_backends")
			.select("company_id, location_id, details, status")
			.eq("provider", "salad")
			.eq(`details->>${familyKey(f, "linkHash")}`, hash)
			.limit(1)
			.maybeSingle();
		if (error) throw new Error(`connection not read: ${error.message}`);
		if (data) {
			row = data as LinkRow;
			family = f;
			break;
		}
	}
	// The code lies on every computer the group ever ran on: while it is to run on none, or is being closed, it links none.
	if (!row || isClosing(row) || !(Number(row.details?.[familyKey(family, "replicas")]) > 0)) return null;
	const raw = typeof replica === "string" ? replica.replace(/[^A-Za-z0-9]/g, "").toLowerCase() : "";
	if (raw.length < 6) return null;
	const scope: Scope = row.location_id ? { scope: "location", id: row.location_id } : { scope: "company", id: row.company_id as string };
	const instanceId = `${poolFor("salad", family, scope)}-${raw.slice(0, 16)}`;
	const at = new Date(now).toISOString();
	const { data: existing, error: unread } = await supabase
		.from("worker_instances")
		.select("*")
		.eq("instance_id", instanceId)
		.maybeSingle();
	if (unread) throw new Error(`machine not read: ${unread.message}`);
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
		// It is the same computer as before. What it ran this month still counts (monthSpendUsd), the time it was away does not.
		const before = existing as PoolMachine;
		const ran = reported(before) ? Math.max(0, lastHeardAt(before, now) - Math.max(rentedAt(before), monthStart(now))) : 0;
		const { error } = await supabase
			.from("worker_instances")
			.update({ ...fields, rented_at: new Date(now - ran).toISOString(), ...(before.status === "terminated" ? { status: "provisioning" } : {}) })
			.eq("instance_id", instanceId);
		if (error) throw new Error(`machine not written: ${error.message}`);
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
		if (error) throw new Error(`machine not written: ${error.message}`);
	}
	return { instanceId, controlToken, appBaseUrl: machineAppBaseUrl() };
}

// ── Upkeep ───────────────────────────────────────────────────────────────

export interface PoolMachine {
	instance_id: string;
	provider?: string | null;
	status: string;
	enabled: boolean;
	provider_order_id?: string | null;
	provider_server_id?: string | null;
	price_usd_per_hour?: number | null;
	price_native_per_day?: number | null;
	rented_at?: string | null;
	updated_at?: string | null;
	last_seen_at?: string | null;
	expire_at?: string | null;
	[k: string]: unknown;
}

function monthStart(now: number): number {
	const d = new Date(now);
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

const isUp = (m: PoolMachine, now: number) => ownCloudMachineUp(asMachine(m as never, {}, now), now);

/** A Clore row without a price a day has it as its price an hour: the app that rented it did not tell the two apart. */
const usdPerHour = (m: PoolMachine) => Number(m.price_usd_per_hour) / (m.provider === "clore" && m.price_native_per_day == null ? 24 : 1);

/** This month's spend estimate for the pool's machines: their price an hour, over the hours they ran this month. */
export function monthSpendUsd(machines: PoolMachine[], now: number): number {
	const month = monthStart(now);
	let total = 0;
	for (const m of machines) {
		const price = usdPerHour(m);
		if (!Number.isFinite(price) || price <= 0) continue;
		const from = Math.max(month, rentedAt(m) || month);
		let to = m.status === "terminated" ? Math.min(now, Date.parse(m.updated_at ?? "") || now) : now;
		// SaladCloud bills a replica while it runs. One that was stopped or moved keeps its row for a day.
		if (m.provider === "salad" && !isUp(m, now)) to = Math.min(to, reported(m) ? lastHeardAt(m, now) : from + START_TIMEOUT_MS);
		if (to > from) total += (price * (to - from)) / 3_600_000;
	}
	return Math.round(total * 100) / 100;
}

/**
 * How many machines the pool should have. `busy`: how many of the ones up run a job; `waitingSince`: the
 * oldest waiting job (ms) or null, `moreSince` the oldest that one more machine would be given; `activeAt`:
 * the last time a job waited or ran.
 */
export function poolTarget(opts: {
	settings: PoolSettings;
	capped: boolean;
	up: number;
	starting: number;
	busy: number;
	waitingSince: number | null;
	moreSince: number | null;
	activeAt: number | null;
	now: number;
}): number {
	const { settings, now } = opts;
	if (opts.capped) return 0;
	const have = opts.up + opts.starting;
	let want = Math.max(settings.keep, Math.min(have, settings.max));
	// Grow by one when a job has waited a while, everything up is busy, and nothing is on its way.
	if (opts.moreSince !== null && now - opts.moreSince >= GROW_AFTER_MS && opts.starting === 0 && opts.busy >= opts.up) {
		want = Math.min(settings.max, have + 1);
	}
	// Back to "Keep ready" once nothing has waited or run for a while.
	if (opts.waitingSince === null && (opts.activeAt === null || now - opts.activeAt >= SHRINK_AFTER_MS)) want = settings.keep;
	// Nothing ready at all and jobs waiting: at least one, even with keep 0.
	if (opts.waitingSince !== null && want === 0) want = Math.min(1, settings.max);
	return want;
}

/**
 * Which of these silent machines have reported before, and since when upkeep has found each one silent
 * (ms). `before`: the same from the last pass, as kept in the connection's details. One heard from again
 * is not in `silent`, so its time starts over.
 */
function silentMachines(before: string | undefined, silent: PoolMachine[], now: number): Record<string, number> {
	let was: Record<string, unknown> = {};
	try {
		was = JSON.parse(before ?? "{}") as Record<string, unknown>;
	} catch {}
	const out: Record<string, number> = {};
	for (const m of silent) if (reported(m)) out[m.instance_id] = Number(was[m.instance_id]) || now;
	return out;
}

/** Of a pool's machines: those that are kept, those of them that are up, and since when each silent one is known to be. */
function seenNow(all: readonly PoolMachine[], silentBefore: string | undefined, now: number) {
	const alive = all.filter((m) => m.status !== "terminated" && m.enabled !== false);
	const up = alive.filter((m) => isUp(m, now));
	const silentSince = silentMachines(silentBefore, alive.filter((m) => !up.includes(m)), now);
	const backSoon = (m: PoolMachine) => now - (silentSince[m.instance_id] ?? 0) < QUIET_GRACE_MS;
	return {
		alive,
		up,
		silentSince,
		/** Silent for a moment, and expected back. */
		backSoon,
		/** The same, or on its way: counted, so that no other is rented in its place. */
		expected: (m: PoolMachine) =>
			!up.includes(m) && (m.instance_id in silentSince ? backSoon(m) : now - (Date.parse(m.rented_at ?? "") || now) < START_TIMEOUT_MS),
		/** When one was last heard from. One that was turned off takes no step, though it may go on asking until its cancel is confirmed. */
		heardAt: Math.max(0, ...all.filter((m) => !cancelPending(m)).map((m) => lastHeardAt(m, now))),
	};
}

/** What a connection's machines for renders, transcripts and voices can do for a step that waits (house.ts). */
export function machinesNow(details: Readonly<Record<string, string>>, all: readonly PoolMachine[], now: number) {
	const seen = seenNow(all, details.silent, now);
	return {
		up: seen.up.length,
		/** On their way, or expected back. */
		coming: seen.alive.filter(seen.expected).length,
		/** When one was last heard from: now, while one is expected back. */
		heardAt: seen.alive.some(seen.backSoon) ? now : seen.heardAt,
		/** The most there may be at once. */
		most: readPoolSettings(details).max,
		/** When a rental was last refused; 0 when one was made since. */
		refusedAt: details.rentError ? Number(details.rentTriedAt) || 0 : 0,
	};
}

interface BackendRowFull {
	company_id: string | null;
	location_id: string | null;
	/** Only this site's own further accounts have one: its key cannot be opened without it. */
	key_id: string;
	provider: string;
	secret_sealed: string;
	details: Record<string, string> | null;
	status?: string;
	updated_at?: string;
}

const ROW_COLUMNS = "company_id, location_id, key_id, provider, secret_sealed, details, status, updated_at";

function providerLabel(provider: WorkflowPoolProvider): string {
	return provider === "clore" ? "Clore" : "SaladCloud";
}

async function scopeRow(supabase: SupabaseClient, provider: MachineProvider, scope: Scope): Promise<BackendRowFull | null> {
	let q = supabase.from("ghl_workflow_backends").select(ROW_COLUMNS).eq("provider", provider);
	q = onlyScope(q, scope);
	const { data, error } = await q.maybeSingle();
	// Not "none": its machines would be forgotten while they run and are billed.
	if (error) throw new Error(`connection not read: ${error.message}`);
	return (data as BackendRowFull | null) ?? null;
}

/**
 * The connection was removed or the app uninstalled, and its machines are not all confirmed gone
 * (closeScopePoolsForUninstall). Its status says so too, which is written before anything is read.
 */
export function isClosing(row: { status?: string; details: Record<string, string> | null }): boolean {
	return Boolean(row.details?.closing) || row.status === "needs_reconnect";
}

/**
 * Change some of a connection's details: the row is read as it is now, and only the keys `change` answers are written,
 * if nobody else wrote it in between. A pass takes seconds, and what was saved meanwhile (new sizes, a cap, the mark of a
 * close) stays. Answers the connection as it then is; null when it is gone, or `change` answered null for "leave it".
 */
export async function changePoolDetails(
	supabase: SupabaseClient,
	provider: MachineProvider,
	scope: Scope,
	change: (details: Record<string, string>, row: BackendRowFull) => Record<string, string | null> | null,
): Promise<BackendRowFull | null> {
	for (let tries = 0; tries < 5; tries++) {
		const row = await scopeRow(supabase, provider, scope);
		if (!row) return null;
		const before = row.details ?? {};
		const patch = change(before, row);
		if (!patch) return null;
		const details = { ...before };
		for (const [k, v] of Object.entries(patch)) {
			if (v === null) delete details[k];
			else details[k] = v;
		}
		row.details = details;
		if (Object.keys(patch).every((k) => before[k] === details[k])) return row;
		// Always later than what was read, or a write within the same millisecond would not be noticed.
		const at = new Date(Math.max(Date.now(), (Date.parse(row.updated_at ?? "") || 0) + 1)).toISOString();
		const up = supabase.from("ghl_workflow_backends").update({ details, updated_at: at }).eq("provider", provider).eq("updated_at", row.updated_at as string);
		const { data, error } = await onlyScope(up, scope).select("provider");
		if (error) throw new Error(`connection not written: ${error.message}`);
		if (data && data.length > 0) return row;
	}
	throw new Error("connection not written: it changes all the time");
}

/** Whether a connection still has the key it was read with. What was found out with an earlier one is not about it. */
function sameKey(read: BackendRowFull, current: BackendRowFull): boolean {
	const same = (name: string) => read.details?.[name] === current.details?.[name];
	return read.secret_sealed === current.secret_sealed && same(LINKED_USER) && same(LINKED_KEY) && same("linkHash");
}

/**
 * Write what a pass found, if the connection is still `open` with the key it was read with, or still `closing` for what
 * comes of a close. `always`: the close begins.
 */
async function saveDetails(supabase: SupabaseClient, row: BackendRowFull, patch: Record<string, string | null>, when: "open" | "closing" | "always" = "open"): Promise<boolean> {
	const may = (current: BackendRowFull) => when === "always" || (when === "closing" ? isClosing(current) : !isClosing(current) && sameKey(row, current));
	const now = await changePoolDetails(supabase, row.provider as WorkflowPoolProvider, rowScope(row), (_, current) => (may(current) ? patch : null));
	if (!now) return false;
	row.details = now.details;
	return true;
}

/** Forget a connection whose machines are gone, unless a key was saved for it meanwhile. */
async function forget(supabase: SupabaseClient, row: BackendRowFull): Promise<void> {
	const scope = rowScope(row);
	const del = supabase.from("ghl_workflow_backends").delete().eq("provider", row.provider).eq("details->>closing", "1");
	// One that is not deleted now is closed again by the next pass, and then forgotten.
	const { error } = await onlyScope(del, scope);
	if (error) console.warn(`[highlevel-workflows] ${row.provider} connection of ${scope.scope} ${scope.id} not removed:`, error.message);
}

/** Take a connection's one right to rent a machine or make a group. False: another server has it, or the connection is being closed or got another key. */
async function claimChange(supabase: SupabaseClient, row: BackendRowFull, now: number): Promise<boolean> {
	const mine = await changePoolDetails(supabase, row.provider as WorkflowPoolProvider, rowScope(row), (details, current) =>
		isClosing(current) || !sameKey(row, current) || claimed(details, now) ? null : { claimedAt: String(now) },
	);
	if (mine) row.details = mine.details;
	return mine !== null;
}

function claimed(details: Record<string, string> | null | undefined, now: number): boolean {
	return Math.abs(now - (Number(details?.claimedAt) || 0)) < CLAIM_MS;
}

/** Give the right back, with what came of it. False when the connection was closed, removed or given another key meanwhile. */
async function endClaim(supabase: SupabaseClient, row: BackendRowFull, patch: Record<string, string | null>): Promise<boolean> {
	if (await saveDetails(supabase, row, { ...patch, claimedAt: null })) return true;
	await saveDetails(supabase, row, { claimedAt: null }, "closing");
	return false;
}

interface WaitingJob {
	id: string;
	userId: string;
	/** When it began to wait: made, or put back after its machine was lost. */
	since: number;
	/** No machine may take it after this (its stamp, workflow-stamp.ts). */
	until: number;
}

interface PoolJobs {
	waiting: WaitingJob[];
	running: number;
	/** The machines that run one. */
	working: Set<string>;
	/** Whose jobs run. */
	served: Set<string>;
}

/** One pool's own jobs, the running ones first: a long line of another pool's hides none of them. */
async function jobsOf(supabase: SupabaseClient, pool: string, now: number): Promise<PoolJobs> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, status, created_at, args, instance_id")
		.in("status", ["pending", "running"])
		.eq(STAMPED_FOR, pool)
		.order("status", { ascending: false })
		.order("created_at", { ascending: true })
		.limit(1000);
	if (error) throw new Error(`jobs not read: ${error.message}`);
	const out: PoolJobs = { waiting: [], running: 0, working: new Set(), served: new Set() };
	for (const j of (data ?? []) as Array<{ id: string; user_id: string; status: string; created_at: string; args: Record<string, unknown> | null; instance_id: string | null }>) {
		if (j.status === "running") {
			out.running++;
			out.served.add(j.user_id);
			if (j.instance_id) out.working.add(j.instance_id);
			continue;
		}
		const stamp = j.args?.[WORKFLOW_MACHINE_ARG] as { exp?: unknown } | undefined;
		const until = Number(stamp?.exp);
		out.waiting.push({
			id: j.id,
			userId: j.user_id,
			since: Math.max(Date.parse(j.created_at) || now, Number(j.args?.__requeuedAt) || 0),
			until: Number.isFinite(until) ? until : Number.POSITIVE_INFINITY,
		});
	}
	return out;
}

const STAMPED_FOR = `args->${WORKFLOW_MACHINE_ARG}->>instance`;

/** Whether a machine runs a job now. Yes when that cannot be read: it is not cancelled on a guess. */
async function hasJob(supabase: SupabaseClient, instanceId: string): Promise<boolean> {
	const { data, error } = await supabase.from("mcp_jobs").select("id").eq("status", "running").eq("instance_id", instanceId).limit(1);
	return Boolean(error) || (data ?? []).length > 0;
}

/**
 * A pool's machines: those not known to be gone, and those that ended this month or lately, for what they cost and
 * the servers to leave out. Rows are kept for good and one answer holds 1,000, so the two are read on their own.
 */
async function machinesOf(supabase: SupabaseClient, pool: string, now: number): Promise<PoolMachine[]> {
	const rows = () => supabase.from("worker_instances").select("*").like("instance_id", `${pool}-%`);
	const since = new Date(Math.min(monthStart(now), now - AVOID_SERVER_MS)).toISOString();
	const [there, ended] = await Promise.all([
		rows().neq("status", "terminated").limit(1000),
		rows().eq("status", "terminated").gte("updated_at", since).order("updated_at", { ascending: false }).limit(1000),
	]);
	// Not "none": one more would be rented on every pass.
	const error = there.error ?? ended.error;
	if (error) throw new Error(`machines not read: ${error.message}`);
	return [...(there.data ?? []), ...(ended.data ?? [])] as PoolMachine[];
}

export interface PoolDeps {
	rentClore?: typeof rentPoolClore;
	cancelClore?: typeof cancelPoolClore;
	/** Their account at Clore, for the orders in it. */
	clore?: (apiKey: string) => Pick<CloreClient, "myOrders">;
	salad?: typeof saladApi;
	/** Whether their machines can pull our media image (mediaImageReady). */
	mediaReady?: () => Promise<boolean | null>;
	/** Make a SaladCloud group for a pool (prepareSaladGroup). */
	prepareSalad?: typeof prepareSaladGroup;
}

/**
 * The sizes a scope's pools are kept at. While paid runs are switched off nobody can buy one, so this
 * site's own pool keeps no machine ready. "At most" stays, for the runs under way.
 */
function settingsOf(scope: Scope, details: Record<string, string> | null): PoolSettings {
	const settings = readPoolSettings(details);
	// Settings this server has not read yet say "off" for a switch that may be on.
	return isHouseScope(scope) && siteSettingsLoaded() && !siteSettings().workflowPaid ? { ...settings, keep: 0, mediaKeep: 0 } : settings;
}

/** Whether this is an account of this site's own that its owner switched off: it takes no step and keeps no machine. */
function switchedOff(scope: Scope, provider: WorkflowPoolProvider): boolean {
	return isHouseScope(scope) && siteSettings().workflowPaidAccounts?.rules?.[accountRef(provider, splitKeyedScopeId(scope.id).keyId)]?.off === true;
}

interface PoolReport {
	pool: string;
	want: number;
	have: number;
	action: string;
}

/** One upkeep pass. */
interface Pass {
	supabase: SupabaseClient;
	now: number;
	deps: PoolDeps;
	out: PoolReport[];
	/** Asked at most once a pass, and only when a media machine is wanted or kept. */
	mediaReady: () => Promise<boolean | null>;
	/** This site's own machine accounts that a paid run can start at now; null: not known. Asked at most once a pass, and only when one is to keep a machine ready. */
	startsAt: () => Promise<ReadonlySet<string> | null>;
}

/** When this server last began on a connection: those it left longest come first, so that a slow one is not always in front. */
const lastKept = new Map<string, number>();

/**
 * Upkeep for every scope's Clore and SaladCloud pool: keep the machines it should have, add one when work
 * waits, let extras go when quiet, hold to the monthly cap, and fail jobs nothing could take. An error in
 * one scope's pool is logged, and the others are kept up all the same. `only`: just the connection that
 * this pool belongs to.
 */
export async function runWorkflowPools(supabase: SupabaseClient, now = Date.now(), deps: PoolDeps = {}, only?: string): Promise<PoolReport[]> {
	let image: Promise<boolean | null> | null = null;
	let starts: Promise<ReadonlySet<string> | null> | null = null;
	const pass: Pass = {
		supabase,
		now,
		deps,
		out: [],
		mediaReady: () => (image ??= (deps.mediaReady ?? mediaImageReady)().catch(() => null)),
		startsAt: () => (starts ??= loadHouse(supabase).then((house) => startableAccounts(house, siteSettings().workflowPaidPrices), () => null)),
	};
	const { data, error } = await supabase.from("ghl_workflow_backends").select(ROW_COLUMNS).in("provider", ["clore", "salad"]);
	if (error) {
		console.warn("[highlevel-workflows] pools not kept up, their connections could not be read:", error.message);
		return pass.out;
	}
	const has = (row: BackendRowFull, pool: string) => POOL_FAMILIES.some((family) => poolFor(row.provider as WorkflowPoolProvider, family, rowScope(row)) === pool);
	const rows = ((data ?? []) as BackendRowFull[]).filter((row) => only === undefined || has(row, only));
	if (only === undefined) {
		await failLeftJobs(supabase, rows, now).catch((e) => console.warn("[highlevel-workflows] steps left without a connection not ended:", e instanceof Error ? e.message : e));
	}

	const nameOf = (row: BackendRowFull) => `${row.provider} pool of ${rowScope(row).scope} ${rowScope(row).id}`;
	const queue = [...rows].sort((a, b) => (lastKept.get(nameOf(a)) ?? 0) - (lastKept.get(nameOf(b)) ?? 0));
	const lane = async () => {
		for (let row = queue.shift(); row; row = queue.shift()) {
			lastKept.set(nameOf(row), Date.now());
			try {
				await keepUp(pass, row);
			} catch (e) {
				console.warn(`[highlevel-workflows] ${nameOf(row)} not kept up:`, e instanceof Error ? e.message : e);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(LANES, rows.length) }, lane));
	return pass.out;
}

/** Pools that steps wait for though nobody has a connection for them, and since when this server has seen it. */
const leftSince = new Map<string, number>();

/**
 * End the steps that wait for the machines of a connection that is gone. Not at first sight: a key that is replaced
 * is gone for a moment too.
 */
async function failLeftJobs(supabase: SupabaseClient, rows: readonly BackendRowFull[], now: number): Promise<void> {
	const kept = rows.flatMap((row) => POOL_FAMILIES.map((family) => poolFor(row.provider as WorkflowPoolProvider, family, rowScope(row))));
	const left = new Map<string, Array<Pick<WaitingJob, "id" | "since">>>();
	for (const provider of ["clore", "salad"] as const) {
		let q = supabase.from("mcp_jobs").select("id, created_at, args").eq("status", "pending").like(STAMPED_FOR, `${WORKFLOW_MACHINE_PREFIX}${provider}-%`);
		if (kept.length > 0) q = q.not(STAMPED_FOR, "in", `(${kept.join(",")})`);
		const { data, error } = await q.limit(1000);
		if (error) throw new Error(error.message);
		for (const j of (data ?? []) as Array<{ id: string; created_at: string; args: Record<string, unknown> | null }>) {
			const pool = (j.args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | undefined)?.instance;
			if (typeof pool !== "string" || !isWorkflowPoolId(pool)) continue;
			left.set(pool, [...(left.get(pool) ?? []), { id: j.id, since: Date.parse(j.created_at) || now }]);
		}
	}
	for (const pool of leftSince.keys()) if (!left.has(pool)) leftSince.delete(pool);
	for (const [pool, jobs] of left) {
		const since = leftSince.get(pool) ?? now;
		leftSince.set(pool, since);
		const over = now - since >= 60_000 ? jobs : jobs.filter((j) => now - j.since >= POOL_JOB_WAIT_MS);
		if (over.length === 0) continue;
		const label = providerLabel(pool.startsWith(`${WORKFLOW_MACHINE_PREFIX}clore-`) ? "clore" : "salad");
		await endSteps(
			supabase,
			pool,
			over.map((j) => j.id),
			`${label} was disconnected before one of its machines took this step, so it did not run. Connect ${label} again in the app's settings, then run it again.`,
			now,
		);
	}
}

/** A connection being kept up, and what the pass knows of it. */
interface Kept {
	row: BackendRowFull;
	provider: WorkflowPoolProvider;
	scope: Scope;
	label: string;
	key: string;
	settings: PoolSettings;
	/** Its month's rent is at its cap, or its owner switched it off: no machine is kept, and no step waits for one. */
	capped: boolean;
	/** Details written once its pools are done. */
	noted: Record<string, string | null>;
	/** End steps that wait for one of its pools, with a reason. */
	fail: (family: WorkflowPoolFamily, ids: string[], why: string) => Promise<unknown>;
}

async function keepUp(pass: Pass, row: BackendRowFull): Promise<void> {
	const { supabase, now, deps } = pass;
	const provider = row.provider as WorkflowPoolProvider;
	const scope = rowScope(row);
	const label = providerLabel(provider);
	const editor = poolFor(provider, "editor", scope);
	const jobs = new Map<WorkflowPoolFamily, PoolJobs>();
	for (const family of POOL_FAMILIES) jobs.set(family, await jobsOf(supabase, poolFor(provider, family, scope), now));
	const fail = (family: WorkflowPoolFamily, ids: string[], why: string) => endSteps(supabase, poolFor(provider, family, scope), ids, why, now);
	/** End what waits for any of its pools; `waited`: only what has waited that long. */
	const failAll = async (why: string, waited = Number.NEGATIVE_INFINITY) => {
		for (const [family, { waiting }] of jobs) {
			const ids = waiting.filter((w) => now - w.since >= waited).map((w) => w.id);
			if (ids.length > 0) await fail(family, ids, why);
		}
	};

	// Nothing is rented or resized here any more. The close is tried again until the provider confirms it, and
	// only then is the connection forgotten.
	if (isClosing(row)) {
		await failAll(`Your ${label} machines for HighLevel workflows are being closed (${label} was disconnected or the app was uninstalled), so this step did not run.`);
		if (now - (Number(row.details?.closeTriedAt) || 0) < CANCEL_RETRY_MS) return;
		// Read as closing, and connected again since: nothing to close.
		if (!(await saveDetails(supabase, row, { closing: "1", closeTriedAt: String(now) }, "closing"))) return;
		const { left, elsewhere } = await closePool(supabase, provider, scope, await openKey(supabase, row), row.details, deps, now);
		if (elsewhere) console.warn(`[highlevel-workflows] ${label} of ${scope.scope} ${scope.id} is closed: ${elsewhere}`);
		if (left === 0) await forget(supabase, row);
		pass.out.push({ pool: editor, want: 0, have: left, action: left === 0 ? "closed" : `closing: ${left} not confirmed` });
		return;
	}

	const key = await openKey(supabase, row);
	if (key === null) {
		// Their key cannot be opened: removed from the account it was linked from, or it needs connecting again.
		// Nothing can be rented, resized or cancelled with it.
		const since = Number(row.details?.keyLostAt) || now;
		if (now - since < KEY_LOST_MS) {
			await saveDetails(supabase, row, { keyLostAt: String(since) });
			return;
		}
		await failAll(
			`The ${label} key connected for HighLevel workflows could not be read (it was removed, or needs connecting again), so this step did not run. Connect ${label} again in the app's settings, then run it again.`,
		);
		const there = (await Promise.all(POOL_FAMILIES.map((family) => machinesOf(supabase, poolFor(provider, family, scope), now)))).flat().filter(isRented);
		const groups = POOL_FAMILIES.filter((family) => Number(row.details?.[familyKey(family, "replicas")]) > 0).map((family) => row.details?.[familyKey(family, "group")]);
		const billed = provider === "clore" ? (there.length ? `${orderNames(there)} at Clore` : "") : groups.length ? `container group${groups.length === 1 ? "" : "s"} ${groups.join(", ")} at SaladCloud` : "";
		await saveDetails(supabase, row, {
			note: `The ${label} key for these machines could not be read (it was removed, or needs connecting again). Nothing is rented, resized or cancelled, and waiting steps fail, until it is connected again.${billed ? ` Until then you go on paying for ${billed}: end what you no longer need there.` : ""}`,
		});
		return;
	}

	const machines = new Map<WorkflowPoolFamily, PoolMachine[]>();
	for (const family of POOL_FAMILIES) machines.set(family, await machinesOf(supabase, poolFor(provider, family, scope), now));
	const everyMachine = [...machines.values()].flat();
	const seenTo = Number(row.details?.endsSeenTo) || 0;
	let endsSeenTo = seenTo;
	if (provider === "clore") {
		const clore = (deps.clore ?? ((k: string) => new CloreClient(k)))(key);
		const problem = await otherAccount(supabase, row, clore, key, everyMachine, now);
		if (problem) {
			await saveDetails(supabase, row, { note: `Clore did not list the orders of the key that was connected last (${problem}). Until it does, no machine is rented or cancelled.`.slice(0, 500) });
			await failAll("Clore did not accept the key connected for HighLevel workflows, or did not answer, for 3 hours, so this step did not run. Check the key in the app's settings, then run it again.", POOL_JOB_WAIT_MS);
			return;
		}
		await confirmRentals(supabase, clore, everyMachine, now);
		endsSeenTo = await findStillListed(supabase, clore, everyMachine, seenTo, now);
	}
	// The cap is for the connection as a whole.
	const settings = settingsOf(scope, row.details);
	// Its limit of runs is reached, or every job that has a price keeps to other accounts: a machine kept ready would wait for nothing. "At most" stays, for the steps it has.
	if (settings.keep > 0 && isHouseScope(scope) && (await pass.startsAt())?.has(accountRef(provider, splitKeyedScopeId(scope.id).keyId)) === false) settings.keep = 0;
	const spend = monthSpendUsd(everyMachine, now);
	const capped = settings.cap !== null && spend >= settings.cap;
	const told = now - (Number(row.details?.otherAccountAt) || 0) > OTHER_ACCOUNT_MS;
	const still = await saveDetails(supabase, row, {
		...(told ? { otherAccountNote: null, otherAccountAt: null } : {}),
		...(endsSeenTo > seenTo ? { endsSeenTo: String(endsSeenTo) } : {}),
		keyLostAt: null,
		spendUsd: String(spend),
		spendMonth: spendMonthOf(now),
		note: capped ? `This month's ${label} spend (about $${spend}) reached the $${settings.cap} cap: machines are stopped until next month or a higher cap.` : null,
	});
	// Closed, removed or given another key since it was read: the next pass finds it as it is then.
	if (!still) return;
	const kept: Kept = { row, provider, scope, label, key, settings, capped: capped || switchedOff(scope, provider), noted: {}, fail };
	try {
		for (const family of POOL_FAMILIES) await keepPool(pass, kept, family, machines.get(family) ?? [], jobs.get(family) as PoolJobs);
	} finally {
		await saveDetails(supabase, row, kept.noted);
	}
}

async function openKey(supabase: SupabaseClient, row: BackendRowFull): Promise<string | null> {
	try {
		return await openRowSecret(supabase, row);
	} catch {
		return null;
	}
}

/** Tells one key of a connection from the next: its details name the one that the machines here are rented with (`keyMark`). */
export function keyMark(key: string): string {
	return createHash("sha256").update(`workflow pool key:${key}`).digest("hex").slice(0, 16);
}

const isRented = (m: PoolMachine) => m.status !== "terminated";
const hasNumber = (m: PoolMachine) => Number(m.provider_order_id) > 0;

/** How its renter finds each machine's order at Clore. One that Clore did not confirm has no number here. */
function orderNames(machines: readonly PoolMachine[]): string {
	return `order${machines.length === 1 ? "" : "s"} ${machines.map((m) => (hasNumber(m) ? `#${m.provider_order_id}` : `on server ${m.provider_server_id ?? "unknown"}`)).join(", ")}`;
}

/** What the settings page says about machines left in another account, after what it still says of an earlier one. */
function leftElsewhere(details: Record<string, string> | null | undefined, text: string, now: number): Record<"otherAccountNote" | "otherAccountAt", string> {
	const earlier = details?.otherAccountNote;
	return { otherAccountNote: (earlier && earlier !== text ? `${earlier} ${text}` : text).slice(-3000), otherAccountAt: String(now) };
}

/**
 * Machines can be cancelled only in the account that rents them, and the key may be another one by now: replaced here,
 * or by the person it is linked from. Clore lists an account's orders for any key of it. When the list of a new key has
 * none of the machines' orders, they are another account's: this answers what to tell about them, and null otherwise.
 * Throws when Clore does not say.
 */
async function inOtherAccount(clore: Pick<CloreClient, "myOrders">, rented: readonly PoolMachine[], now: number): Promise<string | null> {
	if (rented.length === 0) return null;
	const orders = await clore.myOrders();
	if (rented.some((m) => liveOrder(orders, m))) return null;
	if (!rented.some((m) => now - rentedAt(m) >= ORDER_LISTED_MS)) throw new Error("an order made a few minutes ago may not be in its list yet");
	return `The Clore key was replaced, and this one's account does not have the machines rented with the earlier one. They may still be billed there: sign in to that Clore account and end ${orderNames(rented)}.`;
}

/**
 * A key that is read for the first time: machines in another account than its own are let go of here, and the settings
 * page names the orders to end there. Answers why Clore did not say, or null when it is known.
 */
async function otherAccount(supabase: SupabaseClient, row: BackendRowFull, clore: Pick<CloreClient, "myOrders">, key: string, machines: PoolMachine[], now: number): Promise<string | null> {
	const mark = keyMark(key);
	const had = row.details?.keyMark;
	if (had === mark) return null;
	// Without a mark no other key is known: the first pass of a connection only writes it down.
	const rented = had ? machines.filter(isRented) : [];
	let text: string | null;
	try {
		text = await inOtherAccount(clore, rented, now);
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
	// The note first: it is the only place that still names the orders.
	const saved = await saveDetails(supabase, row, { keyMark: mark, ...(text ? leftElsewhere(row.details, text, now) : {}) });
	if (!text) return null;
	if (!saved) throw new Error("the connection was changed meanwhile");
	for (const m of rented) {
		await markTerminated(supabase, m.instance_id, now);
		Object.assign(m, { status: "terminated", enabled: false, updated_at: new Date(now).toISOString() });
	}
	return null;
}

/**
 * A key is about to take the place of a scope's Clore key. Machines that the new key's account does not list are
 * cancelled with the old key first, because afterwards nothing here could. One that Clore does not confirm stays, turned
 * off, and the first pass with the new key says which order it is (otherAccount). Throws when Clore does not list the
 * new key's orders.
 */
export async function leaveCloreAccount(supabase: SupabaseClient, scope: Scope, newKey: string, deps: PoolDeps = {}, now = Date.now()): Promise<void> {
	const row = await scopeRow(supabase, "clore", scope);
	const oldKey = row ? await openKey(supabase, row) : null;
	if (!oldKey || oldKey === newKey) return;
	const rented: PoolMachine[] = [];
	for (const family of POOL_FAMILIES) {
		const { data, error } = await supabase.from("worker_instances").select("*").like("instance_id", `${poolFor("clore", family, scope)}-%`).neq("status", "terminated");
		if (error) throw new Error(`machines not read: ${error.message}`);
		rented.push(...((data ?? []) as PoolMachine[]));
	}
	if (rented.length === 0) return;
	const orders = await (deps.clore ?? ((k: string) => new CloreClient(k)))(newKey).myOrders();
	if (rented.some((m) => liveOrder(orders, m))) return;
	for (const m of rented) await (deps.cancelClore ?? cancelPoolClore)(supabase, m, oldKey, undefined, now);
}

/**
 * SaladCloud is about to be connected with another organization or project: the groups made in the earlier one go first,
 * with its key. Nothing here would look after them any more, and a group runs until somebody deletes it. Answers the
 * details to keep with the new connection: what the settings page says about a group that could not be deleted.
 */
export async function leaveSaladProject(supabase: SupabaseClient, scope: Scope, next: { organization: string; project: string }, deps: PoolDeps = {}, now = Date.now()): Promise<Record<string, string>> {
	const row = await scopeRow(supabase, "salad", scope);
	const organization = row?.details?.organization;
	if (!row || !organization) return {};
	const { project } = readPoolSettings(row.details);
	if (organization === next.organization && project === next.project) return {};
	const key = await openKey(supabase, row);
	const { left } = await closePool(supabase, "salad", scope, key, row.details, deps, now);
	if (left === 0) return {};
	const groups = POOL_FAMILIES.map((family) => row.details?.[familyKey(family, "group")]).filter(Boolean).join(", ");
	return leftElsewhere(
		row.details,
		`SaladCloud was connected with another organization or project, and SaladCloud did not confirm that the machines of the earlier one are gone. They may still be billed there: open project ${project} of organization ${organization} in SaladCloud's portal and delete ${groups}.`,
		now,
	);
}

/**
 * A checked key is about to become a scope's connection, its first or in the place of another. What a person chose for
 * the machines stays unless it was typed anew, and machines in an account that the new key does not reach are ended with
 * the earlier one. Answers the details to keep, or why the key is not to be saved; `undo` takes back what was made at
 * SaladCloud, for a connection that is not saved after all.
 */
export async function connectPool(
	supabase: SupabaseClient,
	provider: WorkflowPoolProvider,
	scope: Scope,
	next: { key: string; organization?: string; typed: Record<string, unknown> },
	deps: PoolDeps = {},
	now = Date.now(),
): Promise<{ details: Record<string, string>; undo?: () => Promise<void> } | { error: string }> {
	try {
		const row = await scopeRow(supabase, provider, scope);
		const before = row?.details ?? {};
		const sizes = poolSizes(scope, next.typed, before);
		if ("error" in sizes) return sizes;
		const details = { ...some(before, ["spendUsd", "spendMonth", "otherAccountNote", "otherAccountAt"]), ...sizes.details };
		if (provider === "clore") {
			await leaveCloreAccount(supabase, scope, next.key, deps, now);
			if (!row) return { details };
			// Still the earlier key's: the first pass with another one looks where the machines are (otherAccount).
			const oldKey = await openKey(supabase, row);
			return { details: { ...details, keyMark: before.keyMark ?? (oldKey ? keyMark(oldKey) : "unread") } };
		}
		const settings = readPoolSettings(details);
		const place = { organization: next.organization ?? "", project: settings.project };
		// Made before the earlier one goes: SaladCloud's keys cannot be checked, and a wrong one, or a wrong name, must
		// not cost anybody the machines they have.
		const same = before.organization === place.organization && readPoolSettings(before).project === place.project;
		// Their group in one project has one name: the new one took the place of the earlier connection's, which stays
		// when the new key is not saved. Its next pass makes the group again.
		const lostGroup = async (why: string) => {
			if (!same) return;
			await changePoolDetails(supabase, provider, scope, () => ({ group: null, replicas: null, linkHash: null, rentError: why.slice(0, 300), rentTriedAt: String(now) })).catch((e) =>
				console.warn(`[highlevel-workflows] salad connection of ${scope.scope} ${scope.id} not written:`, e instanceof Error ? e.message : e),
			);
		};
		const made = await (deps.prepareSalad ?? prepareSaladGroup)({ apiKey: next.key, organization: place.organization, settings, scope });
		if ("error" in made) {
			if (made.gone) await lostGroup(made.error);
			return { error: made.error };
		}
		const api = (deps.salad ?? saladApi)(next.key, place.organization, place.project);
		const undo = async () => {
			await api.remove(made.details.group).catch(() => undefined);
			await lostGroup("Another key was not saved, and the machines of this one were ended for it. They are started again.");
		};
		try {
			const left = await leaveSaladProject(supabase, scope, place, deps, now);
			// A media group here from before links with a code that goes with the earlier connection. It is deleted, and
			// upkeep makes a new one when AI images and video are wanted. One that stays is kept with this connection:
			// nothing else would size it.
			const media = ["group", "gpu", "gpuUsdPerHour", "replicas", "linkHash"].map((k) => familyKey("media", k));
			const stays = await api.remove(saladGroupName(scope, "media")).then(
				() => ({}),
				() => (same ? some(before, media) : {}),
			);
			return { details: { ...details, ...stays, ...made.details, ...left }, undo };
		} catch (e) {
			await undo();
			throw e;
		}
	} catch (e) {
		return { error: `The key was not saved: ${siteName()} could not find out what is rented with the earlier one (${e instanceof Error ? e.message : String(e)}). Try again in a minute.` };
	}
}

/** Some of a connection's details, those it has. */
function some(details: Record<string, string>, names: readonly string[]): Record<string, string> {
	return Object.fromEntries(names.filter((k) => details[k] !== undefined).map((k) => [k, details[k]]));
}

/** Other sizes or another cap for a scope's machines. The next pass rents, cancels or scales to them. An error message, or null. */
export async function resizePool(supabase: SupabaseClient, provider: WorkflowPoolProvider, scope: Scope, typed: Record<string, unknown>): Promise<string | null> {
	let problem: string | null = "Connect it first.";
	try {
		await changePoolDetails(supabase, provider, scope, (details, row) => {
			if (isClosing(row)) return null;
			const sizes = poolSizes(scope, { ...typed, project: undefined }, details);
			problem = "error" in sizes ? sizes.error : null;
			return "error" in sizes ? null : { ...sizes.details, cap: sizes.details.cap ?? null };
		});
		return problem;
	} catch (e) {
		return `The sizes were not saved (${e instanceof Error ? e.message : String(e)}). Try again in a minute.`;
	}
}

/** One pool in a pass: what sizing it needs. */
interface PoolNow {
	family: WorkflowPoolFamily;
	pool: string;
	all: PoolMachine[];
	alive: PoolMachine[];
	up: PoolMachine[];
	/** On its way, or silent for a moment and expected back: counted, so that no other is rented in its place. */
	expected: (m: PoolMachine) => boolean;
	/** A machine keeps its people's pages open when their jobs are done, so `contexts` says nothing here. */
	working: (m: PoolMachine) => boolean;
	want: number;
	have: number;
}

async function keepPool(pass: Pass, c: Kept, family: WorkflowPoolFamily, all: PoolMachine[], jobs: PoolJobs): Promise<void> {
	const { now } = pass;
	const { row, provider, label, settings, capped, noted } = c;
	const pool = poolFor(provider, family, c.scope);
	const k = (name: string) => familyKey(family, name);
	const sizes = familySettings(settings, family);
	const { alive, up, silentSince, backSoon, expected, heardAt: lastUp } = seenNow(all, row.details?.[k("silent")], now);
	noted[k("silent")] = Object.keys(silentSince).length ? JSON.stringify(silentSince) : null;

	// AI images and video only once their machines can pull our media image, and only when asked for.
	const mediaWanted = family === "media" && sizes.max > 0 && (sizes.keep > 0 || jobs.waiting.length > 0 || alive.length > 0);
	const ready = mediaWanted ? await pass.mediaReady() : true;
	if (family === "media" && ready !== null) {
		noted.mediaNote = ready ? null : "AI images and video on these machines wait for our media image to be published; nothing is rented for them yet.";
	}

	// Steps that nothing will take end first, so that no machine is rented for one of them. The wait for a machine
	// counts from when one was last heard from, and not while one is expected back.
	const nothingComes = up.length === 0 && !alive.some(backSoon);
	const what = family === "media" ? "AI images and video machine" : "machine";
	const over = (j: WaitingJob): string | null => {
		if (j.until <= now) return `This step waited a day for one of your ${label} machines, the longest a step can wait, so it did not run. Allow more machines at most in the app's settings, then run it again.`;
		// At the cap also while a machine finishes its job: it would take the next one, and never be idle.
		if (capped) return `Your ${label} machines for HighLevel workflows reached this month's $${settings.cap} cap, so this step did not run. Raise the cap in the app's settings, then run it again.`;
		if (up.length > 0) return null;
		if (sizes.max === 0) return `AI images and video are off for your ${label} machines (At most is 0 in the app's settings), so this step did not run. Allow at least one, or connect Hugging Face for them, then run it again.`;
		if (ready === false) return `AI images and video on your ${label} machines are not available yet, so this step did not run and nothing was rented. Connect Hugging Face for them meanwhile, then run it again.`;
		if (nothingComes && now - Math.max(j.since, lastUp) >= POOL_JOB_WAIT_MS) {
			return `No ${label} ${what} of yours for HighLevel workflows came online within 3 hours, so this step did not run. Check your ${label} account (balance, available machines), then run it again.`;
		}
		return null;
	};
	const failing = new Map<string, string[]>();
	const waiting: WaitingJob[] = [];
	for (const j of jobs.waiting) {
		const why = over(j);
		if (why) failing.set(why, [...(failing.get(why) ?? []), j.id]);
		else waiting.push(j);
	}
	for (const [why, ids] of failing) await c.fail(family, ids, why);

	const active = waiting.length > 0 || jobs.running > 0;
	if (active) noted[k("activeAt")] = String(now);
	// SaladCloud keeps the number of replicas that was asked for. One it moves links again as another machine, while the
	// row of the old one is still there: rows say who is up, not how many there are.
	const asked = Number(row.details?.[k("replicas")]) || 0;
	const upNow = provider === "salad" ? Math.min(up.length, asked) : up.length;
	const starting = provider === "salad" ? asked - upNow : alive.filter(expected).length;
	const have = upNow + starting;
	const working = (m: PoolMachine) => jobs.working.has(m.instance_id);
	const oldest = (list: WaitingJob[]) => (list.length ? Math.min(...list.map((j) => j.since)) : null);
	// All of one account's editor work runs on one machine (lib/fleet/scheduler.ts), so its next step waits for that one.
	const forOneMore = family === "editor" ? waiting.filter((j) => !jobs.served.has(j.userId)) : waiting;
	const want =
		ready === null
			? have
			: ready === false
				? 0
				: poolTarget({
						settings: sizes,
						capped,
						up: upNow,
						starting,
						busy: Math.min(up.filter(working).length, upNow),
						waitingSince: oldest(waiting),
						moreSince: oldest(forOneMore),
						activeAt: active ? now : Number(row.details?.[k("activeAt")]) || null,
						now,
					});
	const p: PoolNow = { family, pool, all, alive, up, expected, working, want, have };
	const action = provider === "clore" ? await sizeClore(pass, c, p) : await sizeSalad(pass, c, p);
	pass.out.push({ pool, want, have, action });
}

/** Clore's servers that were rented here lately and never brought our image up. */
function deadServers(all: readonly PoolMachine[], now: number): string[] {
	return all
		.filter((m) => m.enabled === false && !reported(m) && now - rentedAt(m) < AVOID_SERVER_MS && (Date.parse(m.updated_at ?? "") || 0) - rentedAt(m) >= START_TIMEOUT_MS)
		.map((m) => String(m.provider_server_id ?? ""))
		.filter(Boolean);
}

async function sizeClore(pass: Pass, c: Kept, p: PoolNow): Promise<string> {
	const { supabase, now, deps } = pass;
	const { row, key, noted } = c;
	const { family, all, alive, up, expected, working, want, have } = p;
	const k = (name: string) => familyKey(family, name);
	// A cancel Clore did not confirm leaves its machine off (cancelPending) and counted as theirs. Each is asked for
	// again, once per CANCEL_RETRY_MS for the pool, not on every pass.
	let unconfirmed = 0;
	let tried = false;
	/** Turn a machine off, then cancel it: off, it takes no further job, and one it took since this pass began ends first. */
	const letGo = async (m: PoolMachine): Promise<boolean> => {
		if (m.enabled !== false && !(await turnOff(supabase, m.instance_id, "being cancelled"))) return false;
		if (await hasJob(supabase, m.instance_id)) return false;
		tried = true;
		if ((await (deps.cancelClore ?? cancelPoolClore)(supabase, m, key, undefined, now)) === false) unconfirmed++;
		return true;
	};
	const again = now - (Number(row.details?.[k("cancelTriedAt")]) || 0) >= CANCEL_RETRY_MS;
	for (const m of all.filter(cancelPending)) {
		if (working(m)) continue;
		if (again) await letGo(m);
		else unconfirmed++;
	}
	// Rentals that ended at Clore, never reported in, or stayed silent too long are retired here. One that
	// went silent with a job waits for the job's end, which the sweep of stalled jobs brings if it is gone.
	for (const m of alive) {
		const ended = m.expire_at && Date.parse(m.expire_at) <= now && !(working(m) && isUp(m, now));
		const lost = !isUp(m, now) && !working(m) && !expected(m);
		if (ended || lost) await letGo(m);
	}
	let action = "none";
	if (have < want) {
		action = await rentOne(pass, c, p);
	} else if (have > want) {
		// The newest idle one goes first. A machine that runs a job is never cancelled, at the cap neither:
		// a later pass finds it idle.
		const idle = [...up, ...alive.filter(expected)].filter((m) => !working(m)).sort((a, b) => rentedAt(b) - rentedAt(a));
		let gone = 0;
		for (const m of idle.slice(0, have - want)) if (await letGo(m)) gone++;
		if (gone) action = `cancelled ${gone}`;
	}
	noted[k("cancelError")] =
		unconfirmed > 0
			? `Clore did not confirm the cancel of ${unconfirmed} ${family === "media" ? "AI images and video " : ""}machine${unconfirmed === 1 ? "" : "s"}. We try again every few minutes; until then ${unconfirmed === 1 ? "it" : "they"} may still be billed, so check your orders on Clore.`
			: null;
	if (tried && unconfirmed > 0) noted[k("cancelTriedAt")] = String(now);
	return action;
}

/** Rent one more machine. One server does it at a time: two that both saw one missing would both rent. */
async function rentOne(pass: Pass, c: Kept, p: PoolNow): Promise<string> {
	const { supabase, now, deps } = pass;
	const { row, key } = c;
	const k = (name: string) => familyKey(p.family, name);
	// A rental Clore refused (an empty balance, nothing on the market) is not asked for again
	// on every pass: the pool waits RENT_RETRY_MS, and the settings page keeps the reason.
	const lastError = row.details?.[k("rentError")];
	const waitMs = RENT_RETRY_MS - (now - (Number(row.details?.[k("rentTriedAt")]) || 0));
	if (lastError && waitMs > 0) return `rent waits ${Math.ceil(waitMs / 60_000)} min after: ${lastError}`;
	if (!(await claimChange(supabase, row, now))) return "another server rents";
	let rented: { instanceId: string } | { error: string } | null = null;
	try {
		const known = new Set(p.all.map((m) => m.instance_id));
		const there = await machinesOf(supabase, p.pool, now);
		if (there.every((m) => m.status === "terminated" || known.has(m.instance_id))) {
			rented = await (deps.rentClore ?? rentPoolClore)(supabase, { pool: p.pool, apiKey: key, now, family: p.family, avoid: deadServers(there, now) });
		}
	} catch (e) {
		await endClaim(supabase, row, {});
		throw e;
	}
	if (!rented) {
		await endClaim(supabase, row, {});
		return "another server rented";
	}
	const failed = "error" in rented ? rented.error : null;
	const open = await endClaim(supabase, row, { [k("rentError")]: failed?.slice(0, 300) ?? null, [k("rentTriedAt")]: failed ? String(now) : null });
	if ("error" in rented) return `rent failed: ${rented.error}`;
	if (open) return `rented ${rented.instanceId}`;
	// The connection was closed while the order was made: nobody would look after this machine.
	const id = rented.instanceId;
	const made = (await machinesOf(supabase, p.pool, now)).find((m) => m.instance_id === id);
	if (made) await (deps.cancelClore ?? cancelPoolClore)(supabase, made, key, undefined, now);
	return `rented ${id} and gave it back: the connection was closed meanwhile`;
}

/** Start a stopped group. An error counts only while it is stopped: the answer to an earlier start may have been lost. */
async function startGroup(api: ReturnType<typeof saladApi>, group: string): Promise<void> {
	try {
		await api.start(group);
	} catch (e) {
		const status = (await api.getGroup(group))?.current_state?.status;
		if (!status || status === "stopped") throw e;
	}
}

async function sizeSalad(pass: Pass, c: Kept, p: PoolNow): Promise<string> {
	const { supabase, now, deps } = pass;
	const { row, key, settings, noted } = c;
	const k = (name: string) => familyKey(p.family, name);
	// A replica moved to another computer leaves its old row: one quiet for a day is retired, as of its last report.
	for (const m of p.alive) {
		const last = Math.max(lastHeardAt(m, now), rentedAt(m));
		if (!isUp(m, now) && now - last > 24 * 3600_000) await markTerminated(supabase, m.instance_id, last);
	}
	const organization = row.details?.organization ?? "";
	if (!organization) return "none";
	const api = (deps.salad ?? saladApi)(key, organization, settings.project);
	// The media pool's group is made the first time it is wanted (its image public by then), and one that was lost
	// while connecting anew is made again. By one server at a time: a second one would put its own link code in the
	// place of the first one's.
	if (!row.details?.[k("group")] && p.want > 0) {
		const lastError = row.details?.[k("rentError")];
		const waitMs = RENT_RETRY_MS - (now - (Number(row.details?.[k("rentTriedAt")]) || 0));
		if (lastError && waitMs > 0) return `group waits ${Math.ceil(waitMs / 60_000)} min after: ${lastError}`;
		if (!(await claimChange(supabase, row, now))) return "another server makes the group";
		if (row.details?.[k("group")]) {
			await endClaim(supabase, row, {});
		} else {
			let made: Awaited<ReturnType<typeof prepareSaladGroup>>;
			try {
				made = await (deps.prepareSalad ?? prepareSaladGroup)({ apiKey: key, organization, settings: { ...settings, keep: 0, mediaKeep: 0 }, scope: c.scope, family: p.family });
			} catch (e) {
				await endClaim(supabase, row, {});
				throw e;
			}
			if ("error" in made) {
				await endClaim(supabase, row, { [k("rentError")]: made.error.slice(0, 300), [k("rentTriedAt")]: String(now) });
				return `group failed: ${made.error}`;
			}
			if (!(await endClaim(supabase, row, { ...made.details, [k("rentError")]: null, [k("rentTriedAt")]: null }))) {
				await api.remove(made.details[k("group")]);
				return "group made and deleted: the connection was closed meanwhile";
			}
		}
	}
	const group = row.details?.[k("group")];
	if (!group) return "none";
	const asked = Number(row.details?.[k("replicas")] ?? Number.NaN);
	const since = Number(row.details?.[k("smallerSince")]) || now;
	noted[k("smallerSince")] = null;
	if (asked === p.want) return "none";
	// SaladCloud chooses which replica goes, so the group is made smaller when none of them runs a job, or after an hour of waiting for that.
	if (p.want < asked && now - since < SHRINK_WAIT_MS && (await jobsOf(supabase, p.pool, now)).running > 0) {
		noted[k("smallerSince")] = String(since);
		return "smaller once its job is over";
	}
	try {
		await api.setReplicas(group, p.want);
		if (p.want > 0 && !(asked > 0)) await startGroup(api, group);
		if (p.want === 0) {
			await api.stop(group).catch(() => undefined);
			// Every computer it ran on is somebody else's again. One that it runs on later links anew (linkPoolReplica).
			for (const m of p.alive) await markTerminated(supabase, m.instance_id, isUp(m, now) ? now : Math.max(lastHeardAt(m, now), rentedAt(m)));
		}
	} catch (e) {
		const action = `replicas failed: ${e instanceof Error ? e.message : String(e)}`;
		noted[k("rentError")] = action.slice(0, 300);
		return action;
	}
	noted[k("replicas")] = String(p.want);
	noted[k("rentError")] = null;
	return `replicas ${p.want}`;
}

/**
 * The scope removed its Clore or SaladCloud connection, or the app was uninstalled: cancel and stop
 * everything of its pool. A machine's row is retired only when the provider confirmed (the Clore
 * cancel was taken or the order is gone; the SaladCloud group was deleted or is not there). What
 * could not be confirmed, or could not be asked for without a readable key, stays: turned off
 * (cancelPending) and counted in `left`, because it may still be billing them. `elsewhere`: which
 * Clore orders to end by hand, because the key was replaced by another account's since the last pass.
 */
export async function closePool(
	supabase: SupabaseClient,
	provider: WorkflowPoolProvider,
	scope: Scope,
	key: string | null,
	details: Record<string, string> | null,
	deps: PoolDeps = {},
	now = Date.now(),
): Promise<{ left: number; elsewhere?: string }> {
	// A pass that began before the close may be renting a machine or making a group right now.
	let left = claimed(details, now) ? 1 : 0;
	const there = new Map<WorkflowPoolFamily, PoolMachine[]>();
	for (const family of POOL_FAMILIES) {
		const { data, error } = await supabase.from("worker_instances").select("*").like("instance_id", `${poolFor(provider, family, scope)}-%`).neq("status", "terminated");
		// Not "none": the connection would be forgotten while its machines run and are billed.
		if (error) throw new Error(`machines not read: ${error.message}`);
		there.set(family, (data ?? []) as PoolMachine[]);
	}
	if (provider === "clore" && key && details?.keyMark && details.keyMark !== keyMark(key)) {
		// Asked to cancel another account's order, Clore says that there is none.
		const every = [...there.values()].flat();
		const elsewhere = await inOtherAccount((deps.clore ?? ((k: string) => new CloreClient(k)))(key), every, now);
		if (elsewhere) {
			for (const m of every) await markTerminated(supabase, m.instance_id, now);
			return { left, elsewhere };
		}
	}
	for (const [family, rows] of there) {
		if (provider === "clore") {
			for (const m of rows) {
				if (!key) {
					await turnOff(supabase, m.instance_id, `${CANCEL_PENDING_NOTE}: the Clore key could not be read`);
					left++;
				} else if ((await (deps.cancelClore ?? cancelPoolClore)(supabase, m, key, undefined, now)) === false) {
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
			if (problem) await turnOff(supabase, m.instance_id, `${CANCEL_PENDING_NOTE}: ${problem}`);
			else await markTerminated(supabase, m.instance_id, now);
		}
		if (problem) left += Math.max(1, rows.length);
	}
	return { left };
}

/**
 * The app was uninstalled for this scope: close its Clore and SaladCloud pools so nothing keeps
 * billing them, and forget each connection once its machines are confirmed gone. A connection whose
 * close was not confirmed is kept, marked `closing` and unusable for new steps (needs_reconnect):
 * its key is the only way to cancel what is left, and upkeep (runWorkflowPools) tries again every
 * CANCEL_RETRY_MS, then removes it. Its status is written before anything is read and the mark before
 * the provider is asked, so whatever fails or is cut short half way, the close is left to upkeep, not
 * a pool kept at its size. `stillOn`: those of `closing` that not even this could be written of, so they
 * go on as before. `elsewhere`: see closePool. Never throws.
 */
export async function closeScopePoolsForUninstall(
	supabase: SupabaseClient,
	scope: Scope,
	deps: PoolDeps = {},
	now = Date.now(),
	/** One provider only, and why: an admin disconnected it in settings (the same close, the same retries). */
	only?: { provider: WorkflowPoolProvider; why: string },
): Promise<{ closing: WorkflowPoolProvider[]; stillOn: WorkflowPoolProvider[]; elsewhere?: string }> {
	const closing: WorkflowPoolProvider[] = [];
	const stillOn: WorkflowPoolProvider[] = [];
	let elsewhere: string | undefined;
	for (const provider of only ? [only.provider] : (["clore", "salad"] as const)) {
		let off = false;
		try {
			const mark = supabase.from("ghl_workflow_backends").update({ status: "needs_reconnect", updated_at: new Date(now).toISOString() }).eq("provider", provider);
			off = await onlyScope(mark, scope).then(
				({ error }) => !error,
				() => false,
			);
			const row = await scopeRow(supabase, provider, scope);
			if (!row) continue;
			const label = providerLabel(provider);
			await saveDetails(
				supabase,
				row,
				{
					closing: "1",
					closeTriedAt: String(now),
					note: `${only?.why ?? "The app was uninstalled"}: your ${label} machines for HighLevel workflows are being closed.`,
				},
				"always",
			);
			off = true;
			const closed = await closePool(supabase, provider, scope, await openKey(supabase, row), row.details, deps, now);
			const { left } = closed;
			if (closed.elsewhere) {
				elsewhere = closed.elsewhere;
				// Nobody reads the settings page of an app that was uninstalled.
				console.warn(`[highlevel-workflows] ${label} of ${scope.scope} ${scope.id} is closed: ${elsewhere}`);
			}
			if (left === 0) {
				await forget(supabase, row);
				continue;
			}
			closing.push(provider);
			await saveDetails(
				supabase,
				row,
				{
					note: `${only?.why ?? "The app was uninstalled"}, and ${label} did not confirm that ${left === 1 ? "a machine was" : `${left} machines were`} closed. We keep trying; check your ${label} account so nothing keeps billing you.`,
				},
				"closing",
			);
		} catch (e) {
			closing.push(provider);
			if (!off) stillOn.push(provider);
			console.warn(`[highlevel-workflows] ${provider} pool of ${scope.scope} ${scope.id} not closed on uninstall:`, e instanceof Error ? e.message : e);
		}
	}
	return { closing, stillOn, ...(elsewhere ? { elsewhere } : {}) };
}
