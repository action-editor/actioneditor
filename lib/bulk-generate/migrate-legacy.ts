/**
 * migrate-legacy.ts — read a retired planner plan as a per-ratio assignment.
 *
 * The planner stacked several templates per output (an intro, a clip band, an
 * outro) and composited them at generate time. The new model has one template
 * per ratio holding all of that as clips, so most old plans cannot be carried
 * over automatically: flattening three templates into one is an editing job
 * with layout decisions in it, and guessing wrong produces a video the user
 * never authored.
 *
 * What *can* be carried over is the plan that was already one template: a single
 * content slide, optionally with its own per-ratio variants, plus at most one
 * clip band. That maps exactly onto `templatesByRatio` plus a `CLIP_SRC` merge
 * column, so we do it and say so. Everything else is left alone and reported as
 * needing the user, which is the honest answer — the old `slides` JSON stays in
 * the settings either way, unread.
 */

import type { BulkGenerateConfig, PlannerSlide } from "./types";
import { normalizeMergeKey } from "./merge-keys";
import { normalizeMergeData } from "./merge-data";

/** The column an auto-mapped clip band reads its footage from. */
export const LEGACY_CLIP_SRC_KEY = "CLIP_SRC";

export type LegacyPlanVerdict =
	/** Nothing to do: no old slides, or `templatesByRatio` is already set. */
	| { kind: "none" }
	/** One content template: mapped onto the ratios it can be. */
	| {
			kind: "mapped";
			templatesByRatio: Record<string, string>;
			/** Merge columns the mapping introduced (the clip band's src). */
			addedColumns: string[];
			/** Ratios the old plan had no template for — user must author these. */
			unmappedRatios: string[];
	  }
	/** Stacked slides. Not flattened; the user has to author per-ratio templates. */
	| { kind: "manual"; reason: string; contentSlides: number };

function isAutoManaged(slide: PlannerSlide): boolean {
	return slide.kind === "caption" || slide.kind === "presenter";
}

function isClipBand(slide: PlannerSlide): boolean {
	return slide.kind === "clip";
}

/**
 * Decide what an old plan can become, without changing anything.
 *
 * Auto-managed caption and presenter slides are ignored rather than counted as
 * stacking: they were injected by pipeline-wide toggles, not authored, and their
 * replacement is a `fill` clip on the template.
 */
export function readLegacyPlan(
	config: BulkGenerateConfig | null | undefined,
): LegacyPlanVerdict {
	const slides = config?.slides ?? [];
	if (slides.length === 0) return { kind: "none" };
	// An assignment that already exists wins; the old plan is history.
	if (Object.keys(config?.templatesByRatio ?? {}).length > 0) {
		return { kind: "none" };
	}

	const content = slides.filter((s) => !isAutoManaged(s) && !isClipBand(s));
	const clipBands = slides.filter(isClipBand);

	if (content.length === 0) {
		// A clip band on its own has no layout to carry over — the user still has
		// to author a template, even if it is one full-bleed clip.
		return {
			kind: "manual",
			reason:
				"The old plan had footage but no template. Author a template for each ratio with a clip whose length comes from its source.",
			contentSlides: 0,
		};
	}
	if (content.length > 1) {
		return {
			kind: "manual",
			reason: `The old plan stacked ${content.length} templates per video. Rebuild those layers as clips in one template per ratio — they are not flattened automatically.`,
			contentSlides: content.length,
		};
	}
	if (clipBands.length > 1) {
		return {
			kind: "manual",
			reason: `The old plan concatenated ${clipBands.length} footage bands. Add that many source clips to one template per ratio instead.`,
			contentSlides: content.length,
		};
	}

	const slide = content[0];
	const targets = config?.reframe?.targetRatios ?? [];
	const perRatio = slide.ratioTemplates ?? {};

	const templatesByRatio: Record<string, string> = {};
	const unmappedRatios: string[] = [];
	for (const ratio of targets) {
		const dedicated = perRatio[ratio];
		if (dedicated) {
			templatesByRatio[ratio] = dedicated;
			continue;
		}
		// The base template was authored at one size and reframed into the others.
		// Claiming it fits every ratio is exactly the guess this model rejects, so
		// only the ratio it was actually laid out for is carried over.
		unmappedRatios.push(ratio);
	}
	// With no dedicated variants at all, the base template is still the plan; give
	// it to the first target rather than mapping nothing.
	if (Object.keys(templatesByRatio).length === 0 && targets.length > 0) {
		templatesByRatio[targets[0]] = slide.templateId;
		unmappedRatios.splice(unmappedRatios.indexOf(targets[0]), 1);
	}
	if (targets.length === 0) {
		return {
			kind: "manual",
			reason:
				"The old plan had no target ratios. Pick the ratios to render, then assign a template to each.",
			contentSlides: 1,
		};
	}

	const addedColumns = clipBands.length === 1
		? [normalizeMergeKey(clipBands[0].csvSrcKeys?.src) || LEGACY_CLIP_SRC_KEY]
		: [];

	return { kind: "mapped", templatesByRatio, addedColumns, unmappedRatios };
}

/**
 * Apply the mapping `readLegacyPlan` found, returning a new config.
 *
 * `slides` is left in place: it is never read, and dropping it would take away
 * the only record of what the user had if the mapping turns out to be wrong.
 */
export function migrateLegacyPlan(
	config: BulkGenerateConfig,
): { config: BulkGenerateConfig; verdict: LegacyPlanVerdict } {
	const verdict = readLegacyPlan(config);
	if (verdict.kind !== "mapped") return { config, verdict };

	const columns = new Set([
		...(normalizeMergeData(config.mergeData).columns ?? []),
		...verdict.addedColumns,
	]);
	const existing = normalizeMergeData(config.mergeData);

	return {
		config: {
			...config,
			templatesByRatio: { ...verdict.templatesByRatio },
			mergeData: {
				rows: existing.rows,
				columns: [...columns],
			},
			defaultMergeFields: [
				...new Set([
					...(config.defaultMergeFields ?? []),
					...verdict.addedColumns,
				]),
			],
		},
		verdict,
	};
}

/** One line of UI copy for a verdict, or null when there is nothing to say. */
export function describeLegacyPlan(verdict: LegacyPlanVerdict): string | null {
	if (verdict.kind === "none") return null;
	if (verdict.kind === "manual") return verdict.reason;
	const ratios = Object.keys(verdict.templatesByRatio).join(", ");
	const carried = `Carried your old plan over to ${ratios}.`;
	if (verdict.unmappedRatios.length === 0) return carried;
	return `${carried} ${verdict.unmappedRatios.join(", ")} still needs a template authored at that size.`;
}
