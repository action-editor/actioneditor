/**
 * Queryable box + feature matrix. A weight that is still downloading is not
 * enabled — MCP and the app read this instead of guessing from /readyz.
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import type { FleetActivity } from "./activity";
import {
	BUNDLE_FEATURE,
	FEATURE_LABELS,
	type MachineFeature,
} from "./features";
import {
	type FeatureEnablement,
	featureEnablement,
	type PrefetchSnapshot,
	parsePrefetchDetail,
} from "./prefetch-status";
import { machineFamily } from "./image-family";
import { loadMachines, loadOccupancy } from "./registry";
import { occupyingOn } from "./scheduler";
import type { FeatureStatus, MachineView } from "./types";
import {
	canUseMachine,
	machineActivity,
	recommendInstanceId,
} from "./worker-select";
import { isWorkflowMachineId } from "./workflow-stamp";

export type { FeatureEnablement, PrefetchSnapshot };
export { featureEnablement, parsePrefetchDetail };

export interface WorkerFeatureRow {
	id: string;
	label: string;
	bundle: string;
	state: FeatureEnablement;
	status: FeatureStatus | null;
}

export interface PublicWorkerStatus {
	instanceId: string;
	provider: MachineView["provider"];
	status: MachineView["status"];
	enabled: boolean;
	gpuMode: MachineView["gpuMode"];
	gpuModel: string | null;
	vramGb: number | null;
	imageTag: string | null;
	/** ai-image-video | browser-editor | vision | transcribe; null for own-machine and manual boxes. */
	imageFamily: MachineView["imageFamily"] | null;
	/** The editor image's LLM tier (qwen9b | qwen4b | gemma270m) once probed. */
	llmTier: string | null;
	lastSeenAt: number;
	livestreamMode: MachineView["livestreamMode"];
	contexts: number;
	occupyingUserCount: number;
	/** Exclusive Chrome slot for this caller (not dedicated to someone else). */
	usable: boolean;
	/** False: this box may do Chrome, Comfy, and vision, never language mode. */
	llmAllowed: boolean;
	dedicated: boolean;
	dedicatedToYou: boolean;
	activity: FleetActivity;
	prefetch: PrefetchSnapshot | null;
	/** Why the last worker-page open failed, when no Chrome page is up. */
	chromeError: string | null;
	features: WorkerFeatureRow[];
}

