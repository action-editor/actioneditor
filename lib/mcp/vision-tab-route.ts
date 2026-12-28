/**
 * vision-tab-route.ts — may this vision job run in the user's own tab?
 *
 * The decision behind "Describe, ask and compare" in Settings → AI Models,
 * taken out of the relay so a row written without the relay follows the same
 * rule: the layout QC queued after every render (lib/pipeline/agent/
 * finish-render.ts and dispatch.ts) used to be inserted bare, so a box always
 * took it whatever the setting said. The pure rule is
 * lib/mcp/understand-route.ts; this module supplies the rows.
 *
 * Also the reader of the account's route fields. Every row of
 * device_ai_preferences carries them (lib/browser-ai/account-route-fields.ts)
 * and the newest row that has the field answers, so a row a device wrote
 * without the preference does not hide the account's choice.
 */

import { type AccountRouteField, newestAccountField } from "@/lib/browser-ai/account-route-fields";
import { entitlementsEnforced, hasFeatureFor } from "@/lib/plan/entitlements-read";
import { fleetHasComfyFeature } from "@/lib/fleet/features";
import { loadMachinesFor } from "@/lib/fleet/registry";
import { QC_QUICK_ARG } from "@/lib/render/qc";
import { getServiceSupabase } from "@/lib/supabase/service";
import { parseIndexPreference } from "./index-route";
import { onlineDeviceCapabilities } from "./online-devices";
import { routeUnderstandToBrowser, TAB_VISION_TOOLS } from "./understand-route";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

/** The route fields of the one browser AI preference. */
export type BrowserAiRouteField = AccountRouteField;

/** How many of the user's newest rows are read for a field. */
export const PREFERENCE_ROWS_READ = 20;

/**
 * One field of the user's browser AI preference
 * (lib/browser-ai/browser-ai-preference.ts), mirrored to
 * device_ai_preferences.browser_ai on every device. Absent → undefined, which
 * the parsers read as auto.
 */
export async function browserAiPreferenceField(
	supabase: ServiceClient,
	userId: string,
	field: BrowserAiRouteField,
): Promise<unknown> {
	try {
		const { data } = await supabase
			.from("device_ai_preferences")
			.select("browser_ai, updated_at")
			.eq("user_id", userId)
			.order("updated_at", { ascending: false })
			.limit(PREFERENCE_ROWS_READ);
		return newestAccountField((data ?? []) as { browser_ai: unknown }[], field);
	} catch {
		return undefined;
	}
}

/** Several fields at once, from one read of the user's newest rows (the generation rows of "Where work runs"). */
export async function browserAiPreferenceFields<F extends BrowserAiRouteField>(
	supabase: ServiceClient,
	userId: string,
	fields: readonly F[],
): Promise<Partial<Record<F, unknown>>> {
	const out: Partial<Record<F, unknown>> = {};
	try {
		const { data } = await supabase
			.from("device_ai_preferences")
			.select("browser_ai, updated_at")
			.eq("user_id", userId)
			.order("updated_at", { ascending: false })
			.limit(PREFERENCE_ROWS_READ);
		const rows = (data ?? []) as { browser_ai: unknown }[];
		for (const field of fields) {
			const value = newestAccountField(rows, field);
			if (value !== undefined) out[field] = value;
		}
	} catch {
		// Unread: today's order.
	}
	return out;
}

/** A route field of the user's browser AI preference, for server tools outside the relay. */
export async function userBrowserAiPreference(userId: string, field: BrowserAiRouteField): Promise<unknown> {
	if (!userId) return undefined;
	return browserAiPreferenceField(getServiceSupabase(), userId, field);
}

