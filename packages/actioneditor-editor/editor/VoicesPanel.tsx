"use client";

/**
 * VoicesPanel — the pipeline voice picker as a modal.
 *
 * Same shell as Generate Image / Generate Video, and the same body as the
 * Sources Voices section rather than a second copy of it: Kokoro, clones, and
 * the project-vs-pipeline ticks are one set of settings, and two editors for
 * them is how the two drift apart.
 *
 * The pipeline comes from the store rather than a prop because the button that
 * opens this can sit anywhere — toolbar or Sources — and neither of those
 * places should have to thread the editor's selection down to it. Its checked
 * source files ride along the same way, so cloning from a source still offers
 * the same one-click picks it did under Sources.
 */

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { Mic, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useEffect, useRef } from "react";
import { isLocalPipelineId } from "@/lib/editor/session";
import { useVoicesStore } from "../stores/voices-store";
import { PipelineVoicesSection } from "./PipelineVoicesSection";

export function VoicesPanel({
	isOpen,
	onClose,
	inShell = false,
}: {
	isOpen: boolean;
	onClose: () => void;
	/** Parent dialog owns the chrome. Skip this panel's own Dialog. */
	inShell?: boolean;
}) {
	const t = useTranslations("generate.voices.panel");
	const pipelineId = useVoicesStore((s) => s.pipelineId);
	const sourceFiles = useVoicesStore((s) => s.sourceFiles);
	const voiceIds = useVoicesStore((s) => s.voiceIds);
	const setVoiceIds = useVoicesStore((s) => s.setVoiceIds);
	const restrictToSelection = useVoicesStore((s) => s.restrictToSelection);

	const skipSaveRef = useRef(true);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/**
	 * The debounced save that has not run yet, so closing can still send it.
	 *
	 * The drawer also writes `voiceIds` on its own autosave when it is mounted;
	 * this is the path that keeps a tick when the drawer is collapsed.
	 */
	const pendingSaveRef = useRef<(() => Promise<void>) | null>(null);

	useEffect(() => {
		skipSaveRef.current = true;
	}, [isOpen, pipelineId]);

	useEffect(() => {
		if (!isOpen || !pipelineId) return;
		if (skipSaveRef.current) {
			skipSaveRef.current = false;
			return;
		}
		const save = async () => {
			try {
				if (isLocalPipelineId(pipelineId)) {
					const { patchLocalPipeline } = await import("../services/local-pipelines");
					await patchLocalPipeline(pipelineId, { generationSettings: { voiceIds } });
					return;
				}
				await fetch("/api/pipeline-configs", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({
						id: pipelineId,
						generationSettings: { voiceIds },
					}),
				});
			} catch {
				/* the next tick or the drawer's autosave retries */
			}
		};
		pendingSaveRef.current = save;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		saveTimerRef.current = setTimeout(() => {
			void save();
			pendingSaveRef.current = null;
		}, 800);
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		};
	}, [voiceIds, isOpen, pipelineId]);

	useEffect(() => {
		if (!isOpen) return;
		return () => {
			const pending = pendingSaveRef.current;
			pendingSaveRef.current = null;
			if (pending) void pending();
		};
	}, [isOpen]);

	if (!isOpen) return null;

	const body = (
		<div data-tour="voices-panel" className="bg-background-secondary">
				<div className="flex items-center justify-between px-5 py-4 border-b border-border">
					<div className="flex items-center gap-2">
						<Mic size={16} className="text-primary" />
						{inShell ? (
							<p className="text-2 font-bold text-text-primary tracking-tight">
								{t("title")}
							</p>
						) : (
							<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
								{t("title")}
							</DialogTitle>
						)}
					</div>
					{inShell ? null : (
					<button
						type="button"
						data-tour="voices-close"
						onClick={onClose}
						className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
						aria-label={t("close")}
					>
						<X size={14} />
					</button>
					)}
				</div>

				<div className="overflow-y-auto max-h-[72vh] px-5 py-4 space-y-3">
					{!pipelineId ? (
						<p className="text-11px text-text-muted">
							{t(isClaudeArtifact() ? "selectPipelineArtifact" : "selectPipeline")}
						</p>
					) : null}
					<PipelineVoicesSection
						hideHeading
						sourceFiles={sourceFiles}
						voiceIds={voiceIds}
						onVoiceIdsChange={setVoiceIds}
						restrictToSelection={restrictToSelection}
					/>
				</div>
		</div>
	);

	if (inShell) return body;

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				className="max-w-3xl p-0 gap-0 top-[8vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				hideCloseButton
			>
				{body}
			</DialogContent>
		</Dialog>
	);
}

export default VoicesPanel;
