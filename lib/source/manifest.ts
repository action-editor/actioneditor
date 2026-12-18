/**
 * lib/source/manifest.ts — find the parts manifest for a source, one way.
 *
 * A source too large to store whole exists as N overlapping parts, and its
 * manifest lives on `external_media_transcripts.parts_json`, keyed on
 * `(provider, provider_file_id)`. Several callers need it — transcription, media
 * import, footage resolution — and each had its own copy of the lookup, so a
 * caller that forgot it silently treated part 1 as the whole source.
 */

import {
	type SourcePartsManifest,
	parseManifest,
} from "@/lib/bulk-generate/source-parts";

export interface ManifestLookup {
	provider?: string;
	fileId?: string;
	/**
	 * A manifest the dispatcher already resolved. Preferred over a lookup: on the
	 * headless worker the lookup depends on a session cookie the worker may not
	 * have, while a manifest passed through always works.
	 */
	parts?: unknown;
	totalDurationSec?: unknown;
}

/**
 * The manifest for a source, or null when it has none (the ordinary case).
 *
 * Never throws: a source with no manifest and a manifest that could not be
 * reached both mean "treat this as a single file", which is what every caller
 * did before manifests existed.
 */
export async function resolveSourceManifest(
	lookup: ManifestLookup,
): Promise<SourcePartsManifest | null> {
	const passed = parseManifest({
		parts: lookup.parts,
		totalDurationSec: lookup.totalDurationSec,
	});
	if (passed) return passed;

	const { provider, fileId } = lookup;
	if (!provider || !fileId) return null;
	try {
		const res = await fetch(
			`/api/external-transcripts?provider=${encodeURIComponent(provider)}&fileIds=${encodeURIComponent(fileId)}`,
			{ credentials: "include" },
		);
		if (!res.ok) return null;
		const { items } = (await res.json()) as {
			items?: Record<string, { parts_json?: unknown }>;
		};
		return parseManifest(items?.[fileId]?.parts_json);
	} catch (err) {
		console.warn("[source-manifest] lookup failed:", err);
		return null;
	}
}
