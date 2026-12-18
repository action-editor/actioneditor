/**
 * PresenterInspectorSection — the whole presenter, on the clip it speaks on.
 *
 * Everything the add panel asks is editable here, because a presenter is not
 * finished when it is baked: the character is the thing most likely to be
 * wrong, and when this section could only retype the script the fix was to
 * delete the clip and build it again from Add AI Presenter.
 *
 * The character and placement write straight to the clip's ext block as they
 * change, so they survive a reload and are what the next re-generate reads. The
 * script is held locally until a re-generate, since a half-typed line is not
 * something the clip should remember — the bake is what makes it true.
 */

import { Loader2, RotateCcw, Sparkles, User } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useMemo, useState } from "react";
import {
	avatarPatchFromSetup,
	isPresenterInScene,
	type PresenterSetup,
	presenterSetupFromRecipe,
	presenterSetupToSettings,
	talkingObjectPatchFromSetup,
} from "@/lib/editor/presenter-setup";
import { resolveSpoken } from "@/lib/speech/spoken-script";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import {
	patchAvatar,
	patchPresenter,
	patchTalkingObject,
	removePresenter,
	setPresenterKind,
	usePresenterForClip,
} from "../ai-scene-ext";
import { PresenterScriptField } from "./PresenterScriptField";
import { PresenterSetupFields } from "./PresenterSetupFields";
import { buildMediaEditorContextFromUrl } from "./presenter-context";
import { VoiceSettingsControls } from "./VoiceSettingsControls";

interface Props {
	clipId: string;
}

