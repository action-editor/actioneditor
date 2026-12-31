/**
 * Box + feature status. A download that has not finished is not enabled.
 * worker_use occupies one box so editor_begin can pin instanceId.
 * worker_prefetch asks the box to pull (or retry) a closed bundle.
 * worker_recycle drops leftover Chrome (including sticky activeJobs) so the box goes back to idle.
 */

import { requireFeature, UpgradeRequiredError } from "@/lib/plan/entitlements-read";
import { asMcpError, useMachineForUser } from "@/lib/fleet/ops";
import { wakeIfSilent } from "@/lib/fleet/job-offer";
import { recycleSkipReason } from "@/lib/fleet/recycle-policy";
import { isSupportAdminUser, requireSupportAdmin } from "@/lib/livestream/admin";
import { loadMachines, loadOccupancy } from "@/lib/fleet/registry";
import { occupyingOn } from "@/lib/fleet/scheduler";
import {
	type FeatureEnablement,
	isPrefetchBundle,
	loadPublicWorkerStatus,
	PREFETCH_BUNDLES,
} from "@/lib/fleet/worker-status";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	McpToolError,
	NEXT_STEP_SCHEMA,
	optBool,
	optString,
	reqString,
	type ToolDef,
} from "../types";

const BUNDLE_ENUM = [...PREFETCH_BUNDLES];

function nextAfterStatus(downloading: string[]) {
	if (downloading.length === 0) {
		return {
			workflow: "worker" as const,
			step: 2,
			label: "Enabled features can run (mesh, talking, walk, T2V)",
			tool: "editor_generate_mesh",
			args: {},
			remaining:
				"editor_animate_scene when comfy_i2v / comfy_t2v is enabled; editor_upscale_video when comfy_upscale is enabled",
		};
	}
	return {
		workflow: "worker" as const,
		step: 1,
		label: `Wait — still downloading: ${downloading.join(", ")}`,
		tool: "worker_status",
		args: {},
		remaining:
			"Do not call the matching editor_* tool until that feature is enabled",
		askUser:
			"Mesh, rig and Qwen-Image enable before the Wan 14B pairs. Talking (Wan 2.2 S2V) enables after the I2V pair.",
	};
}

function downloadingIds(
	workers: Awaited<ReturnType<typeof loadPublicWorkerStatus>>,
): string[] {
	const ids = new Set<string>();
	for (const w of workers) {
		for (const f of w.features) {
			if (f.state === "downloading" || f.state === "queued") ids.add(f.id);
		}
	}
	return [...ids];
}


/**
 * Occupying a shared box is cloud editing, which is a paid feature. The
 * user's own dedicated box is theirs to use on any plan.
 */
async function requireCloudBox(userId: string, instanceId: string | undefined): Promise<void> {
	const machines = await loadMachines(getServiceSupabase());
	const ownsBox = machines.some(
		(m) => m.dedicatedUserId === userId && (!instanceId || m.instanceId === instanceId),
	);
	if (ownsBox) return;
	try {
		await requireFeature(userId, "cloud_compute", "mcp/worker_use");
	} catch (e) {
		if (!(e instanceof UpgradeRequiredError)) throw e;
		throw new McpToolError(
			"Running on a cloud GPU box needs a paid plan (Action Editor and up). Tell the user they can upgrade, or keep the editor tab open to run this on their own device.",
			402,
		);
	}
}

