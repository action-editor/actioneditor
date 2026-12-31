/**
 * Clore create_order + worker_instances insert. Used by the autoscale cron
 * and Dedicated AI Machine purchase backfill.
 */

import { randomBytes } from "node:crypto";
import { resetMachineCapabilities } from "./capability-reset";
import { resolveCloreCreateImage } from "./clore-image";
import { buildCreateOrderEnv, familyRentProfile, type FleetEnv } from "./env";
import { familyFromTag, type ImageFamily, parseImageFamily } from "./image-family";
import { noMachinesYet } from "./own-cloud";
import {
	createCloreClient,
	orderPublicUrl,
	orderSshEndpoint,
	type CloreClient,
} from "./providers/clore";
import { pickExploreOffer, rankOffers, scoreOffer, type ScoredOffer } from "./selection";
import { AppOriginUnsetError } from "@/lib/site/app-origin";
import { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

export function newInstanceId(): string {
	return `clore-${randomBytes(6).toString("hex")}`;
}

export function newControlToken(): string {
	return randomBytes(24).toString("hex");
}

const SSH_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

/** 24 unambiguous letters and digits: inside Clore's charset, pastes cleanly. */
export function newSshPassword(): string {
	const bytes = randomBytes(24);
	let out = "";
	for (const b of bytes) out += SSH_PASSWORD_ALPHABET[b % SSH_PASSWORD_ALPHABET.length];
	return out;
}

export const DEFAULT_RENT_FAMILY: ImageFamily = "ai-image-video";

/** The family a row was rented as; the Comfy image for rows from before the column. */
export function rowImageFamily(row: {
	image_family?: unknown;
	image_tag?: unknown;
}): ImageFamily {
	return (
		parseImageFamily(row.image_family) ??
		familyFromTag(typeof row.image_tag === "string" ? row.image_tag : null) ??
		DEFAULT_RENT_FAMILY
	);
}

export async function pickMarketplaceOffer(
	cfg: FleetEnv,
	opts: {
		spot?: boolean;
		fleetUsdPerHour?: number;
		explore?: boolean;
		preferServerId?: string | null;
		clore?: CloreClient | null;
	} = {},
): Promise<ScoredOffer | null> {
	const clore = opts.clore ?? createCloreClient();
	if (!clore || !cfg.cloreImage) return null;
	const offers = await clore.marketplace();
	const prefer = (opts.preferServerId ?? "").trim();
	if (prefer && cfg.serverDenylist.includes(prefer)) {
		// Fall through to the ranked pool rather than forcing a banned host.
	} else if (prefer) {
		const hit = offers.find((o) => String(o.id) === prefer);
		if (hit) {
			const { passed } = rankOffers([hit], cfg, {
				spot: opts.spot === true,
				fleetUsdPerHour: opts.fleetUsdPerHour,
			});
			if (passed[0]) return passed[0];
			return {
				offer: hit,
				score: 0,
				usdPerHour: hit.price?.usd?.on_demand_usd ?? 0,
				arch: null,
				gpuCount: 1,
				vramGb: 24,
			};
		}
	}
	const { passed } = rankOffers(offers, cfg, {
		spot: opts.spot === true,
		fleetUsdPerHour: opts.fleetUsdPerHour,
	});
	if (opts.explore) {
		return pickExploreOffer(offers, cfg, new Set(), {
			spot: opts.spot === true,
			fleetUsdPerHour: opts.fleetUsdPerHour,
		});
	}
	return passed[0] ?? null;
}

export async function rentCloreMachine(opts: {
	cfg: FleetEnv;
	chosen: ScoredOffer;
	now: number;
	notes?: string;
	spot?: boolean;
	instanceId?: string;
	dedicatedUserId?: string | null;
	ignoreDryRun?: boolean;
	/** Update this instance_id instead of inserting a new row. */
	reuseRow?: boolean;
	/** Which image to rent. Defaults to the Comfy image. */
	family?: ImageFamily;
	clore?: CloreClient | null;
	supabase?: ServiceClient;
}): Promise<{ instanceId: string } | { error: string }> {
	const family = opts.family ?? DEFAULT_RENT_FAMILY;
	const cfg = familyRentProfile(family, opts.cfg);
	if (!opts.ignoreDryRun && cfg.autoscaleDryRun) {
		return { error: "dry-run: would create_order" };
	}
	const clore = opts.clore ?? createCloreClient();
	if (!clore || !cfg.cloreImage) {
		return { error: "no Clore client or CLORE_IMAGE" };
	}
	const sid = String(opts.chosen.offer.id);
	if (cfg.serverDenylist.includes(sid)) {
		return { error: `server ${sid} denylisted` };
	}
	// A machine that cannot reach this site or sign in to it is billed all the same.
	const wait = noMachinesYet();
	if (wait) return { error: wait };
	if (!cfg.workerAppBaseUrl) {
		return { error: new AppOriginUnsetError("a rented machine").message };
	}
	const supabase = opts.supabase ?? getServiceSupabase();
	const instanceId = opts.instanceId ?? newInstanceId();
	const controlToken = newControlToken();
	const sshPassword = newSshPassword();
	const resolved = await resolveCloreCreateImage({
		cloreImage: cfg.cloreImage,
		family,
		hfMirrorBase: cfg.hfMirrorBase,
		cloreImageSha: cfg.cloreImageSha,
		cloreImageDigest: cfg.cloreImageDigest,
	});
	const env = buildCreateOrderEnv({
		instanceId,
		controlToken,
		vramGb: opts.chosen.vramGb,
		cfg,
		family,
	});
	// mrl 0 means no rental limit (see selection.ts), not "expires now".
	const mrlHours = opts.chosen.offer.mrl || cfg.minMaxRentalHours;
	const expireAt = new Date(opts.now + mrlHours * 3600_000).toISOString();
	const dedicatedAt = opts.dedicatedUserId ? new Date(opts.now).toISOString() : null;
	const row = {
		instance_id: instanceId,
		provider: "clore",
		provider_server_id: String(opts.chosen.offer.id),
		status: "provisioning",
		enabled: true,
		control_token: controlToken,
		control_url: null as string | null,
		provider_order_id: null as string | null,
		max_contexts: 1,
		gpu_mode: "idle",
		contexts: 0,
		image_tag: resolved.imageTag,
		image_family: family,
		ssh_password: sshPassword,
		ssh_host: null as string | null,
		ssh_port: null as number | null,
		price_usd_per_hour: opts.chosen.usdPerHour,
		vram_gb: opts.chosen.vramGb,
		gpu_arch: opts.chosen.arch,
		gpu_model: opts.chosen.offer.specs?.gpu ?? null,
		rented_at: new Date(opts.now).toISOString(),
		expire_at: expireAt,
		retire_at: expireAt,
		last_seen_at: "1970-01-01T00:00:00Z",
		last_ready_at: null as string | null,
		spot: opts.spot === true,
		notes: opts.notes ?? null,
		dedicated_user_id: opts.dedicatedUserId ?? null,
		dedicated_at: dedicatedAt,
	};
	if (opts.reuseRow) {
		await resetMachineCapabilities(supabase, instanceId);
		const { instance_id, ...patch } = row;
		void instance_id;
		await supabase.from("worker_instances").update(patch).eq("instance_id", instanceId);
	} else {
		await supabase.from("worker_instances").insert(row);
	}
	try {
		const order = await clore.createOrder({
			id: opts.chosen.offer.id,
			image: resolved.image,
			env,
			command:
				"nvidia-smi; echo DRIVER=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader); if [ -x /root/onstart.sh ]; then exit 0; fi; exec node \"$(printf %s src)/boot.mjs\"",
			spot: opts.spot === true,
			sshKey: cfg.sshPublicKey,
			sshPassword,
		});
		const ssh = orderSshEndpoint(order);
		await supabase
			.from("worker_instances")
			.update({
				provider_order_id: String(order.id ?? opts.chosen.offer.id),
				control_url: orderPublicUrl(order),
				ssh_host: ssh?.host ?? null,
				ssh_port: ssh?.port ?? null,
				updated_at: new Date().toISOString(),
			})
			.eq("instance_id", instanceId);
		return { instanceId };
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		await supabase
			.from("worker_instances")
			.update({
				status: "unhealthy",
				notes: `create_order failed: ${msg}`.slice(0, 2000),
				updated_at: new Date().toISOString(),
			})
			.eq("instance_id", instanceId);
		return { error: msg };
	}
}

/**
 * Cancel an order. Null when it is over: Clore took the cancel, or does not list the order any more. Otherwise why
 * that is not known. Its machine may go on running and being billed, so its row must not say `terminated`: that means
 * a machine that was given back, and nothing it sends counts any more (rentalIsOver in ./worker-auth).
 */
export async function endCloreOrder(clore: Pick<CloreClient, "cancelOrder" | "myOrders">, id: number): Promise<string | null> {
	try {
		await clore.cancelOrder(id);
		return null;
	} catch (e) {
		const listed = await clore.myOrders().then(
			(orders) => orders.some((o) => Number(o.id) === id && o.expired !== true),
			() => true,
		);
		return listed ? (e instanceof Error ? e.message : String(e)) : null;
	}
}

/** What a machine's row says once its order was cancelled (endCloreOrder): that it was given back, or that this is not known. */
export function endedRow(problem: string | null, notes?: string): Record<string, unknown> {
	const updated_at = new Date().toISOString();
	return problem
		? { enabled: false, notes: `cancel not confirmed: ${problem}`.slice(0, 2000), updated_at }
		: { status: "terminated", enabled: false, ...(notes ? { notes: notes.slice(0, 2000) } : {}), updated_at };
}

export async function cancelAndRerentSameServer(opts: {
	cfg: FleetEnv;
	incumbentId: string;
	serverId: string;
	now: number;
	ignoreDryRun?: boolean;
	/** Defaults to the incumbent row's family. */
	family?: ImageFamily;
	clore?: ReturnType<typeof createCloreClient>;
	supabase?: ServiceClient;
	fleetUsdPerHour?: number;
}): Promise<{ instanceId: string } | { error: string }> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const clore = opts.clore ?? createCloreClient();
	if (!opts.ignoreDryRun && opts.cfg.autoscaleDryRun) {
		return { error: "dry-run: would cancel+rerent" };
	}
	const { data: row } = await supabase
		.from("worker_instances")
		.select("provider_order_id, image_family, image_tag")
		.eq("instance_id", opts.incumbentId)
		.maybeSingle();
	const family = opts.family ?? rowImageFamily(row ?? {});
	const oid = Number(row?.provider_order_id);
	const problem = clore && Number.isFinite(oid) ? await endCloreOrder(clore, oid) : null;
	if (problem) console.warn("[fleet] cancel before rerent failed", problem);
	await supabase.from("worker_instances").update(endedRow(problem)).eq("instance_id", opts.incumbentId);
	const sameServer = await rentSharedMachine({
		cfg: opts.cfg,
		now: opts.now,
		notes: `rerent-of:${opts.incumbentId}`,
		ignoreDryRun: true,
		preferServerId: opts.serverId,
		family,
		clore,
		supabase,
		fleetUsdPerHour: opts.fleetUsdPerHour,
	});
	if (!("error" in sameServer)) return sameServer;
	console.warn("[fleet] same-server rerent failed; trying another host", sameServer.error);
	return rentSharedMachine({
		cfg: opts.cfg,
		now: opts.now,
		notes: `rerent-fallback-of:${opts.incumbentId}`,
		ignoreDryRun: true,
		family,
		clore,
		supabase,
		fleetUsdPerHour: opts.fleetUsdPerHour,
	});
}

