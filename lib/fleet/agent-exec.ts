/**
 * Execute one allowlisted fleet-agent tool. Tokens stay on the app's server.
 */

import { withStoreAccount } from "@/lib/source/store/account";
import {
	filterAgentTools,
	isToolAllowed,
} from "@/lib/fleet/agent-allowlist";
import { FleetOpError, prefetchMachine, recycleMachine, runFleetTest } from "@/lib/fleet/ops";
import { getTool } from "@/lib/mcp/registry";
import { McpToolError } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";

export function openAiToolsFor(names: string[]): Array<{
	type: "function";
	function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
	return names.map((name) => {
		const tool = name === "probe" ? getTool("worker_test") : getTool(name);
		return {
			type: "function",
			function: {
				name,
				description: tool?.description ?? name,
				parameters: (tool?.inputSchema as unknown as Record<string, unknown>) ?? {
					type: "object",
					properties: {},
				},
			},
		};
	});
}

export async function executeAgentTool(opts: {
	name: string;
	args: Record<string, unknown>;
	allowlist: string[];
	userId: string;
	instanceId?: string | null;
}): Promise<Record<string, unknown>> {
	const allow = filterAgentTools(opts.allowlist);
	if (!isToolAllowed(opts.name, allow)) {
		return { error: `tool not on allowlist: ${opts.name}` };
	}
	const supabase = getServiceSupabase();
	const args = { ...(opts.args ?? {}) };
	if (
		!args.instanceId &&
		opts.instanceId &&
		(opts.name === "probe" ||
			opts.name === "worker_prefetch" ||
			opts.name === "worker_recycle" ||
			opts.name === "worker_status")
	) {
		args.instanceId = opts.instanceId;
	}
	const ctx = { userId: opts.userId, supabase };

	try {
		if (opts.name === "probe") {
			const instanceId = String(args.instanceId ?? opts.instanceId ?? "");
			if (!instanceId) return { error: "instanceId is required" };
			return await runFleetTest({
				instanceId,
				kind: "probe",
				userId: opts.userId,
			});
		}
		if (opts.name === "worker_prefetch") {
			const bundle = String(args.bundle ?? "");
			const instanceId = String(args.instanceId ?? opts.instanceId ?? "");
			if (!bundle || !instanceId) {
				return { error: "bundle and instanceId are required" };
			}
			const out = await prefetchMachine(instanceId, bundle);
			return { ok: true, ...(out.body ?? {}) };
		}
		if (opts.name === "worker_recycle") {
			const instanceId = String(args.instanceId ?? opts.instanceId ?? "");
			if (!instanceId) return { error: "instanceId is required" };
			const out = await recycleMachine(instanceId, args.force !== false);
			return { ok: true, ...(out.body ?? {}) };
		}
		const tool = getTool(opts.name);
		if (!tool?.handler) {
			return { error: `no server handler for ${opts.name}` };
		}
		// The fleet agent works for one person: their own search store namespaces (lib/source/store/account.ts).
		const result = await withStoreAccount(opts.userId, async () => tool.handler?.(args, ctx));
		return result && typeof result === "object"
			? (result as Record<string, unknown>)
			: { ok: true, result };
	} catch (e) {
		if (e instanceof McpToolError || e instanceof FleetOpError) {
			return { error: e.message, status: e.status };
		}
		return { error: e instanceof Error ? e.message : String(e) };
	}
}
