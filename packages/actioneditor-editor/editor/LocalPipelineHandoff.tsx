"use client";

import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { guestSignInHref, LOCAL_PIPELINES_CHANGED_EVENT } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { type LocalPipelineRow, patchLocalPipeline, readLocalPipeline } from "../services/local-pipelines";
import { useUIStore } from "../stores/ui-store";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

/**
 * At the top of a pipeline saved in this browser. A guest is told it stays
 * here (the header's download button keeps a copy). An account can move it
 * in: its videos go to My Files with their transcripts and vision data, its
 * templates are saved to the account, and the new pipeline opens
 * (services/pipeline-transfer.ts). When everything came across the copy here
 * is removed; otherwise it stays, with what was left out.
 */
export function LocalPipelineHandoff({
	pipelineId,
	onMoved,
}: {
	pipelineId: string;
	/** The account pipeline it became: reload the list and open it. */
	onMoved?: (accountPipelineId: string) => void;
}) {
	const t = useTranslations("guest.pipelineHandoff");
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const [row, setRow] = useState<LocalPipelineRow | null>(null);
	const [step, setStep] = useState<string | null>(null);
	const [notes, setNotes] = useState<string[]>([]);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let live = true;
		const load = () => {
			void readLocalPipeline(pipelineId).then((r) => {
				if (live) setRow(r);
			});
		};
		load();
		window.addEventListener(LOCAL_PIPELINES_CHANGED_EVENT, load);
		return () => {
			live = false;
			window.removeEventListener(LOCAL_PIPELINES_CHANGED_EVENT, load);
		};
	}, [pipelineId]);

	if (!row) return null;

	// The Claude artifact has no account to move it into: Download a copy is the way out.
	if (guest && isClaudeArtifact()) return null;
	if (guest) {
		return (
			<p data-local-pipeline-note className="px-3 py-1.5 text-10px text-text-muted border-b border-border bg-background-tertiary/50">
				{t.rich("guestNote", {
					link: (chunks) => (
						<a href={guestSignInHref()} className="text-primary hover:underline">
							{chunks}
						</a>
					),
				})}
			</p>
		);
	}

	const move = async () => {
		if (!getEditorHost().storage.account) {
			setError(t("openFromAccount"));
			return;
		}
		setError(null);
		setNotes([]);
		setStep(t("starting"));
		try {
			const { importSnapshotToAccount, readDevicePipeline } = await import("../services/pipeline-transfer");
			const snapshot = await readDevicePipeline(pipelineId, setStep);
			const out = await importSnapshotToAccount(snapshot, setStep);
			if (out.notes.length) {
				// Something stayed behind: keep this copy, say what.
				await patchLocalPipeline(pipelineId, { savedToAccountId: out.pipelineId });
				setNotes(out.notes);
			} else {
				const { deleteLocalPipeline } = await import("../services/local-pipelines");
				await deleteLocalPipeline(pipelineId);
			}
			onMoved?.(out.pipelineId);
		} catch (err) {
			setError(err instanceof Error ? err.message : t("couldNotMove"));
		} finally {
			setStep(null);
		}
	};

	if (row.savedToAccountId && !step) {
		return (
			<div data-local-pipeline-note className="px-3 py-1.5 text-10px text-text-muted border-b border-border bg-background-tertiary/50 space-y-1">
				<p>{t("movedPartly")}</p>
				{notes.length ? (
					<ul className="list-disc pl-4 space-y-0.5">
						{notes.map((n) => (
							<li key={n}>{n}</li>
						))}
					</ul>
				) : null}
			</div>
		);
	}

	return (
		<div data-local-pipeline-handoff className="px-3 py-2 border-b border-amber-8/40 bg-amber-9/10 space-y-1">
			<p className="text-11px text-text-primary">{t("deviceOnly")}</p>
			<p className="text-10px text-text-muted">{t("moveExplain")}</p>
			<div className="flex items-center gap-2">
				<button
					type="button"
					data-tour="pipeline-move-to-account"
					disabled={!!step}
					onClick={() => void move()}
					className="rounded-md bg-primary px-2 py-1 text-11px font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-50"
				>
					{step ? t("moving") : t("move")}
				</button>
				{step ? <span className="truncate text-10px text-text-muted">{step}</span> : null}
			</div>
			{error ? <p className="text-10px text-red-11">{error}</p> : null}
		</div>
	);
}
