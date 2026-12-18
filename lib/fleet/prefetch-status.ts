/**
 * Weight-bundle enablement from prefetch.done / bundles.ready — not a stale
 * capability "pass" from an old nodes-present probe.
 */

import { BUNDLE_FEATURE } from "./features";
import type { FeatureStatus } from "./types";

export type FeatureEnablement =
	| "enabled"
	| "downloading"
	| "queued"
	| "failed"
	| "unavailable";

export interface PrefetchSnapshot {
	running: boolean;
	current: string | null;
	done: string[];
	failed: string[];
	queued?: string[];
	order?: string[];
	bundles?: Record<string, string>;
	startedAt?: string | null;
	finishedAt?: string | null;
}

/**
 * Inverting BUNDLE_FEATURE needs it to be one-to-one, and nothing in its type
 * says so. When `vision-index` was added alongside `nudenet-320n` under a
 * shared `nudenet` feature, `Object.fromEntries` kept only the last of the two
 * and the feature silently began tracking a bundle whose weights it does not
 * use — a wrong reading for every box, shipped for a whole commit.
 *
 * So a collision throws here instead. It can only be a mapping typo, never
 * runtime data, so it surfaces on import in any test that touches the fleet
 * rather than becoming a quietly wrong enablement in production.
 */
function invertBundleFeature(): Record<string, string> {
	const byFeature: Record<string, string> = {};
	for (const [bundle, feature] of Object.entries(BUNDLE_FEATURE)) {
		const taken = byFeature[feature];
		if (taken) {
			throw new Error(
				`BUNDLE_FEATURE maps both "${taken}" and "${bundle}" to feature ` +
					`"${feature}". A feature needs its own bundle, or enablement ` +
					"silently tracks whichever one is listed last.",
			);
		}
		byFeature[feature] = bundle;
	}
	return byFeature;
}

const FEATURE_TO_BUNDLE = invertBundleFeature();

function asStringArray(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	return v.filter((x): x is string => typeof x === "string");
}

export function parsePrefetchDetail(detail: unknown): PrefetchSnapshot | null {
	if (!detail || typeof detail !== "object") return null;
	const d = detail as Record<string, unknown>;
	return {
		running: d.running === true,
		current: typeof d.current === "string" ? d.current : null,
		done: asStringArray(d.done),
		failed: asStringArray(d.failed),
		queued: asStringArray(d.queued),
		order: asStringArray(d.order),
		bundles:
			d.bundles && typeof d.bundles === "object"
				? (d.bundles as Record<string, string>)
				: undefined,
		startedAt: typeof d.startedAt === "string" ? d.startedAt : null,
		finishedAt: typeof d.finishedAt === "string" ? d.finishedAt : null,
	};
}

function hasPrefetchEvidence(prefetch: PrefetchSnapshot): boolean {
	return (
		prefetch.running ||
		prefetch.current != null ||
		prefetch.done.length > 0 ||
		prefetch.failed.length > 0 ||
		(prefetch.queued?.length ?? 0) > 0 ||
		(prefetch.bundles != null && Object.keys(prefetch.bundles).length > 0) ||
		Boolean(prefetch.startedAt) ||
		Boolean(prefetch.finishedAt)
	);
}

export function weightOnDisk(bundle: string, prefetch: PrefetchSnapshot): boolean {
	if (prefetch.done.includes(bundle)) return true;
	return prefetch.bundles?.[bundle] === "ready";
}

/** True when this prefetch session has a row for the bundle, even a pending one. */
function prefetchMentionsBundle(prefetch: PrefetchSnapshot, bundle: string): boolean {
	if (prefetch.current === bundle) return true;
	if (prefetch.done.includes(bundle)) return true;
	if (prefetch.failed.includes(bundle)) return true;
	if (prefetch.queued?.includes(bundle)) return true;
	if (prefetch.order?.includes(bundle)) return true;
	return prefetch.bundles != null && Object.hasOwn(prefetch.bundles, bundle);
}

