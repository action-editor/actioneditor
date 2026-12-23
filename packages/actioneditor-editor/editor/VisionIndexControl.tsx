"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useState } from "react";
import { downloadConsentDeclined } from "@/lib/browser-ai/download-consent";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";
import { BUNDLE_STOPPED_ERROR } from "@/lib/source/bundle/format";
import { visionPasses, visionProgress } from "@/lib/source/vision/passes";
import type { VisionFileStatus } from "@/lib/source/vision/types";
import { LOCAL_PROVIDER, LOCAL_STOPPED_ERROR } from "../services/local-vision";
import { useLocalVisionJob } from "../services/local-vision-jobs";
import { FeatureLockBadge, useFeatureLock } from "./feature-lock";
import { enqueueSourceVision, type VisionAsked, type VisionEnqueueFile } from "./use-source-vision";

/**
 * The index press for one file: the control below calls it, and so does the
 * previewer's "Make this file fully searchable". `refuse()` is the guest's
 * sign-up prompt for a file that is not on this computer (true when it opened);
 * `ask()` runs the passes that are missing, or all of them again for a reindex.
 */
export function useVisionIndexAsk(file: VisionEnqueueFile, status: VisionFileStatus | null | undefined) {
	const isLocal = file.provider === LOCAL_PROVIDER;
	const lock = useFeatureLock("cloud_compute", "vision_index");
	const progress = visionProgress(visionPasses(status));
	// A plan without credits may still index in its own tab, which only the
	// server can tell, so only a guest stops here.
	const refuse = (): boolean => {
		if (isLocal || !lock.guest) return false;
		lock.guard();
		return true;
	};
	const ask = async (reindex = false): Promise<VisionAsked & { refused?: "signup" }> => {
		if (refuse()) return { refused: "signup" };
		return enqueueSourceVision({
			files: [file],
			...(reindex ? { reindex: true } : progress.forceCaptions ? { captions: "force" as const } : {}),
		});
	};
	return { isLocal, lock, progress, refuse, ask };
}

/**
 * The one way to index a file: nothing else starts it for a selection, an
 * upload or a preview. It says which passes are done, and a press runs only the
 * ones that are missing (the enqueue leaves finished passes alone). A finished
 * or partly finished file offers Reindex, which runs them all again after a second
 * press and adds to what is saved.
 */