export type ExactRerentResult = {
	instanceId: string;
	serverId: string;
	ok: boolean;
	error?: string;
	orderId?: string;
	controlUrl?: string | null;
};

/**
 * Cancel the listed Clore orders and create_order on those same server IDs.
 * Does not fall through to a different host. Keeps each instance_id.
 */
export async function rerentExactServers(opts: {
	cfg: FleetEnv;
	targets: Array<{
		instanceId: string;
		serverId: string;
		orderId?: string | null;
		/** Defaults to `family` below, then the Comfy image. */
		family?: ImageFamily | null;
	}>;
	now: number;
	/** Family for targets that name none. */
	family?: ImageFamily;
	marketplaceWaitMs?: number;
	clore?: CloreClient | null;
	supabase?: ServiceClient;
}): Promise<{ results: ExactRerentResult[] }> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const clore = opts.clore ?? createCloreClient();
	const results: ExactRerentResult[] = [];
	if (!clore || !opts.cfg.cloreImage) {
		return {
			results: opts.targets.map((t) => ({
				instanceId: t.instanceId,
				serverId: t.serverId,
				ok: false,
				error: "no Clore client or CLORE_IMAGE",
			})),
		};
	}

	const over = new Set<string>();
	for (const t of opts.targets) {
		const oid = Number(t.orderId);
		if (!Number.isFinite(oid) || oid <= 0) continue;
		const problem = await endCloreOrder(clore, oid);
		if (problem) {
			console.warn("[fleet] cancel before exact rerent failed", t.instanceId, problem);
			continue;
		}
		// It is somebody else's computer from here on, whatever comes of the new order.
		over.add(t.instanceId);
		await supabase.from("worker_instances").update(endedRow(null)).eq("instance_id", t.instanceId);
	}

	const banned = new Set(
		opts.targets
			.filter((t) => opts.cfg.serverDenylist.includes(t.serverId))
			.map((t) => t.serverId),
	);
	for (const t of opts.targets) {
		if (!banned.has(t.serverId)) continue;
		results.push({
			instanceId: t.instanceId,
			serverId: t.serverId,
			ok: false,
			error: `server ${t.serverId} denylisted`,
		});
	}

	const want = new Set(
		opts.targets.map((t) => t.serverId).filter((sid) => !banned.has(sid)),
	);
	const found = new Map<string, ScoredOffer>();
	const deadline = opts.now + (opts.marketplaceWaitMs ?? 90_000);
	while (want.size > 0 && Date.now() < deadline) {
		const offers = await clore.marketplace();
		for (const offer of offers) {
			const sid = String(offer.id);
			if (!want.has(sid)) continue;
			found.set(sid, scoreOffer(offer, opts.cfg));
			want.delete(sid);
		}
		if (want.size > 0) {
			await new Promise((r) => setTimeout(r, 2000));
		}
	}

	for (const t of opts.targets) {
		if (banned.has(t.serverId)) continue;
		const chosen = found.get(t.serverId);
		if (!chosen || String(chosen.offer.id) !== t.serverId) {
			results.push({
				instanceId: t.instanceId,
				serverId: t.serverId,
				ok: false,
				error: `server ${t.serverId} not on marketplace after cancel`,
			});
			await supabase
				.from("worker_instances")
				.update({
					...(over.has(t.instanceId) ? {} : { status: "unhealthy" }),
					notes: `rerent: server ${t.serverId} not on marketplace`.slice(0, 2000),
					updated_at: new Date().toISOString(),
				})
				.eq("instance_id", t.instanceId);
			continue;
		}
		const family = t.family ?? opts.family ?? DEFAULT_RENT_FAMILY;
		const rented = await rentCloreMachine({
			cfg: opts.cfg,
			chosen,
			now: Date.now(),
			notes: `rerent ${family} same-server ${t.serverId}`,
			ignoreDryRun: true,
			instanceId: t.instanceId,
			reuseRow: true,
			family,
			clore,
			supabase,
		});
		if ("error" in rented) {
			results.push({
				instanceId: t.instanceId,
				serverId: t.serverId,
				ok: false,
				error: rented.error,
			});
			continue;
		}
		const { data: row } = await supabase
			.from("worker_instances")
			.select("provider_order_id, control_url")
			.eq("instance_id", t.instanceId)
			.maybeSingle();
		results.push({
			instanceId: t.instanceId,
			serverId: t.serverId,
			ok: true,
			orderId: row?.provider_order_id ? String(row.provider_order_id) : undefined,
			controlUrl: (row?.control_url as string | null) ?? null,
		});
	}
	return { results };
}

