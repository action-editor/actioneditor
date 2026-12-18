/**
 * PresenterPanel — add a presenter to the timeline.
 *
 * The character controls and the script box are the same components the clip's
 * inspector uses, so adding a presenter and editing one ask the same questions.
 * What is left here is only what belongs to *adding*: a draft held in component
 * state until it is baked, and the bake itself. The Add button also drags onto
 * the timeline, and the presenter starts where it is dropped
 * (timeline/timeline-drops.ts); pressed, it starts at the beginning.
 */

import { Loader2, Pencil } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import {
	DEFAULT_PRESENTER_SETUP,
	isPresenterInScene,
	type PresenterSetup,
	presenterSetupToSettings,
} from "@/lib/editor/presenter-setup";
import { resolveSpoken } from "@/lib/speech/spoken-script";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { useSettingsStore } from "../../stores/settings-store";
import {
	estimateScriptSeconds,
	PresenterScriptField,
} from "./PresenterScriptField";
import { PresenterSetupFields } from "./PresenterSetupFields";
import { buildMediaEditorContextFromUrl } from "./presenter-context";
import { VoiceSettingsControls } from "./VoiceSettingsControls";
import { registerPanelDrop, startPanelDrag } from "../timeline/timeline-drops";

export const PresenterPanel: React.FC = () => {
	const t = useTranslations("inspectorSections.presenterPanel");
	const project = useProjectStore((s) => s.project);
	const [setup, setSetup] = useState<PresenterSetup>(DEFAULT_PRESENTER_SETUP);
	const [script, setScript] = useState("");
	const [translation, setTranslation] = useState("");
	const [running, setRunning] = useState(false);
	const [progressMsg, setProgressMsg] = useState("");

	/**
	 * The voice is remembered between presenters, so it is the settings store's
	 * rather than this panel's. Once the presenter is on the timeline its voice
	 * belongs to the clip, and the Inspector edits it there.
	 */
	const voiceId = useSettingsStore((s) => s.presenterVoiceId);
	const voiceExaggeration =
		useSettingsStore((s) => s.presenterVoiceExaggeration) ?? 0.5;
	const setVoiceId = useSettingsStore((s) => s.setPresenterVoiceId);
	const setVoiceExaggeration = useSettingsStore(
		(s) => s.setPresenterVoiceExaggeration,
	);

	const context = useMemo<MediaEditorContext | null>(
		() => buildMediaEditorContextFromUrl(),
		[],
	);

	const patchSetup = useCallback(
		(patch: Partial<PresenterSetup>) =>
			setSetup((prev) => ({ ...prev, ...patch })),
		[],
	);

	const inScene = isPresenterInScene(setup);

	const handleAdd = useCallback(async (startTime?: number) => {
		if (!script.trim()) {
			toast.warning(t("scriptRequiredTitle"), t("scriptRequiredBody"));
			return;
		}
		if (!context) {
			toast.error(t("contextUnavailableTitle"), t("contextUnavailableBody"));
			return;
		}

		setRunning(true);
		setProgressMsg(
			inScene ? t("synthesizing") : t("baking"),
		);
		try {
			const settings = presenterSetupToSettings(
				setup,
				{ voiceId, exaggeration: voiceExaggeration },
				{ startTime },
			);

			const { addPresenterOverlay } = await import(
				"@/lib/video-template/build-slides-into-editor"
			);
			const { DEFAULT_THEME } = await import("@/lib/video-template/themes");

			setProgressMsg(t("adding"));
			const spoken = await resolveSpoken(script.trim(), voiceId, translation);
			await addPresenterOverlay(useProjectStore, {
				slides: [
					{
						kind: "content" as const,
						heading: "",
						body: "",
						narration: script.trim(),
					},
				],
				translation: spoken === script.trim() ? undefined : spoken,
				theme: DEFAULT_THEME,
				settings,
				width: project.settings.width,
				height: project.settings.height,
				deckDuration: project.timeline.duration || 10,
				context,
			});

			toast.success(
				t("addedTitle"),
				inScene ? t("addedInScene") : t("addedOverlay"),
			);
		} catch (err) {
			console.error("[PresenterPanel] addPresenterOverlay failed:", err);
			toast.error(t("failedTitle"), t("failedBody"));
		} finally {
			setRunning(false);
			setProgressMsg("");
		}
	}, [script, translation, context, setup, voiceId, voiceExaggeration, inScene, project, t]);

	// A drop of the Add button on the timeline adds the presenter there.
	useEffect(() => registerPanelDrop("presenter", (startTime) => void handleAdd(startTime)), [handleAdd]);

	const timelineDuration = project.timeline.duration || 10;
	const estDuration = estimateScriptSeconds(script);

	return (
		<div className="space-y-4">
			<div>
				<h3 className="text-1 font-semibold text-text-primary mb-1">
					{t("title")}
				</h3>
				<p className="text-10px text-text-muted">{t("intro")}</p>
			</div>

			<PresenterScriptField
				script={script}
				onScriptChange={(next) => {
					setScript(next);
					setTranslation("");
				}}
				voiceId={voiceId}
				translation={translation}
				onTranslationChange={setTranslation}
				footer={
					script.trim() && estDuration > timelineDuration ? (
						<div className="flex items-start gap-1.5 px-2 py-1.5 rounded-lg bg-amber-9/15 border border-amber-8/40 text-11px leading-relaxed text-amber-12">
							{t("truncated", {
								script: estDuration,
								timeline: Math.round(timelineDuration),
							})}
						</div>
					) : null
				}
			/>

			<PresenterSetupFields
				setup={setup}
				onChange={patchSetup}
				autoSelectFirstPreset
			/>

			<div className="pt-3 border-t border-border">
				<VoiceSettingsControls
					voiceId={voiceId}
					exaggeration={voiceExaggeration}
					onVoiceIdChange={(next) => {
						setVoiceId(next);
						setTranslation("");
					}}
					onExaggerationChange={setVoiceExaggeration}
					hint={t("voiceHint")}
				/>
			</div>

			<button
				type="button"
				onClick={() => void handleAdd()}
				disabled={running || !script.trim()}
				draggable={!running && Boolean(script.trim())}
				onDragStart={(e) => startPanelDrag(e, "presenter")}
				title={t("dragHint")}
				className="w-full py-2.5 rounded-lg text-1 font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed bg-primary text-primary-foreground hover:bg-primary/90 flex items-center justify-center gap-2"
			>
				{running ? (
					<>
						<Loader2 className="w-3.5 h-3.5 animate-spin" />
						{progressMsg || t("generating")}
					</>
				) : (
					<>
						<Pencil className="w-3.5 h-3.5" />
						{t("add")}
					</>
				)}
			</button>
		</div>
	);
};

export default PresenterPanel;