export const VisionIndexControl: React.FC<{
	file: VisionEnqueueFile;
	status: VisionFileStatus | null | undefined;
	/** Called once the request is in, so the caller reads the new status. */
	onAsked?: () => void;
	noneLabel?: string;
	/** Says what a press costs and where it runs, for the roomier places. */
	detailed?: boolean;
	/** Another control for the same file, kept in this row (the preview's Transcribe). */
	extra?: React.ReactNode;
}> = ({ file, status, onAsked, noneLabel, detailed = false, extra = null }) => {
	const t = useTranslations("workProgress.vision");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [confirming, setConfirming] = useState(false);
	const { isLocal, lock, progress, refuse, ask: askIndex } = useVisionIndexAsk(file, status);
	const passLabel = (key: string) => t(`passes.${key}` as never);
	const stateLabel = (state: string) => t(`states.${state}` as never);
	const summary = progress.rows
		.map((row) => t("summaryItem", { pass: passLabel(row.key), state: stateLabel(row.state) }))
		.join(t("summarySeparator"));
	const labels = useWorkLabels();
	const progressText = labels.message;

	const running = progress.phase === "running";
	// A file on this computer is indexed in this tab, which knows the still or
	// caption it is on; a cloud file has the passes only.
	const localJob = useLocalVisionJob(isLocal ? file.fileId : null);
	const localNote = isLocal && !running && !busy && progress.phase === "partial" ? (status?.error ?? null) : null;
	// A pass the user stopped, or a reload cut short, did not fail.
	const stoppedLocal = localNote?.startsWith("Stopped") === true;
	// A download answered "Not now" did not fail either: its pass was not run.
	const declinedLocal = localNote !== null && downloadConsentDeclined(new Error(localNote)) === true;
	const localNoteText =
		localNote === LOCAL_STOPPED_ERROR || localNote === BUNDLE_STOPPED_ERROR
			? t("stoppedNote")
			: localNote && labels.message(localNote);
	const ask = async (reindex = false) => {
		if (refuse()) return;
		setBusy(true);
		setMessage(null);
		const out = await askIndex(reindex);
		setBusy(false);
		if (out.message) setMessage(out.message);
		onAsked?.();
	};

	const small =
		"rounded-md border border-border bg-background-tertiary px-2 py-0.5 text-10px text-text-secondary transition-colors hover:bg-background-elevated hover:text-text-primary";
	const reindexControl =
		isLocal || lock.guest || busy || running || progress.phase === "none" ? null : confirming ? (
			<>
				<span className="text-10px text-text-secondary">{t("reindexConfirm")}</span>
				<button
					type="button"
					className={small}
					onClick={(e) => {
						e.stopPropagation();
						setConfirming(false);
						void ask(true);
					}}
				>
					{t("reindex")}
				</button>
				<button
					type="button"
					className={small}
					onClick={(e) => {
						e.stopPropagation();
						setConfirming(false);
					}}
				>
					{t("cancel")}
				</button>
			</>
		) : (
			<button
				type="button"
				title={t("reindexTitle")}
				className={small}
				onClick={(e) => {
					e.stopPropagation();
					setMessage(null);
					setConfirming(true);
				}}
			>
				{t("reindex")}
				<FeatureLockBadge feature="cloud_compute" bucket="vision_index" />
			</button>
		);

	if (progress.phase === "done" && !busy) {
		return (
			<span className="inline-flex min-w-0 flex-col items-start gap-1">
				<span className="flex flex-wrap items-center gap-1.5">
					<span
						data-tour="vision-index"
						title={summary}
						className="inline-flex items-center gap-1 rounded-md border bg-primary/20 px-2 py-0.5 text-10px text-primary border-primary/40"
					>
						{t("indexed")}
					</span>
					{reindexControl}
					{extra}
				</span>
				{message ? <span className="text-10px text-amber-11">{labels.message(message)}</span> : null}
			</span>
		);
	}

	return (
		<span className="inline-flex min-w-0 flex-col items-start gap-1">
			<span className="flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					data-tour="vision-index"
					disabled={running || busy}
					title={progress.phase === "none" ? undefined : summary}
					onClick={(e) => {
						e.stopPropagation();
						void ask();
					}}
					className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-10px transition-colors disabled:opacity-70 ${
						progress.phase === "partial"
							? "border-primary/40 bg-primary/15 text-text-primary hover:bg-primary/25"
							: "border-border bg-background-tertiary text-text-secondary hover:bg-background-elevated hover:text-text-primary"
					}`}
				>
					{running || busy ? <Loader2 size={10} className="animate-spin" /> : null}
					{running && localJob
						? `${progressText(localJob.message)}${localJob.pct !== null ? ` · ${localJob.pct}%` : ""}`
						: running
						? t("indexing", { done: progress.doneCount, total: progress.rows.length })
						: busy
							? t("starting")
							: progress.phase === "partial"
								? t("finish")
								: (noneLabel ?? t("noneLabel"))}
					{!running && !busy && !isLocal ? <FeatureLockBadge feature="cloud_compute" bucket="vision_index" /> : null}
					{!running && !busy && isLocal ? <span className="text-9px text-text-muted">{t("onThisDevice")}</span> : null}
				</button>
				{progress.phase === "none"
					? null
					: progress.rows.map((row) => (
							<span
								key={row.key}
								className={`text-10px ${
									row.state === "done"
										? "text-text-muted"
										: row.state === "running"
											? "text-text-secondary"
											: "text-amber-11"
								}`}
							>
								{t("rowItem", {
									pass: passLabel(row.key),
									state: stateLabel(row.state !== "failed" ? row.state : stoppedLocal ? "stopped" : declinedLocal ? "none" : row.state),
								})}
							</span>
						))}
				{reindexControl}
				{extra}
			</span>
			{message ? <span className="text-10px text-amber-11">{labels.message(message)}</span> : null}
			{localNoteText && !message ? <span className="text-10px text-amber-11">{localNoteText}</span> : null}
			{detailed && !running ? (
				<span className="text-10px text-text-muted">
					{isLocal ? t("runsInTab") : lock.trialLeft !== null ? t(lock.trialFree ? "runsTrial" : "runsCredit") : t("runsCloud")}
				</span>
			) : null}
		</span>
	);
};
