import { appOrigin } from "@/lib/site/app-origin";
import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { resolveCloreCreateImage } from "@/lib/fleet/clore-image";
import { parseFleetEnv } from "@/lib/fleet/env";
import { type ImageFamily, parseImageFamily } from "@/lib/fleet/image-family";
import { createCloreClient, orderSshEndpoint } from "@/lib/fleet/providers/clore";
import { rerentExactServers, rentSharedMachine, rowImageFamily } from "@/lib/fleet/rent";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 300;

/** Read-only: current Clore SSH/HTTP endpoints. Does not cancel or create. */
export async function GET(req: AppRequest) {
	const refused = cronRefusal(req);
	if (refused) return refused;
	const clore = createCloreClient();
	if (!clore) {
		return Response.json({ error: "no Clore client" }, { status: 500 });
	}
	const orders = await clore.myOrders();
	const { data: rows } = await getServiceSupabase()
		.from("worker_instances")
		.select("instance_id, provider_order_id, image_family, image_tag, ssh_host, ssh_port")
		.eq("provider", "clore")
		.in(
			"provider_order_id",
			orders.map((o) => String(o.id)),
		);
	const byOrder = new Map((rows ?? []).map((r) => [String(r.provider_order_id), r]));
	return Response.json({
		ok: true,
		orders: orders.map((o) => {
			const row = byOrder.get(String(o.id));
			const ssh = orderSshEndpoint(o);
			return {
				id: o.id,
				server: o.server ?? o.si,
				image: o.image,
				instanceId: row ? String(row.instance_id) : null,
				family: row ? rowImageFamily(row) : null,
				ssh: ssh ? `ssh -p ${ssh.port} root@${ssh.host}` : null,
				tcp_ports: o.tcp_ports,
				pub_cluster: o.pub_cluster,
				http_pub: o.http_pub,
				http_port: o.http_port,
				online: o.online,
				expired: o.expired,
			};
		}),
	});
}

/**
 * On-demand Clore create_order. Not scheduled.
 * Body: { instanceIds?: string[] } same-server cancel+rerent of existing rows
 *    or { instanceIds, cancelOnly: true } cancel orders and terminate rows
 *    or { serverIds?: string[] } new rentals of marketplace server ids.
 * `family` (ai-image-video | browser-editor) picks the image for new rentals;
 * a rerent keeps each row's family unless the body names one.
 * Never defaults to the whole fleet.
 */
