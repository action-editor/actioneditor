/**
 * Support@-only fleet console MCP tools.
 * Omitted from tools/list for every other account; handlers still 403.
 */

import { requireSupportAdmin } from "@/lib/livestream/admin";
import {
	FLEET_TEST_KINDS,
	asMcpError,
	dedicateMachine,
	listFleetRows,
	reloadMachinePages,
	rentFleetMachine,
	runFleetTest,
	setMachineCordon,
	setMachineLlm,
	setMachineRtmp,
	undedicateMachine,
	type FleetTestKind,
} from "@/lib/fleet/ops";
import { coverageWarnings } from "@/lib/fleet/coverage";
import { type ImageFamily, parseImageFamily } from "@/lib/fleet/image-family";
import { loadMachines } from "@/lib/fleet/registry";
import {
	McpToolError,
	NEXT_STEP_SCHEMA,
	optBool,
	optString,
	reqString,
	type ToolDef,
} from "../types";

const TEST_KIND_ENUM = [...FLEET_TEST_KINDS];

function pollNext(instanceId: string) {
	return {
		workflow: "worker" as const,
		step: 1,
		label: "Poll worker_fleet for activity / current job",
		tool: "worker_fleet",
		args: { instanceId },
	};
}

export const SUPPORT_OPS_TOOLS = new Set([
	"worker_fleet",
	"worker_test",
	"worker_llm",
	"worker_chrome_reload",
	"worker_rtmp",
	"worker_dedicate",
	"worker_cordon",
	"worker_rent",
	"worker_recycle",
]);

