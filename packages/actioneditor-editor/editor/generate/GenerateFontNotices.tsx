"use client";

import { fontsMissingWarning } from "@/lib/fonts/web-fonts";
import type { RenderedVideoResult } from "./use-generate-run";

/**
 * Under the Generate panel's results: each video that drew some of its text
 * in a fallback font, and what to do about it. The file was still made and
 * queued, so nothing else on the panel says so.
 */
export function GenerateFontNotices({ results }: { results: readonly RenderedVideoResult[] }) {
	const rows = results.filter((r) => (r.fontsMissing?.length ?? 0) > 0);
	if (rows.length === 0) return null;
	const families = [...new Set(rows.flatMap((r) => r.fontsMissing ?? []))];
	return (
		<div className="rounded border border-amber-8/30 bg-amber-9/10 p-2 space-y-0.5">
			{rows.map((r) => (
				<p
					key={`${r.groupId ?? ""}-${r.jobIndex}-${r.ratioId ?? ""}-${r.templateId}`}
					className="text-9px text-amber-11 leading-relaxed"
				>
					{r.jobLabel}: {(r.fontsMissing ?? []).join(", ")} drawn in a fallback font
				</p>
			))}
			<p className="text-9px text-text-secondary leading-relaxed">{fontsMissingWarning(families)}</p>
		</div>
	);
}