export const workerTools: ToolDef[] = [
	{
		name: "worker_status",
		description:
			"List Clore/Salad GPU boxes with lifecycle status, what they are doing (idle / Chrome / Comfy / Qwen 3.8 27B / livestream), whether this account can occupy one (usable — false while gpuMode=llm), and which closed weight bundles are enabled (including llm_qwen38 and llm_qwen38_vision). A feature whose download has not finished is not enabled — do not call editor_generate_mesh / editor_generate_product_mesh / editor_animate_scene for that backend until its row is enabled. Returns machines[], recommendedInstanceId (idle Clore when possible). Next: worker_use to occupy that box. Boot order and bundle notes: read action-editor://skills/where-jobs-run.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: {
					type: "string",
					description: "Optional. One box; omit for every live machine.",
				},
				provider: {
					type: "string",
					enum: ["clore", "salad", "manual"],
					description: "Optional. Filter to Clore / Salad / manual boxes.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				machines: {
					type: "array",
					items: {
						type: "object",
						additionalProperties: true,
					},
				},
				recommendedInstanceId: { type: ["string", "null"] },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["machines"],
		},
		async handler(args, ctx) {
			const instanceId = optString(args, "instanceId");
			const provider = optString(args, "provider");
			let machines = await loadPublicWorkerStatus({ userId: ctx.userId });
			if (provider) {
				machines = machines.filter((m) => m.provider === provider);
			}
			if (instanceId) {
				machines = machines.filter((m) => m.instanceId === instanceId);
				if (machines.length === 0) {
					throw new McpToolError(`No live worker ${instanceId}`, 404);
				}
			}
			const recommended = instanceId
				? machines[0]?.usable
					? machines[0].instanceId
					: null
				: (machines.find((m) => m.usable && m.provider === "clore")
						?.instanceId ??
					machines.find((m) => m.usable)?.instanceId ??
					null);
			const downloading = downloadingIds(machines);
			return {
				machines,
				recommendedInstanceId: recommended,
				nextStep: recommended
					? {
							workflow: "worker" as const,
							step: 2,
							label: "Occupy this GPU box for Chrome / editor_begin",
							tool: "worker_use",
							args: { instanceId: recommended },
							remaining:
								"Then editor_begin with preferContainer: true and the same instanceId. Do not pass that instanceId on editor_animate_scene or other Comfy tools. Poll worker_status for Comfy weight enablement.",
						}
					: nextAfterStatus(downloading),
			};
		},
	},
	{
		name: "worker_use",
		description:
			"Occupy one GPU box for this account's Chrome / editor session. Call worker_status first; pass instanceId from machines[].instanceId or recommendedInstanceId (omit instanceId to take the recommended idle Clore box). Starts headless Chrome on that box so later editor_begin { preferContainer: true, instanceId } and session-following generate_run land there — other boxes will not claim the jobs. Explicit instanceId on a Qwen-pinned box is legal for LLM tools (generate_social_meta) and starts GPU-less Chrome as a JS relay. Auto-recommend skips gpuMode=llm. Refuses Comfy-busy, livestream-live, and boxes dedicated to someone else. release:true drops occupancy without picking another box.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: {
					type: "string",
					description:
						"Box from worker_status. Omit to occupy recommendedInstanceId (idle Clore when possible).",
				},
				release: {
					type: "boolean",
					description:
						"If true, stop occupying any box and return to the shared pool.",
				},
				provider: {
					type: "string",
					enum: ["clore", "salad", "manual"],
					default: "clore",
					description: "When instanceId is omitted, prefer this provider.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				instanceId: { type: ["string", "null"] },
				occupied: { type: "boolean" },
				recommended: { type: "boolean" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "occupied"],
		},
		async handler(args, ctx) {
			const release = optBool(args, "release") === true;
			const instanceId = optString(args, "instanceId");
			const provider = optString(args, "provider") as
				| "clore"
				| "salad"
				| "manual"
				| undefined;
			try {
				if (!release) await requireCloudBox(ctx.userId, instanceId);
				const out = await useMachineForUser({
					userId: ctx.userId,
					instanceId,
					release,
					provider: provider ?? (instanceId ? undefined : "clore"),
				});
				if (!out.occupied || !out.instanceId) {
					return {
						...out,
						nextStep: {
							workflow: "worker" as const,
							step: 1,
							label: "List GPU boxes",
							tool: "worker_status",
							args: {},
						},
					};
				}
				return {
					...out,
					nextStep: {
						workflow: "worker" as const,
						step: 3,
						label: "Start the editor session on this box",
						tool: "editor_begin",
						args: {
							preferContainer: true,
							instanceId: out.instanceId,
						},
						remaining:
							"Pass the same instanceId + preferContainer: true on editor_begin only. Do not pass that Chrome instanceId on editor_animate_scene or other Comfy tools. generate_run follows this session onto the box; do not pass preferContainer on generate_run (not in its schema).",
					},
				};
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_prefetch",
		description:
			"Support@: ask a GPU box to pull (or retry) a closed weight bundle (others: boxes pull it at start-up): retry a failure, start the TRELLIS packshot on a box that already finished first-boot, pull qwen38-27b before worker_llm pins it, or retry qwen3vl-8b / nsfw-384 (the nudity check). Does not start ComfyUI or llama-server. Poll worker_status until that feature is enabled. Boot order: read action-editor://skills/where-jobs-run.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				bundle: {
					type: "string",
					enum: BUNDLE_ENUM,
					description: "Closed weight bundle to pull or retry.",
				},
				instanceId: {
					type: "string",
					description: "Optional. Default: every ready box with a control URL.",
				},
			},
			required: ["bundle"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				bundle: { type: "string" },
				queued: { type: "array", items: { type: "string" } },
				deferred: { type: "boolean" },
				note: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "bundle"],
		},
		async handler(args, ctx) {
			const bundle = reqString(args, "bundle");
			if (!isPrefetchBundle(bundle)) {
				throw new McpToolError(
					`Unknown bundle "${bundle}". Use ${BUNDLE_ENUM.join(", ")}`,
				);
			}
			// Only support@ steers what the fleet downloads: a pull is tens of GB on
			// every box, unmetered. Anyone else gets the answer their hint needs
			// and no box is read or written: boxes pull their bundles themselves at start-up.
			const admin = await isSupportAdminUser(ctx.supabase, ctx.userId).catch(() => false);
			if (!admin) {
				return {
					ok: true,
					bundle,
					queued: [],
					deferred: true,
					note: `The GPU boxes pull ${bundle} themselves when they start. If a job reports that no box has it yet, wait a few minutes and try the job again.`,
				};
			}
			const instanceId = optString(args, "instanceId");
			const supabase = getServiceSupabase();
			const machines = await loadMachines(supabase);
			// With no box named: this site's fleet, not the machines that run HighLevel workflow steps.
			const targets = machines.filter(
				(m) =>
					m.enabled &&
					m.status !== "terminated" &&
					(instanceId ? m.instanceId === instanceId : !isWorkflowMachineId(m.instanceId)),
			);
			if (instanceId && targets.length === 0) {
				throw new McpToolError(`No live worker ${instanceId}`, 404);
			}
			const queued: string[] = [];
			for (const m of targets) {
				const { data } = await supabase
					.from("machine_capabilities")
					.select("detail")
					.eq("instance_id", m.instanceId)
					.eq("feature", "prefetch_wanted")
					.maybeSingle();
				const existing = Array.isArray(
					(data?.detail as { bundles?: unknown } | null)?.bundles,
				)
					? ((data?.detail as { bundles: string[] }).bundles ?? [])
					: [];
				const bundles = [...new Set([...existing, bundle])];
				await supabase.from("machine_capabilities").upsert(
					{
						instance_id: m.instanceId,
						feature: "prefetch_wanted",
						status: "unknown",
						checked_at: new Date().toISOString(),
						detail: { bundles },
					},
					{ onConflict: "instance_id,feature" },
				);
				queued.push(m.instanceId);
				if (m.controlUrl && m.controlToken) {
					void fetch(`${m.controlUrl.replace(/\/$/, "")}/control/prefetch`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${m.controlToken}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ bundle }),
					}).catch(() => {});
				} else {
					// Its next ask delivers what was written.
					void wakeIfSilent(supabase, m).catch(() => {});
				}
			}
			return {
				ok: true,
				bundle,
				queued,
				nextStep: {
					workflow: "worker" as const,
					step: 1,
					label: `Poll until ${bundle} is enabled`,
					tool: "worker_status",
					args: instanceId ? { instanceId } : {},
				},
			};
		},
	},
	{
		name: "worker_recycle",
		description:
			"Support@ only. Drop leftover headless Chrome on a GPU box, including a /worker page that still reports sticky activeJobs after a probe, then return the box to idle. Prefetch/aria2c is left running. A waiting Comfy job that occupies an idle box does not block recycle. Fleet-wide recycle still skips live Chrome occupancy. Refuses livestream live, gpuMode=llm (unpin with worker_llm enabled=false first), and in-flight Comfy (gpuMode=comfy). Does not SSH.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: {
					type: "string",
					description:
						"Optional. One box; omit for every live machine that is safe to recycle.",
				},
				force: {
					type: "boolean",
					default: true,
					description:
						"Close non-pinned Chrome even when the page reports activeJobs (needed for sticky jobs). Live compositor stays protected.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				results: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				skipped: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "results"],
		},
		async handler(args, ctx) {
			// Closing Chrome on shared boxes is fleet ops: support@ only, like worker_cordon.
			await requireSupportAdmin(ctx);
			const instanceId = optString(args, "instanceId");
			const force = optBool(args, "force") ?? true;
			const supabase = getServiceSupabase();
			const now = Date.now();
			const [machines, occupancy] = await Promise.all([
				loadMachines(supabase),
				loadOccupancy(supabase, now),
			]);
			// With no box named: this site's fleet, not the machines that run HighLevel workflow steps.
			const targets = machines.filter(
				(m) =>
					m.enabled &&
					m.status !== "terminated" &&
					(instanceId ? m.instanceId === instanceId : !isWorkflowMachineId(m.instanceId)),
			);
			if (instanceId && targets.length === 0) {
				throw new McpToolError(`No live worker ${instanceId}`, 404);
			}
			const results: Record<string, unknown>[] = [];
			const skipped: Record<string, unknown>[] = [];
			for (const m of targets) {
				const skip = recycleSkipReason(
					m,
					occupyingOn(occupancy, m.instanceId, now).length,
					{ instanceScoped: Boolean(instanceId) },
				);
				if (skip) {
					skipped.push({ instanceId: m.instanceId, reason: skip });
					continue;
				}
				if (!m.controlUrl || !m.controlToken) {
					skipped.push({ instanceId: m.instanceId, reason: "no control url" });
					continue;
				}
				try {
					const res = await fetch(
						`${m.controlUrl.replace(/\/$/, "")}/control/recycle`,
						{
							method: "POST",
							headers: {
								Authorization: `Bearer ${m.controlToken}`,
								"Content-Type": "application/json",
							},
							body: JSON.stringify({ force }),
						},
					);
					const body = (await res.json().catch(() => null)) as Record<
						string,
						unknown
					> | null;
					results.push({
						instanceId: m.instanceId,
						ok: res.ok,
						status: res.status,
						...(body ?? {}),
					});
				} catch (e) {
					results.push({
						instanceId: m.instanceId,
						ok: false,
						error: e instanceof Error ? e.message : String(e),
					});
				}
			}
			return {
				ok: true,
				results,
				skipped,
				nextStep: {
					workflow: "worker" as const,
					step: 2,
					label: "Confirm the box is idle on worker_status",
					tool: "worker_status",
					args: instanceId ? { instanceId } : {},
				},
			};
		},
	},
];

export type { FeatureEnablement };