export const PresenterInspectorSection: React.FC<Props> = ({ clipId }) => {
	const t = useTranslations("inspector.presenterSection");
	const project = useProjectStore((s) => s.project);
	const presenterData = usePresenterForClip(clipId);

	const [script, setScript] = useState(presenterData?.ext.script ?? "");
	const [translation, setTranslation] = useState(presenterData?.ext.translation ?? "");
	const [regenerating, setRegenerating] = useState(false);
	const [progressMsg, setProgressMsg] = useState("");

	/**
	 * The section is reused when the selection moves to another presenter, so an
	 * unsaved script must not follow it onto that clip.
	 */
	const [scriptClipId, setScriptClipId] = useState(clipId);
	if (scriptClipId !== clipId) {
		setScriptClipId(clipId);
		setScript(presenterData?.ext.script ?? "");
		setTranslation(presenterData?.ext.translation ?? "");
	}

	const voiceId = presenterData?.ext.voiceId ?? "af_heart";
	const voiceExaggeration = presenterData?.ext.exaggeration ?? 0.5;

	const setVoiceId = useCallback(
		(next: string) => {
			setTranslation("");
			patchPresenter(clipId, { voiceId: next, translation: "" });
		},
		[clipId],
	);
	const setVoiceExaggeration = useCallback(
		(next: number) => patchPresenter(clipId, { exaggeration: next }),
		[clipId],
	);

	const setup = useMemo<PresenterSetup | null>(
		() => (presenterData ? presenterSetupFromRecipe(presenterData) : null),
		[presenterData],
	);

	/**
	 * Persist a setup change onto the clip.
	 *
	 * Changing the mode is a move between two ext buckets rather than a field
	 * edit, so it is done first and the rest of the patch is applied to whatever
	 * bucket the clip now lives in.
	 */
	const patchSetup = useCallback(
		(patch: Partial<PresenterSetup>) => {
			if (!setup) return;
			const next: PresenterSetup = { ...setup, ...patch };
			if (patch.mode && patch.mode !== setup.mode) {
				setPresenterKind(clipId, patch.mode);
			}
			if (next.mode === "avatar") {
				patchAvatar(clipId, avatarPatchFromSetup(next));
			} else {
				patchTalkingObject(clipId, talkingObjectPatchFromSetup(next));
			}
		},
		[clipId, setup],
	);

	const context = useMemo(() => buildMediaEditorContextFromUrl(), []);

	const handleRegenerate = useCallback(async () => {
		if (!script.trim()) {
			toast.warning(t("scriptRequiredTitle"), t("scriptRequiredBody"));
			return;
		}
		if (!context) {
			toast.error(t("contextUnavailableTitle"), t("contextUnavailableBody"));
			return;
		}
		if (!setup) return;

		setRegenerating(true);
		setProgressMsg(t("generatingSpeech"));
		try {
			const clip = project.timeline.tracks
				.flatMap((track) => track.clips)
				.find((c) => c.id === clipId);
			const startTime = clip?.startTime ?? 0;

			// Remove the captions this presenter owns before the bake writes its
			// replacements, or the old cues stay on the track underneath the new.
			const presenterSubs = (project.timeline.subtitles ?? []).filter((s) =>
				s.captionGroupId?.startsWith("presenter-captions-"),
			);
			for (const sub of presenterSubs) {
				useProjectStore.getState().removeSubtitle(sub.id);
			}

			// The bake adds its own clips, so the one being replaced goes first,
			// along with the recipe that would otherwise outlive it in the blob.
			useProjectStore.getState().removeClip(clipId);
			removePresenter(clipId);

			const settings = presenterSetupToSettings(
				setup,
				{ voiceId, exaggeration: voiceExaggeration },
				{ startTime },
			);

			const { addPresenterOverlay } = await import(
				"@/lib/video-template/build-slides-into-editor"
			);
			const { DEFAULT_THEME } = await import("@/lib/video-template/themes");

			setProgressMsg(t("baking"));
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

			// The selection still points at the clip that was replaced, and an
			// inspector bound to a clip that no longer exists renders nothing.
			useUIStore.getState().clearSelection();

			toast.success(t("regeneratedTitle"), t("regeneratedBody"));
		} catch (err) {
			console.error("[PresenterInspector] regenerate failed:", err);
			toast.error(t("failedTitle"), t("failedBody"));
		} finally {
			setRegenerating(false);
			setProgressMsg("");
		}
	}, [script, translation, context, setup, voiceId, voiceExaggeration, clipId, project, t]);

	if (!presenterData || !setup) return null;

	const isAvatar = presenterData.kind === "avatar";
	const inScene = isPresenterInScene(setup);

	return (
		<div className="space-y-4">
			<div className="flex items-center gap-2">
				<div className="flex items-center gap-1.5 px-2 py-1 rounded-full bg-fuchsia-9/10 border border-fuchsia-8/30">
					<User size={12} className="text-fuchsia-11" />
					<span className="text-10px font-semibold text-fuchsia-11">
						{isAvatar ? t("avatar3d") : t("talkingObject")}
					</span>
				</div>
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
			/>

			<PresenterSetupFields setup={setup} onChange={patchSetup} />

			{/* Voice — stored on this presenter, spoken on the next re-generate */}
			<div className="pt-1 border-t border-border">
				<VoiceSettingsControls
					voiceId={voiceId}
					exaggeration={voiceExaggeration}
					onVoiceIdChange={setVoiceId}
					onExaggerationChange={setVoiceExaggeration}
					hint={t("voiceHint")}
				/>
			</div>

			<p className="text-10px text-text-muted leading-relaxed">
				{inScene
					? t("inSceneHint")
					: t("savedHint")}
			</p>

			<button
				type="button"
				onClick={() => void handleRegenerate()}
				disabled={regenerating || !script.trim()}
				className="w-full py-2 rounded-lg text-1 font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed bg-fuchsia-9/15 text-fuchsia-11 hover:bg-fuchsia-10/25 border border-fuchsia-8/30 flex items-center justify-center gap-2"
			>
				{regenerating ? (
					<>
						<Loader2 className="w-3.5 h-3.5 animate-spin" />
						{progressMsg || t("regenerating")}
					</>
				) : (
					<>
						<Sparkles className="w-3.5 h-3.5" />
						{t("regenerate")}
					</>
				)}
			</button>

			<button
				type="button"
				onClick={() => setScript(presenterData.ext.script ?? "")}
				disabled={regenerating || script === (presenterData.ext.script ?? "")}
				className="w-full py-1.5 rounded-lg text-10px text-text-muted hover:text-text-primary disabled:opacity-30 disabled:cursor-not-allowed flex items-center justify-center gap-1"
			>
				<RotateCcw className="w-2.5 h-2.5" /> {t("revert")}
			</button>
		</div>
	);
};

export default PresenterInspectorSection;
