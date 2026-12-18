"use client";

/**
 * Find similar: the other files, and the moments in them, that are like one
 * file or one moment of it. GET /api/media/similar runs lib/media/search's
 * findSimilar over what the caller can reach: the same people (face and
 * appearance matches), the same objects and tagged entities, captions in the
 * same words, and footage that looks alike when the file has a sentence index.
 * Nothing is re-run on the media, so a file nobody has vision-indexed has
 * little to compare.
 */

import { Loader2, ScanSearch, X } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useState } from "react";
import type { MediaSearchOutput, MomentHit } from "@/lib/media/search/types";
import { formatMomentClock, MomentList } from "./MomentList";
import {
	canPreviewSourceFile,
	type SourcePreviewFile,
} from "./source-file-preview";

/** Most similar moments listed at once. */
const SIMILAR_ROWS = 20;

export interface FindSimilarTarget {
	provider: string;
	fileId: string;
	/** HighLevel location id, `campaign:<uuid>`, …; helps the server place the file. */
	sourceId?: string;
	/** One moment of the file, seconds on its clock; the whole file when absent. */
	tSec?: number;
	/** For the panel's heading. */
	name?: string;
}

/** The request for one target. The looks-alike comparison is always asked for: it needs no job. */
export function findSimilarUrl(target: FindSimilarTarget): string {
	const params = new URLSearchParams({
		provider: target.provider,
		fileId: target.fileId,
		visual: "1",
	});
	if (target.sourceId) params.set("sourceId", target.sourceId);
	if (
		typeof target.tSec === "number" &&
		Number.isFinite(target.tSec) &&
		target.tSec > 0
	) {
		params.set("tSec", target.tSec.toFixed(1));
	}
	return `/api/media/similar?${params.toString()}`;
}

/** A similar moment's file, as the preview box opens it. */
export function momentPreviewFile(m: MomentHit): SourcePreviewFile {
	return {
		name: m.name || m.fileId,
		url: m.url ?? undefined,
		fileId: m.fileId,
		provider: m.provider,
		sourceId: m.sourceId || undefined,
	};
}

/** True when the preview box can open a similar moment's file. */
function canOpenMoment(m: MomentHit): boolean {
	return canPreviewSourceFile(momentPreviewFile(m));
}

/** The icon button that asks for similar files. Hidden by callers for files on this computer. */
export const FindSimilarButton: React.FC<{
	onClick: () => void;
	/** The results for this file are open. */
	active?: boolean;
	className?: string;
}> = ({ onClick, active = false, className = "" }) => {
	const t = useTranslations("editorPanelsA.findSimilarPanel");
	return (
	<button
		type="button"
		onClick={(e) => {
			e.stopPropagation();
			onClick();
		}}
		title={t("button")}
		aria-label={t("button")}
		aria-pressed={active}
		className={`p-1.5 rounded transition-colors shrink-0 ${
			active
				? "text-primary bg-primary/10"
				: "text-text-muted hover:text-primary hover:bg-primary/10"
		} ${className}`}
	>
		<ScanSearch size={12} />
	</button>
	);
};

type SimilarState =
	| { status: "loading" }
	/** `message` is the server's own error text; without it, `code` picks ours. */
	| { status: "error"; message?: string; code?: "notIndexed" | "http" | "failed"; httpStatus?: number }
	| { status: "done"; moments: MomentHit[] };

/** Fetches and lists what is like `target`; each moment plays its file from there. */
export const FindSimilarPanel: React.FC<{
	target: FindSimilarTarget;
	/** Plays a moment's file from its start; `momentPreviewFile` gives the file. */
	onJump?: (moment: MomentHit) => void;
	/**
	 * False for a moment `onJump` cannot open; its row is listed as text. By
	 * default, a moment whose file the preview box cannot show.
	 */
	canJump?: (moment: MomentHit) => boolean;
	onClose: () => void;
	className?: string;
}> = ({
	target,
	onJump,
	canJump = canOpenMoment,
	onClose,
	className = "",
}) => {
	const t = useTranslations("editorPanelsA.findSimilarPanel");
	const url = findSimilarUrl(target);
	const [state, setState] = useState<SimilarState>({ status: "loading" });

	useEffect(() => {
		const controller = new AbortController();
		setState({ status: "loading" });
		fetch(url, { credentials: "same-origin", signal: controller.signal })
			.then(async (res) => {
				const body = (await res.json().catch(() => ({}))) as Partial<
					MediaSearchOutput
				> & { error?: string };
				if (res.status === 404) {
					setState({ status: "error", code: "notIndexed" });
					return;
				}
				if (!res.ok) {
					setState(
						body.error
							? { status: "error", message: body.error }
							: { status: "error", code: "http", httpStatus: res.status },
					);
					return;
				}
				setState({
					status: "done",
					moments: Array.isArray(body.moments) ? body.moments : [],
				});
			})
			.catch((err: unknown) => {
				if (controller.signal.aborted) return;
				setState(
					err instanceof Error && err.message
						? { status: "error", message: err.message }
						: { status: "error", code: "failed" },
				);
			});
		return () => controller.abort();
	}, [url]);

	const name = target.name || t("thisFile");
	const heading =
		typeof target.tSec === "number" && target.tSec > 0
			? t("headingAt", { name, time: formatMomentClock(target.tSec) })
			: t("heading", { name });

	return (
		<section
			aria-label={heading}
			className={`rounded-md border border-border bg-background-secondary p-1.5 ${className}`}
		>
			<div className="flex items-center gap-1.5">
				<ScanSearch size={11} className="text-primary shrink-0" aria-hidden />
				<p className="flex-1 min-w-0 truncate text-10px font-medium text-text-primary">
					{heading}
				</p>
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onClose();
					}}
					title={t("close")}
					aria-label={t("closeAria")}
					className="p-0.5 rounded text-text-muted hover:text-text-primary transition-colors shrink-0"
				>
					<X size={11} />
				</button>
			</div>
			{state.status === "loading" ? (
				<output className="flex items-center gap-1 px-1.5 pt-1 text-10px text-text-muted">
					<Loader2 size={10} className="animate-spin" aria-hidden />
					{t("loading")}
				</output>
			) : state.status === "error" ? (
				<p role="alert" className="px-1.5 pt-1 text-10px text-amber-11">
					{state.message ??
						(state.code === "notIndexed"
							? t("notIndexed")
							: state.code === "http"
								? t("httpError", { status: state.httpStatus ?? 0 })
								: t("failed"))}
				</p>
			) : state.moments.length === 0 ? (
				<p className="px-1.5 pt-1 text-10px text-text-muted">
					{t("empty")}
				</p>
			) : (
				<MomentList
					moments={state.moments}
					max={SIMILAR_ROWS}
					showFileName
					onJump={onJump}
					canJump={canJump}
					label={heading}
					className="mt-1"
				/>
			)}
		</section>
	);
};

export default FindSimilarPanel;