export async function POST(req: AppRequest) {
	const refused = cronRefusal(req);
	if (refused) return refused;

	const body = (await req.json().catch(() => ({}))) as {
		instanceIds?: unknown;
		serverIds?: unknown;
		cancelOnly?: unknown;
		resetOrderId?: unknown;
		resetServerId?: unknown;
		family?: unknown;
	};
	const family: ImageFamily | null =
		body.family == null ? null : parseImageFamily(body.family);
	if (body.family != null && !family) {
		return Response.json({ error: "family must be ai-image-video or browser-editor" }, { status: 400 });
	}
	if (family && family !== "ai-image-video" && family !== "browser-editor") {
		return Response.json({ error: `${family} runs on SaladCloud, not Clore` }, { status: 400 });
	}
	const resetOrderId = Number(body.resetOrderId);
	const resetServerId = Number(body.resetServerId);
	if (Number.isFinite(resetOrderId) && resetOrderId > 0) {
		const clore = createCloreClient();
		if (!clore) {
			return Response.json({ error: "no Clore client" }, { status: 500 });
		}
		try {
			const result = await clore.resetContainer(
				resetOrderId,
				Number.isFinite(resetServerId) ? resetServerId : undefined,
			);
			return Response.json({ ok: true, resetOrderId, result });
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return Response.json({ ok: false, resetOrderId, error: msg }, { status: 502 });
		}
	}
	const instanceIds = Array.isArray(body.instanceIds)
		? body.instanceIds.filter((x): x is string => typeof x === "string" && x.trim() !== "")
		: [];
	const serverIds = Array.isArray(body.serverIds)
		? [...new Set(body.serverIds.filter((x): x is string => typeof x === "string" && x.trim() !== ""))]
		: [];
	const cancelOnly = body.cancelOnly === true;
	if (instanceIds.length === 0 && serverIds.length === 0) {
		return Response.json({ error: "instanceIds or serverIds required" }, { status: 400 });
	}
	if (cancelOnly && serverIds.length > 0) {
		return Response.json({ error: "cancelOnly does not take serverIds" }, { status: 400 });
	}

	let cfg = parseFleetEnv();
	if (!cfg.workerAppBaseUrl) {
		const origin = appOrigin({ worker: true, httpsOnly: true });
		if (!origin) return Response.json({ error: "Set WORKER_APP_BASE_URL or PUBLIC_APP_URL" }, { status: 500 });
		cfg = { ...cfg, workerAppBaseUrl: origin };
	}
	if (!cfg.cloreImage) {
		return Response.json({ error: "CLORE_IMAGE is empty" }, { status: 500 });
	}

	const supabase = getServiceSupabase();
	const clore = createCloreClient();

	if (serverIds.length > 0) {
		const rentFamily = family ?? "ai-image-video";
		const resolved = await resolveCloreCreateImage({ ...cfg, family: rentFamily });
		const results: Array<Record<string, unknown>> = [];
		for (const serverId of serverIds) {
			if (cfg.serverDenylist.includes(serverId)) {
				results.push({ serverId, error: `server ${serverId} denylisted` });
				continue;
			}
			const out = await rentSharedMachine({
				cfg,
				now: Date.now(),
				notes: `manual rent server ${serverId}`,
				ignoreDryRun: true,
				preferServerId: serverId,
				instanceId: `clore-${serverId}`,
				family: rentFamily,
				clore,
				supabase,
			});
			results.push({ serverId, ...out });
		}
		return Response.json({
			ok: results.every((r) => !("error" in r)),
			family: rentFamily,
			image: resolved.image,
			imageTag: resolved.imageTag,
			floatingImage: cfg.cloreImage,
			workerAppBaseUrl: cfg.workerAppBaseUrl,
			results,
		});
	}
	const { data: rows, error } = await supabase
		.from("worker_instances")
		.select("instance_id, provider, provider_server_id, provider_order_id, image_family, image_tag")
		.in("instance_id", instanceIds);
	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	const targets = (rows ?? [])
		.filter((r) => r.provider === "clore" && r.provider_server_id)
		.map((r) => ({
			instanceId: String(r.instance_id),
			serverId: String(r.provider_server_id),
			orderId: r.provider_order_id ? String(r.provider_order_id) : null,
			family: family ?? rowImageFamily(r),
		}));
	const missing = instanceIds.filter((id) => !targets.some((t) => t.instanceId === id));
	if (targets.length === 0) {
		return Response.json({ error: "no matching Clore rows", missing }, { status: 404 });
	}

	await supabase
		.from("mcp_jobs")
		.update({
			status: "error",
			error: cancelOnly ? "cancelled: order released" : "cancelled: same-server rerent",
			updated_at: new Date().toISOString(),
		})
		.in("instance_id", targets.map((t) => t.instanceId))
		.in("status", ["pending", "running"]);

	if (cancelOnly) {
		if (!clore) {
			return Response.json({ error: "no Clore client" }, { status: 500 });
		}
		const results: Array<Record<string, unknown>> = [];
		for (const t of targets) {
			const oid = Number(t.orderId);
			if (!Number.isFinite(oid) || oid <= 0) {
				results.push({
					instanceId: t.instanceId,
					serverId: t.serverId,
					ok: false,
					error: "no provider_order_id",
				});
			} else {
				try {
					await clore.cancelOrder(oid);
					results.push({
						instanceId: t.instanceId,
						serverId: t.serverId,
						ok: true,
						orderId: String(oid),
					});
				} catch (e) {
					results.push({
						instanceId: t.instanceId,
						serverId: t.serverId,
						ok: false,
						orderId: String(oid),
						error: e instanceof Error ? e.message : String(e),
					});
				}
			}
			await supabase
				.from("worker_instances")
				.update({
					status: "terminated",
					enabled: false,
					provider_order_id: null,
					control_url: null,
					notes: `cancelled: released ${t.serverId}`.slice(0, 2000),
					updated_at: new Date().toISOString(),
				})
				.eq("instance_id", t.instanceId);
		}
		return Response.json({
			ok: results.every((r) => r.ok),
			cancelOnly: true,
			missing,
			results,
		});
	}

	const families = [...new Set(targets.map((t) => t.family))];
	const resolved = await resolveCloreCreateImage({ ...cfg, family: families[0] });
	const { results } = await rerentExactServers({
		cfg,
		targets,
		now: Date.now(),
		marketplaceWaitMs: 90_000,
		clore,
		supabase,
	});

	return Response.json({
		ok: results.every((r) => r.ok),
		families,
		image: resolved.image,
		imageTag: resolved.imageTag,
		floatingImage: cfg.cloreImage,
		workerAppBaseUrl: cfg.workerAppBaseUrl,
		missing,
		results,
	});
}
