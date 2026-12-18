/**
 * Livestream worker client. POSTs /control/stream/* on the livestream worker
 * (LIVESTREAM_WORKER_URL). Does not call ensureCloudWorker and must not write
 * worker_user_assignments.
 */

import { mintAuthorizeUrl } from "@/lib/fleet/authorize";
import { controlAuthFor } from "@/lib/fleet/registry";
import { McpToolError } from "@/lib/mcp/types";
import type { MachineView } from "@/lib/fleet/types";

function appBaseUrl(): string | null {
	return (
		process.env.WORKER_APP_BASE_URL ||
		process.env.PUBLIC_APP_URL ||
		process.env.PUBLIC_SITE_URL ||
		null
	);
}

function isSaladEditorOrSpecialist(machine: MachineView): boolean {
	const tag = (machine.imageTag ?? "").toLowerCase();
	return tag.startsWith("browser-editor") || tag.startsWith("transcribe");
}

/** The livestream worker LIVESTREAM_WORKER_URL names. Never Clore. */
export async function findLivestreamMachine(_userId: string): Promise<MachineView> {
	const override = (process.env.LIVESTREAM_WORKER_URL || "").replace(/\/$/, "");
	if (override) {
		return {
			instanceId: "livestream-override",
			provider: "manual",
			status: "ready",
			enabled: true,
			controlUrl: override,
			controlToken: process.env.SALAD_CONTROL_TOKEN || null,
			maxContexts: 1,
			gpuMode: "idle",
			contexts: 0,
			lastSeenAt: Date.now(),
			priceUsdPerHour: null,
			gpuModel: null,
			gpuArch: null,
			gpuCount: null,
			vramGb: null,
			cpuCores: null,
			cpuModel: null,
			countryCode: null,
			features: { livestream: "pass" },
			expireAt: null,
			retireAt: null,
			commissionedAt: null,
			commissionSeconds: null,
			spot: false,
			imageTag: null,
			appVersion: null,
			notes: null,
			livestreamMode: "off",
		};
	}
	throw new McpToolError(
		"No livestream worker is set up (LIVESTREAM_WORKER_URL).",
		503,
	);
}

export async function postStreamControl(
	path: string,
	body: Record<string, unknown> | null | undefined,
	userId: string,
	method: "GET" | "POST" = "POST",
): Promise<Record<string, unknown>> {
	const machine = await findLivestreamMachine(userId);
	if (machine.provider === "clore" || isSaladEditorOrSpecialist(machine)) {
		throw new McpToolError(
			"Livestream does not run on Clore.",
			503,
		);
	}
	const token = controlAuthFor(machine);
	if (!machine.controlUrl || !token) {
		throw new McpToolError("Livestream worker has no control URL/token", 503);
	}
	const url = `${machine.controlUrl.replace(/\/$/, "")}${path}`;
	const res = await fetch(url, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			...(body && method === "POST" ? { "Content-Type": "application/json" } : {}),
		},
		body: body && method === "POST" ? JSON.stringify(body) : undefined,
	});
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		throw new McpToolError(
			typeof json.error === "string" ? json.error : `stream control ${res.status}`,
			res.status === 409 ? 409 : res.status >= 400 && res.status < 500 ? res.status : 502,
		);
	}
	return json;
}

/** An authorize URL that lands on the /live compositor. */
export function mintLiveAuthorizeUrl(opts: {
	userId: string;
	pipelineId?: string | null;
	instanceId?: string | null;
}): string | null {
	const base = appBaseUrl();
	if (!base) return null;
	return mintAuthorizeUrl({
		...opts,
		appBaseUrl: base,
		next: "/live",
	});
}