export async function rentSharedMachine(opts: {
	cfg: FleetEnv;
	now: number;
	notes?: string;
	spot?: boolean;
	explore?: boolean;
	ignoreDryRun?: boolean;
	dedicatedUserId?: string | null;
	preferServerId?: string | null;
	instanceId?: string;
	/** Which image to rent. Defaults to the Comfy image. */
	family?: ImageFamily;
	clore?: CloreClient | null;
	supabase?: ServiceClient;
	fleetUsdPerHour?: number;
}): Promise<{ instanceId: string } | { error: string }> {
	const family = opts.family ?? DEFAULT_RENT_FAMILY;
	const chosen = await pickMarketplaceOffer(familyRentProfile(family, opts.cfg), {
		spot: opts.spot,
		explore: opts.explore,
		preferServerId: opts.preferServerId,
		fleetUsdPerHour: opts.fleetUsdPerHour,
		clore: opts.clore,
	});
	if (!chosen) return { error: "no passing marketplace offers" };
	return rentCloreMachine({
		cfg: opts.cfg,
		chosen,
		now: opts.now,
		notes: opts.notes,
		spot: opts.spot,
		instanceId: opts.instanceId,
		ignoreDryRun: opts.ignoreDryRun,
		dedicatedUserId: opts.dedicatedUserId,
		family,
		clore: opts.clore,
		supabase: opts.supabase,
	});
}