/** Persist pass/fail only when prefetch has disk evidence — not a nodes-present probe. */
export function weightFeatureStamps(
	prefetch: PrefetchSnapshot,
): Array<{ feature: string; bundle: string; status: "pass" | "fail" | "unknown" }> {
	if (!hasPrefetchEvidence(prefetch)) return [];
	const rows: Array<{
		feature: string;
		bundle: string;
		status: "pass" | "fail" | "unknown";
	}> = [];
	for (const [bundle, feature] of Object.entries(BUNDLE_FEATURE)) {
		if (weightOnDisk(bundle, prefetch)) {
			rows.push({ feature, bundle, status: "pass" });
			continue;
		}
		if (
			prefetch.failed.includes(bundle) ||
			prefetch.bundles?.[bundle] === "failed"
		) {
			rows.push({ feature, bundle, status: "fail" });
			continue;
		}
		rows.push({ feature, bundle, status: "unknown" });
	}
	return rows;
}

export function featureEnablement(
	feature: string,
	status: FeatureStatus | undefined,
	prefetch: PrefetchSnapshot | null,
): FeatureEnablement {
	const bundle = FEATURE_TO_BUNDLE[feature];
	if (bundle && prefetch && hasPrefetchEvidence(prefetch)) {
		if (prefetch.current === bundle) return "downloading";
		if (prefetch.failed.includes(bundle)) return "failed";
		if (prefetch.bundles?.[bundle] === "downloading") return "downloading";
		if (prefetch.bundles?.[bundle] === "failed") return "failed";
		// The heartbeat clears a plain weights failure once the files land, so a
		// `fail` still here came from a run that failed with the files on disk.
		if (weightOnDisk(bundle, prefetch)) return status === "fail" ? "failed" : "enabled";
		// Qwen3-VL and the vision index are baked after boot. A Comfy prefetch
		// that never mentioned them must not turn that disk pass back into unknown.
		if (
			(feature === "llm_qwen38_vision" || feature === "vision_index") &&
			!prefetchMentionsBundle(prefetch, bundle)
		) {
			if (status === "pass") return "enabled";
			if (status === "fail") return "failed";
			if (status === "unknown" || status === "degraded") return "queued";
			return "unavailable";
		}
		if (prefetch.running || prefetch.queued?.includes(bundle)) return "queued";
		// Session finished (or heartbeat listed other bundles only). Stale
		// nodes-present pass must not look enabled.
		if (status === "fail") return "failed";
		return "queued";
	}
	if (status === "pass") return "enabled";
	if (status === "fail") return "failed";
	if (status === "unknown" || status === "degraded") return "queued";
	return "unavailable";
}

/** Downgrade stale capability pass so featurePasses / the scheduler match disk. */
export function reconcileWeightFeatures(
	features: Record<string, FeatureStatus>,
	prefetch: PrefetchSnapshot | null,
): Record<string, FeatureStatus> {
	if (!prefetch || !hasPrefetchEvidence(prefetch)) return features;
	const next = { ...features };
	for (const feature of Object.values(BUNDLE_FEATURE)) {
		const state = featureEnablement(feature, next[feature], prefetch);
		if (state === "enabled") next[feature] = "pass";
		else if (state === "failed") next[feature] = "fail";
		else if (next[feature] === "pass") next[feature] = "unknown";
	}
	return next;
}

/**
 * Heartbeat query params omit `bundles`. Keep the last disk map so a Wan
 * that is already ready is not wiped while Qwen is the current extra.
 */
export function mergePrefetchHeartbeat(
	existing: unknown,
	incoming: {
		running: boolean;
		current: string | null;
		done: string[];
		failed: string[];
	},
): Record<string, unknown> {
	const prev = parsePrefetchDetail(existing);
	const bundles: Record<string, string> = { ...(prev?.bundles ?? {}) };
	for (const [id, state] of Object.entries(bundles)) {
		if (state === "downloading" && id !== incoming.current) delete bundles[id];
	}
	for (const id of incoming.done) bundles[id] = "ready";
	for (const id of incoming.failed) bundles[id] = "failed";
	if (incoming.current) bundles[incoming.current] = "downloading";
	return {
		source: "heartbeat",
		running: incoming.running,
		current: incoming.current,
		done: incoming.done,
		failed: incoming.failed,
		queued: prev?.queued,
		order: prev?.order,
		bundles,
		startedAt: prev?.startedAt ?? null,
		finishedAt: incoming.running ? null : (prev?.finishedAt ?? null),
	};
}
