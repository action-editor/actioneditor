"use client";

/**
 * MomentList — the spans inside files where a search matched, as one list.
 *
 * A moment is a time range of one file: words said, a vision caption, text on
 * screen, an object or a tagged entity, fused by lib/media/search when several
 * land close together. The Sources tab shows them under a search result, in a
 * file's own search box and as Find similar results. Each row says when
 * (m:ss–m:ss), why (the snippet, matched words in bold) and by what (a chip per
 * matcher), and plays the preview from there when picked.
 *
 * Pure presentation: no fetching, and only the shared types from
 * lib/media/search, so it is safe anywhere in the editor bundle.
 */

import { useTranslations } from "use-intl";
import { notNear } from "@/lib/linking/spans";
import { WHOLE_SHARE } from "@/lib/media/search/coverage";
import type { MatchSource } from "@/lib/media/search/types";

/** What a row needs. A MomentHit from lib/media/search is one. */
export interface MomentRow {
	/** Start, seconds on the source clock. */
	t0: number;
	/** End, seconds on the source clock. */
	t1: number;
	snippet?: string;
	/** Strongest matcher first. */
	matchedOn?: readonly MatchSource[];
	/** The file's name, shown when the list spans files. */
	name?: string;
	provider?: string;
	fileId?: string;
	/** A matcher covering most of the file, as one row. */
	standing?: boolean;
	/** On a standing row: 0..1 of the file that matched. */
	coverage?: number;
}

/** Each matcher's chip. The Director's find answers use the same words. */
export const MOMENT_SOURCE_LABEL: Record<MatchSource, string> = {
	name: "file name",
	transcript: "spoken",
	caption: "caption",
	ocr: "on screen",
	object: "object",
	entity: "tagged",
	visual: "looks like",
	meaning: "means the same",
};

/** Seconds as m:ss. Minutes run past 59 rather than growing an hour field. */
export function formatMomentClock(sec: number): string {
	const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A moment's span, "0:42–0:48", or "0:42" when it is one instant. */
export function formatMomentSpan(t0: number, t1: number): string {
	const from = formatMomentClock(t0);
	const to = formatMomentClock(Math.max(t0, t1));
	return to === from ? from : `${from}–${to}`;
}

/** `items` without the ones starting within a second (or `withinSec`) of something in `taken`. */
export const withoutNearby = notNear;

/**
 * A snippet's plain and bold runs. `**word**` marks a matched word (the
 * search's ts_headline markers); other markup is dropped. An unpaired marker
 * stays as text.
 */
export function snippetRuns(
	text: string,
): Array<{ text: string; bold: boolean }> {
	const parts = text.replace(/<\/?[a-z][^>]*>/gi, "").split("**");
	if (parts.length % 2 === 0) {
		const tail = parts.pop() ?? "";
		parts[parts.length - 1] = `${parts[parts.length - 1]}**${tail}`;
	}
	return parts
		.map((part, i) => ({ text: part, bold: i % 2 === 1 }))
		.filter((run) => run.text.length > 0);
}

/**
 * A snippet's words with the matched ones in bold, in the surrounding text's
 * style. Text without markers renders as it is.
 */
export function SnippetText({ text }: { text: string }) {
	let offset = 0;
	const runs = snippetRuns(text).map((run) => {
		const key = offset;
		offset += run.text.length + 1;
		return { ...run, key };
	});
	return (
		<>
			{runs.map((run) =>
				run.bold ? (
					<strong key={run.key} className="font-semibold text-text-primary">
						{run.text}
					</strong>
				) : (
					<span key={run.key}>{run.text}</span>
				),
			)}
		</>
	);
}

function Snippet({ text }: { text: string }) {
	return (
		<span className="block text-10px leading-snug text-text-secondary line-clamp-2">
			<SnippetText text={text} />
		</span>
	);
}

function rowKey(m: MomentRow): string {
	return [
		m.provider ?? "",
		m.fileId ?? "",
		m.t0,
		m.t1,
		(m.matchedOn ?? []).join(","),
		m.snippet ?? "",
	].join("|");
}

export interface MomentListProps<T extends MomentRow> {
	moments: readonly T[];
	/** Called with the moment picked. Without it the rows are plain text. */
	onJump?: (moment: T) => void;
	/** False for a moment `onJump` cannot open (a file with no preview); that row is plain text. */
	canJump?: (moment: T) => boolean;
	/** Most rows shown; the rest are counted under the list. */
	max?: number;
	/** Name the file on each row, for a list that spans files. */
	showFileName?: boolean;
	/** The list's id, for the aria-controls of whatever opens it. */
	id?: string;
	/** The list's accessible name. */
	label?: string;
	className?: string;
}

export function MomentList<T extends MomentRow>({
	moments,
	onJump,
	canJump,
	max,
	showFileName = false,
	id,
	label,
	className = "",
}: MomentListProps<T>) {
	const shown =
		typeof max === "number" && max >= 0 ? moments.slice(0, max) : moments;
	const more = moments.length - shown.length;
	const t = useTranslations("editorDialogs.momentList");
	const sourceLabel = (s: MatchSource) =>
		t.has(`sources.${s}` as never) ? t(`sources.${s}` as never) : (MOMENT_SOURCE_LABEL[s] ?? s);

	return (
		<div className={className}>
			<ul id={id} aria-label={label ?? t("label")} className="space-y-0.5">
				{shown.map((m) => {
					const jump = onJump && (canJump?.(m) ?? true) ? onJump : undefined;
					const span = formatMomentSpan(m.t0, m.t1);
					const chips = [
						...new Set((m.matchedOn ?? []).map(sourceLabel)),
					];
					const body = (
						<>
							<span className="flex items-center gap-1 min-w-0 flex-wrap">
								{jump ? <span className="sr-only">{t("playFromSr")} </span> : null}
								<span className="text-10px font-medium tabular-nums text-text-primary shrink-0">
									{span}
								</span>
								{m.standing && typeof m.coverage === "number" ? (
									<span className="text-10px text-text-primary shrink-0">{m.coverage >= WHOLE_SHARE
											? t("wholeVideo")
											: t("coverage", { percent: Math.max(1, Math.round(m.coverage * 100)) })}</span>
								) : null}
								{showFileName && m.name ? (
									<span className="text-10px text-text-secondary truncate min-w-0 max-w-full">
										{m.name}
									</span>
								) : null}
								{chips.map((chip) => (
									<span
										key={chip}
										className="rounded-sm bg-background-tertiary border border-border px-1 text-8px leading-[1.75] text-text-muted shrink-0"
									>
										{chip}
									</span>
								))}
							</span>
							{m.snippet ? <Snippet text={m.snippet} /> : null}
						</>
					);
					return (
						<li key={rowKey(m)}>
							{jump ? (
								<button
									type="button"
									onClick={(e) => {
										e.stopPropagation();
										jump(m);
									}}
									title={t("playFrom", { time: formatMomentClock(m.t0) })}
									className="w-full text-left rounded px-1.5 py-1 hover:bg-background-tertiary focus-visible:outline focus-visible:outline-1 focus-visible:outline-primary transition-colors"
								>
									{body}
								</button>
							) : (
								<div className="px-1.5 py-1">{body}</div>
							)}
						</li>
					);
				})}
			</ul>
			{more > 0 ? (
				<p className="px-1.5 pt-0.5 text-9px text-text-muted">
					{t("more", { count: more })}
				</p>
			) : null}
		</div>
	);
}

export default MomentList;
