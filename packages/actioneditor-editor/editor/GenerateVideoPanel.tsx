"use client";

/**
 * GenerateVideoPanel — the storyline/scene builder as a modal.
 *
 * Same shell as Generate Image so the two AI entry points behave alike, and the
 * same body as the pipeline drawer's AI content section rather than a second
 * copy of it: a storyline is the saved unit, and having two editors for it is
 * how the two drift apart.
 *
 * The pipeline comes from the store rather than a prop because the button that
 * opens this can sit anywhere — toolbar, inspector, pipeline drawer — and none
 * of those places should have to thread the editor's selection down to it. Its
 * checked source files ride along the same way, so a hop's start and end stills
 * — and Local's still — offer the same one-click picks they do under Sources.
 *
 * Street Interview sits between Storyline and Local. Local answers the same
 * question — make me a video — on this machine instead of the cloud worker.
 */

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { Clapperboard, Cpu, Server, Users, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { GpuMachinePitch, useMachineState, useWorkRoute, WorkRunOn } from "../components/RunOnChoice";
import { GpuMachinePanel } from "./settings/GpuMachinePanel";
import { useGenerateImageStore } from "../stores/generate-image-store";
import {
	GENERATE_VIDEO_IMAGE_HOST_ID,
	type GenerateVideoMode,
	useGenerateVideoStore,
} from "../stores/generate-video-store";
import { BrowserI2VPanel } from "./browser-i2v/BrowserI2VPanel";
import { PipelineAiContentSection } from "./PipelineAiContentSection";
import { storylinesKeptHereFor } from "../services/local-storylines";
import { StreetInterviewPanel } from "./StreetInterviewPanel";
import { VideoPromptsList } from "./VideoPromptsList";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { ARTIFACT_SITE_LINKS } from "@/lib/site/links";

// Labels come from generate.video.tabs.<id>.
const TABS: ReadonlyArray<{
	id: GenerateVideoMode;
	icon: typeof Clapperboard;
}> = [
	{ id: "storyline", icon: Clapperboard },
	{ id: "interview", icon: Users },
	{ id: "local", icon: Cpu },
	{ id: "machine", icon: Server },
];

export function GenerateVideoPanel({
	isOpen,
	onClose,
	inShell = false,
}: {
	isOpen: boolean;
	onClose: () => void;
	/** Parent dialog owns the chrome. Skip this panel's own Dialog. */
	inShell?: boolean;
}) {
	const pipelineId = useGenerateVideoStore((s) => s.pipelineId);
	const sourceFiles = useGenerateVideoStore((s) => s.sourceFiles);
	// The Claude artifact reaches no cloud worker, GPU machine or Hugging Face: only Local (drawn in this browser) can run there.
	const inArtifact = isClaudeArtifact();
	const storedMode = useGenerateVideoStore((s) => s.mode);
	const mode: GenerateVideoMode = inArtifact ? "local" : storedMode;
	const setMode = useGenerateVideoStore((s) => s.setMode);
	const localStillMediaId = useGenerateVideoStore((s) => s.localStillMediaId);
	// The person's own GPU machine (Settings → My GPU), connected for AI video in this browser.
	const hasMachine = useMachineState().connected;
	// Image-to-video's row of "Where work runs": the person's Hugging Face runs it here when it is first and up.
	const videoRoute = useWorkRoute("video", "i2v");
	const imageOpen = useGenerateImageStore((s) => s.isOpen);
	const embedWithVideo = useGenerateImageStore((s) => s.embedWithVideo);
	const closeImage = useGenerateImageStore((s) => s.close);
	const t = useTranslations("generate.video");

	if (!isOpen) return null;

	const showEmbeddedImage = imageOpen && embedWithVideo;

	const closeVideo = () => {
		if (imageOpen) closeImage();
		onClose();
	};

	const body = (
		<div data-tour="generate-video-panel" className="bg-background-secondary">
				<div className="flex items-center justify-between px-5 py-4 border-b border-border">
					<div className="flex items-center gap-2">
						<Clapperboard size={16} className="text-primary" />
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
						data-tour="generate-video-close"
						onClick={closeVideo}
						className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
						aria-label={t("close")}
					>
						<X size={14} />
					</button>
					)}
				</div>

				<div className="overflow-y-auto max-h-[72vh] px-5 py-4 space-y-3">
					<div
						id={GENERATE_VIDEO_IMAGE_HOST_ID}
						className={showEmbeddedImage ? "" : "hidden"}
					/>
					<div className={showEmbeddedImage ? "hidden" : "space-y-3"}>
						{/*
						 * Every tab is always offered. Local is a camera move drawn in this
						 * browser with no model, so it runs on any machine.
						 */}
						<div className="flex rounded-lg border border-border p-0.5">
							{TABS.filter((tab) => !inArtifact || tab.id === "local").map((tab) => {
								const Icon = tab.icon;
								return (
									<button
										key={tab.id}
										type="button"
										data-tour={`generate-video-tab-${tab.id}`}
										onClick={() => setMode(tab.id)}
										className={`flex-1 flex items-center justify-center gap-1.5 text-11px py-1.5 rounded-md ${
											mode === tab.id
												? "bg-primary/10 text-text-primary font-medium"
												: "text-text-muted"
										}`}
									>
										<Icon size={12} />
										{t(`tabs.${tab.id}`)}
									</button>
								);
							})}
						</div>

						<p className="text-11px text-text-muted">
							{mode === "machine"
								? t("hints.machine")
								: mode === "local"
								? t("hints.local")
								: mode === "interview"
									? t("hints.interview")
									: storylinesKeptHereFor(pipelineId)
										? t("hints.storylineOwn")
										: t("hints.storyline")}
						</p>

						{/* The Claude artifact reaches no GPU of ours: AI video is made in our generation Space. */}
						{inArtifact ? (
							<div className="rounded-lg border border-border bg-background-tertiary p-3 space-y-2">
								<p className="text-1 text-text-secondary">{t("artifact.note")}</p>
								<a
									href={ARTIFACT_SITE_LINKS.hfGpuSpace}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-1 font-medium bg-primary text-primary-foreground"
								>
									{t("artifact.openSpace")}
								</a>
							</div>
						) : null}

						{mode === "local" ? null : <VideoPromptsList />}

						{mode === "machine" ? (
							<>
								<div className="flex justify-end">
									<WorkRunOn kind="video" machineKind="i2v" task="image-to-video" />
								</div>
								{videoRoute.runner === "huggingface" ? (
									<GpuMachinePanel key="huggingface" compact studio initialKind="i2v" />
								) : hasMachine ? (
									<GpuMachinePanel key="machine" compact initialKind="i2v" />
								) : (
									<GpuMachinePitch task="image-to-video" />
								)}
							</>
						) : mode === "local" ? (
							<BrowserI2VPanel
								initialMediaId={localStillMediaId ?? undefined}
								sourceFiles={sourceFiles}
							/>
						) : mode === "interview" ? (
							<StreetInterviewPanel sourceFiles={sourceFiles} />
						) : (
							<PipelineAiContentSection
								pipelineId={pipelineId}
								sourceFiles={sourceFiles}
							/>
						)}
					</div>
				</div>
		</div>
	);

	if (inShell) return body;

	return (
		<Dialog open onOpenChange={(open) => !open && closeVideo()}>
			<DialogContent
				className="max-w-3xl p-0 gap-0 top-[8vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				hideCloseButton
			>
				{body}
			</DialogContent>
		</Dialog>
	);
}

export default GenerateVideoPanel;