export function publicWorkerStatus(
	machine: Pick<
		MachineView,
		| "instanceId"
		| "provider"
		| "status"
		| "enabled"
		| "gpuMode"
		| "gpuModel"
		| "vramGb"
		| "imageTag"
		| "lastSeenAt"
		| "livestreamMode"
		| "features"
	> &
		Partial<
			Pick<
				MachineView,
				| "contexts"
				| "maxContexts"
				| "dedicatedUserId"
				| "llmAllowed"
				| "imageFamily"
				| "llmTier"
			>
		>,
	prefetch: PrefetchSnapshot | null,
	opts?: {
		occupyingUserCount?: number;
		now?: number;
		userId?: string | null;
		usable?: boolean;
		chromeError?: string | null;
	},
): PublicWorkerStatus {
	const features: WorkerFeatureRow[] = Object.entries(BUNDLE_FEATURE).map(
		([bundle, id]) => ({
			id,
			label: FEATURE_LABELS[id] ?? id,
			bundle,
			state: featureEnablement(id, machine.features[id], prefetch),
			status: machine.features[id] ?? null,
		}),
	);
	if (machine.features.livestream) {
		features.push({
			id: "livestream",
			label: FEATURE_LABELS.livestream,
			bundle: "livestream",
			state: featureEnablement("livestream", machine.features.livestream, null),
			status: machine.features.livestream,
		});
	}
	if (machine.features.comfy_install) {
		features.push({
			id: "comfy_install",
			label: FEATURE_LABELS.comfy_install,
			bundle: "comfy-install",
			state: featureEnablement(
				"comfy_install",
				machine.features.comfy_install,
				null,
			),
			status: machine.features.comfy_install,
		});
	}
	const occupyingUserCount = opts?.occupyingUserCount ?? 0;
	const now = opts?.now ?? Date.now();
	const userId = opts?.userId ?? null;
	const contexts = machine.contexts ?? 0;
	const dedicatedUserId = machine.dedicatedUserId ?? null;
	const view = {
		maxContexts: machine.maxContexts ?? 1,
		controlUrl: null,
		controlToken: null,
		priceUsdPerHour: null,
		gpuArch: null,
		gpuCount: null,
		cpuCores: null,
		cpuModel: null,
		countryCode: null,
		expireAt: null,
		retireAt: null,
		commissionedAt: null,
		commissionSeconds: null,
		spot: false,
		appVersion: null,
		notes: null,
		...machine,
		contexts,
		dedicatedUserId,
	} as MachineView;
	const usable =
		opts?.usable ??
		(machine.status === "ready" &&
			machine.enabled &&
			machine.gpuMode !== "comfy" &&
			machine.gpuMode !== "llm" &&
			(machine.livestreamMode ?? "off") !== "live" &&
			occupyingUserCount === 0 &&
			(!dedicatedUserId || dedicatedUserId === userId));
	return {
		instanceId: machine.instanceId,
		provider: machine.provider,
		status: machine.status,
		enabled: machine.enabled,
		gpuMode: machine.gpuMode,
		gpuModel: machine.gpuModel,
		vramGb: machine.vramGb,
		imageTag: machine.imageTag,
		imageFamily: machineFamily(machine),
		llmTier: machine.llmTier ?? null,
		lastSeenAt: machine.lastSeenAt,
		livestreamMode: machine.livestreamMode ?? "off",
		contexts,
		occupyingUserCount,
		usable,
		llmAllowed: machine.llmAllowed !== false,
		dedicated: Boolean(dedicatedUserId),
		dedicatedToYou: Boolean(userId && dedicatedUserId === userId),
		activity: machineActivity(
			view,
			occupyingUserCount,
			now,
			opts?.chromeError,
		),
		prefetch,
		chromeError: opts?.chromeError ?? null,
		features,
	};
}

export async function loadPublicWorkerStatus(opts?: {
	userId?: string | null;
	now?: number;
}): Promise<PublicWorkerStatus[]> {
	const supabase = getServiceSupabase();
	const now = opts?.now ?? Date.now();
	const userId = opts?.userId ?? null;
	const [loaded, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	// Every account reads this list. Nobody may occupy a HighLevel workflow machine, and its id
	// holds the agency's or the location's own id.
	const machines = loaded.filter((m) => !isWorkflowMachineId(m.instanceId));
	const ids = machines.map((m) => m.instanceId);
	const prefetchById = new Map<string, PrefetchSnapshot>();
	const chromeErrorById = new Map<string, string>();
	if (ids.length > 0) {
		const { data } = await supabase
			.from("machine_capabilities")
			.select("instance_id, feature, status, detail")
			.in("instance_id", ids)
			.in("feature", ["comfy_prefetch", "chrome_open"]);
		for (const row of data ?? []) {
			if (row.feature === "comfy_prefetch") {
				const snap = parsePrefetchDetail(row.detail);
				if (snap) prefetchById.set(row.instance_id as string, snap);
			} else if (row.feature === "chrome_open" && row.status === "fail") {
				const detail = row.detail as { message?: unknown } | null;
				const message =
					typeof detail?.message === "string" ? detail.message.trim() : "";
				if (message) chromeErrorById.set(row.instance_id as string, message);
			}
		}
	}
	return machines
		.filter((m) => m.status !== "terminated")
		.map((m) => {
			const occupyingUserCount = occupyingOn(
				occupancy,
				m.instanceId,
				now,
			).length;
			return publicWorkerStatus(m, prefetchById.get(m.instanceId) ?? null, {
				occupyingUserCount,
				now,
				userId,
				usable: canUseMachine({ machine: m, occupancy, now, userId }),
				chromeError: chromeErrorById.get(m.instanceId) ?? null,
			});
		});
}

export { recommendInstanceId };

export const PREFETCH_BUNDLES = Object.keys(BUNDLE_FEATURE);

export function isPrefetchBundle(
	id: string,
): id is keyof typeof BUNDLE_FEATURE {
	return id in BUNDLE_FEATURE;
}

export type { MachineFeature };
