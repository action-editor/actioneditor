"use client";

import { useLocale, useTranslations } from "use-intl";
import type { FootageGap } from "@/lib/clip/timing";
import { footageGapSpans } from "@/lib/render/gate";
import type { RenderedVideoResult } from "./use-generate-run";

const BOX = "rounded border border-amber-8/30 bg-amber-9/10 p-2 space-y-0.5";

/** "No footage at 3.0–6.0 s: …", with the numbers as the reader's language writes them. */
function useGapLine(): (gaps: readonly FootageGap[]) => string {
	const t = useTranslations("pipelineGenerate.footageGap");
	const locale = useLocale();
	const number = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
	return (gaps) => t("line", { spans: footageGapSpans(gaps, (sec) => number.format(sec)) });
}

/** The editor's small print, or the size of the review card's own notes. */
type NoticeSize = "text-9px" | "text-11px";

/** The way out, in the words of the setting itself (inspector/ClipTimingSection.tsx). */
function HowToFix({ size = "text-9px" }: { size?: NoticeSize }) {
	const t = useTranslations("pipelineGenerate.footageGap");
	const setting = useTranslations("inspector.clipTiming");
	return (
		<p className={`${size} text-text-secondary leading-relaxed`}>
			{t("fix", { heading: setting("heading"), source: setting("lengths.source.label") })}
		</p>
	);
}

/**
 * On a card in To review: where the video has no footage because its clip was shorter than its
 * place in the template. The file plays and is the length the template says, so nothing else on
 * the card shows it before the video is posted.
 */
export function FootageGapNotice({ gaps, size = "text-9px" }: { gaps?: readonly FootageGap[]; size?: NoticeSize }) {
	const line = useGapLine();
	if (!gaps?.length) return null;
	return (
		<div data-footage-gap className={BOX}>
			<p className={`${size} text-amber-11 leading-relaxed`}>{line(gaps)}</p>
			<HowToFix size={size} />
		</div>
	);
}

/** The same under the Generate panel's results, one line for each video it is so for. */
export function GenerateFootageNotices({ results }: { results: readonly RenderedVideoResult[] }) {
	const line = useGapLine();
	const rows = results.filter((r) => (r.renderCheck?.footageGaps?.length ?? 0) > 0);
	if (rows.length === 0) return null;
	return (
		<div data-footage-gap className={BOX}>
			{rows.map((r) => (
				<p
					key={`${r.groupId ?? ""}-${r.jobIndex}-${r.ratioId ?? ""}-${r.templateId}`}
					className="text-9px text-amber-11 leading-relaxed"
				>
					{r.jobLabel}: {line(r.renderCheck?.footageGaps ?? [])}
				</p>
			))}
			<HowToFix />
		</div>
	);
}