function readArg(args: Record<string, unknown> | undefined, key: string): string | null {
	const value = args?.[key];
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * A plan without cloud processing (enforced): its vision work runs in its
 * own tab or not at all, so the tab route ignores the preference and the
 * fleet for it. A read that fails counts as paid, like the fleet gate.
 */
export async function lacksCloudCompute(userId: string, args: Record<string, unknown> | undefined): Promise<boolean> {
	if (!entitlementsEnforced()) return false;
	try {
		return !(await hasFeatureFor(userId, "cloud_compute", {
			pipelineId: readArg(args, "pipelineId"),
		}));
	} catch {
		return false;
	}
}

export interface TabVisionInput {
	userId: string;
	tool: string;
	args: Record<string, unknown> | undefined;
}

export interface TabVisionRoute {
	/** The job's args stamped for the tab (`__browserIndex`, and `__tabOnly` when no box may take it). */
	args: Record<string, unknown>;
	reason: string;
}

/**
 * The args to enqueue for the user's tab, or null to keep the box path. The
 * job carries the index stamp, so a box may still take it after the grace
 * window when the tab does not claim it.
 */
export async function tabVisionArgs(supabase: ServiceClient, input: TabVisionInput): Promise<TabVisionRoute | null> {
	const args = input.args ?? {};
	if (!TAB_VISION_TOOLS.includes(input.tool)) return null;
	if (args.__workerOnly === true) return null;
	// The compare reaches the relay only when no GPU box can run
	// /control/compare, or when the user put this device first
	// (lib/mcp/tools/editor/generation.ts): no box counts as live for it.
	const compare = input.tool === "editor_compare_media";
	const pinned =
		(typeof args.instanceId === "string" && args.instanceId.trim() !== "") ||
		(typeof args.__instanceId === "string" && args.__instanceId.trim() !== "");
	const [devices, machines, preference, free] = await Promise.all([
		onlineDeviceCapabilities(supabase, input.userId),
		loadMachinesFor(supabase, input.userId),
		browserAiPreferenceField(supabase, input.userId, "understandInBrowser"),
		lacksCloudCompute(input.userId, args),
	]);
	const tabOnly = args.__tabOnly === true || free;
	const route = routeUnderstandToBrowser({
		tool: input.tool,
		mode: args.mode ?? "describe",
		boxOnly: pinned,
		devices,
		preference: parseIndexPreference(preference),
		boxLive:
			!compare &&
			fleetHasComfyFeature(machines, "llm_qwen38_vision"),
		tabOnly,
	});
	if (!route.browser) return null;
	return {
		args: {
			...args,
			__browserIndex: true,
			preferContainer: false,
			...(tabOnly ? { __tabOnly: true } : {}),
		},
		reason: route.reason,
	};
}

/**
 * The args for a row written outside the relay (the QC queued after a
 * render): stamped for the tab when the rule says so, else as given, so the
 * box takes it at once as before.
 */
export async function tabRoutedArgs(
	supabase: ServiceClient,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
	/** `full`: the verdict lets a post go out with nobody looking, so the pictures are looked at however long it takes. */
	opts: { full?: boolean } = {},
): Promise<Record<string, unknown>> {
	const routed = await tabVisionArgs(supabase, { userId, tool, args }).catch(() => null);
	if (!routed) return (await ownMachineRowArgs(supabase, userId, tool, args, opts).catch(() => null)) ?? args;
	console.log(`[mcp] ${tool} runs in the user's tab: ${routed.reason}`);
	return routed.args;
}

/**
 * The same row when no tab takes it and this site has no cloud worker: held for the person's own
 * cloud machine, whose page answers it (lib/fleet/own-machine-index.ts), as the relay does for a
 * called one (relay.ts ownMachineAsk). Null with no such machine, or a row that says where it runs.
 * On a machine with no graphics card the check looks at the file and for nudity only (QC_QUICK_ARG),
 * unless `full` is asked for: it runs after every render, and would hold the machine for minutes.
 */
async function ownMachineRowArgs(
	supabase: ServiceClient,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
	opts: { full?: boolean },
): Promise<Record<string, unknown> | null> {
	const { OWN_MACHINE_ASK_TOOLS, OWN_MACHINE_INDEX_ARG } = await import("@/lib/fleet/own-machine-index");
	if (!OWN_MACHINE_ASK_TOOLS.includes(tool)) return null;
	if (args.__workerOnly === true || args.__tabOnly === true) return null;
	if ([args.instanceId, args.__instanceId].some((pin) => typeof pin === "string" && pin.trim() !== "")) return null;
	const { isContainerFallbackEnabled } = await import("./fallback-policy");
	if (isContainerFallbackEnabled()) return null;
	const { holdForOwnCloud } = await import("@/lib/fleet/own-cloud");
	const held = await holdForOwnCloud(supabase as never, { userId, tool, args: { ...args, [OWN_MACHINE_INDEX_ARG]: true, __workerOnly: true } });
	if (!held) return null;
	const quick = tool === "queue_qc_render" && held.kind === "box_chrome_light" && !opts.full;
	console.log(`[mcp] ${tool} runs on the person's own cloud machine${quick ? ", the quick check" : ""}: no cloud worker here and no tab took it`);
	return quick ? { ...held.args, [QC_QUICK_ARG]: true } : held.args;
}