export const workerFleetTools: ToolDef[] = [
	{
		name: "worker_fleet",
		description:
			"Support@ only. List Clore/Salad GPU boxes with lifecycle status, image family (ai-image-video, browser-editor, vision, transcribe) and the editor's LLM tier, shared vs user-managed (dedicated owner email/name), what they are doing (ComfyUI, Content Rewards AI Chrome work, livestream), llm ready/downloading/missing, the current mcp_jobs row, the box's SSH line and rental password (Clore boxes rented through the app), and its outbound RTMP dest (url+key live on the box, not Postgres). Optional instanceId. Does not return control URLs or tokens.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: {
					type: "string",
					description: "Optional. One box; omit for every live machine.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				machines: { type: "array", items: { type: "object", additionalProperties: true } },
				coverageGaps: {
					type: "array",
					items: { type: "string" },
					description: "Classes of backend work no live box can take, one line each; empty when the fleet covers everything.",
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["machines"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = optString(args, "instanceId");
			try {
				let machines = await listFleetRows(ctx.supabase);
				if (instanceId) {
					machines = machines.filter((m) => m.instanceId === instanceId);
					if (machines.length === 0) {
						throw new McpToolError(`No live worker ${instanceId}`, 404);
					}
				}
				// Classes of backend work no live box can take (lib/fleet/coverage.ts).
				const coverageGaps = coverageWarnings(await loadMachines(ctx.supabase), Date.now());
				return {
					machines,
					coverageGaps,
					nextStep: {
						workflow: "worker" as const,
						step: 2,
						label: "Run a test, cordon, recycle Chrome, or reload /worker",
						tool: "worker_test",
						args: instanceId ? { instanceId, kind: "probe" } : {},
					},
				};
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_rent",
		description:
			"Support@ only. Rent one Clore GPU box of an image family through the app, never the Clore dashboard: family=ai-image-video (ComfyUI generation, 3090 class) or browser-editor (Chrome editor, Qwen 9B/4B/0.6B by GPU, 12 GB class). The order carries the family env, the family's pinned image and a generated SSH password; SSH (port 22) and HTTP (3000) are always requested. serverId pins a marketplace host (fleet-rerent GET lists current orders); omit it for the ranked pool. Returns instanceId, image, the `ssh -p <port> root@<host>` line and the password. vision and transcribe run on SaladCloud: scale their container groups instead.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				family: {
					type: "string",
					enum: ["ai-image-video", "browser-editor"],
					description: "Which image to rent.",
				},
				serverId: {
					type: "string",
					description: "Optional Clore marketplace server id to rent exactly.",
				},
				spot: {
					type: "boolean",
					description: "Optional. Spot order instead of on-demand. Default false.",
				},
			},
			required: ["family"],
		},
		outputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
				family: { type: "string" },
				image: { type: "string" },
				imageTag: { type: "string" },
				ssh: { type: ["string", "null"] },
				sshPassword: { type: ["string", "null"] },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["instanceId", "family", "image"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const family = parseImageFamily(reqString(args, "family")) as ImageFamily | null;
			if (!family) {
				throw new McpToolError("family must be ai-image-video or browser-editor", 400);
			}
			const serverId = optString(args, "serverId");
			const spot = optBool(args, "spot") === true;
			try {
				const rented = await rentFleetMachine({ family, serverId, spot });
				return {
					...rented,
					nextStep: pollNext(rented.instanceId),
				};
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_test",
		description:
			"Support@ only. Run a smoke test on one GPU box. kind=probe is the capability battery. txt2img/image_edit/i2v/t2v/set_cuboid are locked workflows (409 if that bundle is not enabled). kind=llm asks a browser-editor box's in-Chrome Qwen (the box's tier, 9B on a 3060) for one word and returns the answer, the model that answered, fellBack and ms; ok is false on a fallback model; 409 on other families. transcribe and render_transcript enqueue pinned mcp_jobs on that instance. Returns { status: accepted|running, jobId? }. Poll mcp_job_status or worker_fleet.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
				kind: {
					type: "string",
					enum: TEST_KIND_ENUM,
				},
			},
			required: ["instanceId", "kind"],
		},
		outputSchema: {
			type: "object",
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = reqString(args, "instanceId");
			const kind = reqString(args, "kind") as FleetTestKind;
			try {
				const result = await runFleetTest({
					instanceId,
					kind,
					userId: ctx.userId,
				});
				return {
					...result,
					nextStep: pollNext(instanceId),
				};
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_llm",
		description:
			"Support@ only. Pin or unpin Qwen 3.8 27B (llama-server) on a GPU box. enabled=true starts the server and keeps gpuMode=llm with no jobs so the next prompt skips VRAM load. enabled=false unpins and returns the box to idle. 409 if the image is too old, livestream is live, or the GGUF is not on disk (worker_prefetch bundle=qwen38-27b first).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
				enabled: { type: "boolean" },
			},
			required: ["instanceId", "enabled"],
		},
		outputSchema: {
			type: "object",
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = reqString(args, "instanceId");
			const enabled = optBool(args, "enabled");
			if (enabled == null) throw new McpToolError("enabled is required", 400);
			try {
				const out = await setMachineLlm(instanceId, enabled);
				return { ok: true, instanceId, enabled, ...out.body, nextStep: pollNext(instanceId) };
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_chrome_reload",
		description:
			"Support@ only. Reload /worker pages in headless Chrome so they pick up a newly deployed app bundle. Distinct from worker_recycle (which closes Chrome). Refuses livestreamMode=live and gpuMode=llm. 409 if the image is too old.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
			},
			required: ["instanceId"],
		},
		outputSchema: {
			type: "object",
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = reqString(args, "instanceId");
			try {
				const out = await reloadMachinePages(instanceId);
				return { ok: true, instanceId, ...out.body, nextStep: pollNext(instanceId) };
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_rtmp",
		description:
			"Support@ only. Read or set this box's outbound RTMP dest (LIVESTREAM_RTMP_URL + LIVESTREAM_RTMP_KEY). Keys stay on the box (/data/stream/rtmp.json), never Postgres. Omit url/key to read. Pass both to save (YouTube/Twitch ingest URL + stream key). 409 if the image is too old for SET; GET works via stream status on current images.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
				url: {
					type: "string",
					description: "rtmp:// or rtmps:// ingest host from the platform (no stream key)",
				},
				key: { type: "string", description: "Platform stream key" },
				playbackUrl: { type: "string" },
				platform: { type: "string" },
			},
			required: ["instanceId"],
		},
		outputSchema: {
			type: "object",
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = reqString(args, "instanceId");
			const url = optString(args, "url");
			const key = optString(args, "key");
			try {
				if (url == null && key == null) {
					const rows = await listFleetRows(ctx.supabase);
					const row = rows.find((m) => m.instanceId === instanceId);
					if (!row) throw new McpToolError(`No live worker ${instanceId}`, 404);
					return { instanceId, rtmp: row.rtmp, nextStep: pollNext(instanceId) };
				}
				const out = await setMachineRtmp(instanceId, {
					url: url ?? undefined,
					key: key ?? undefined,
					playbackUrl: optString(args, "playbackUrl") ?? undefined,
					platform: optString(args, "platform") ?? undefined,
				});
				return {
					ok: true,
					instanceId,
					rtmp: out.body?.rtmp ?? out.body,
					nextStep: pollNext(instanceId),
				};
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_dedicate",
		description:
			"Support@ only. Assign a GPU box to one purchaser (Dedicated AI Machine) or release it back to the shared pool. Pass email or userId to dedicate; release=true to undedicate. Does not cancel the Clore order.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
				email: { type: "string", description: "Internal user email to dedicate to" },
				userId: { type: "string", description: "Internal users.id to dedicate to" },
				release: {
					type: "boolean",
					description: "If true, clear dedicated owner and return the box to the shared pool",
				},
			},
			required: ["instanceId"],
		},
		outputSchema: {
			type: "object",
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = reqString(args, "instanceId");
			const release = optBool(args, "release") === true;
			try {
				if (release) {
					const out = await undedicateMachine(instanceId);
					return { ...out, nextStep: pollNext(instanceId) };
				}
				const out = await dedicateMachine({
					instanceId,
					email: optString(args, "email") ?? null,
					userId: optString(args, "userId") ?? null,
				});
				return { ...out, nextStep: pollNext(instanceId) };
			} catch (e) {
				asMcpError(e);
			}
		},
	},
	{
		name: "worker_cordon",
		description:
			"Support@ only. Stop or resume new work on a live GPU box without cancelling the Clore order. cordoned=true sets enabled=false so Chrome/Comfy assignment skip it (in-flight jobs finish). cordoned=false uncordons. Use this to pin a test onto one new-image box. Autoscale still counts a cordoned ready box toward the floor so it will not rent a replacement. Does not SSH.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				instanceId: { type: "string" },
				cordoned: {
					type: "boolean",
					description: "true = take out of the pool; false = take new work again",
				},
				notes: {
					type: "string",
					default: "cordoned",
					description: "Optional. Stored on the row while cordoned.",
				},
			},
			required: ["instanceId", "cordoned"],
		},
		outputSchema: {
			type: "object",
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const instanceId = reqString(args, "instanceId");
			const cordoned = optBool(args, "cordoned");
			if (cordoned == null) throw new McpToolError("cordoned is required", 400);
			try {
				const out = await setMachineCordon(
					instanceId,
					cordoned,
					optString(args, "notes"),
				);
				return { ...out, nextStep: pollNext(instanceId) };
			} catch (e) {
				asMcpError(e);
			}
		},
	},
];
