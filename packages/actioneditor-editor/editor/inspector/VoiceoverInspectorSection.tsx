"use client";

/**
 * VoiceoverInspectorSection — the script an audio clip speaks, and the voice
 * that reads it, on the clip itself.
 *
 * Text to speech used to live under Assets, which made it a one-way door: it
 * produced a WAV, dropped it on a new track and forgot everything about it. A
 * typo then meant generating again from scratch and re-fitting whatever had been
 * cut to the old timing. Here the script and the voice belong to the clip, so
 * fixing that typo is a re-press of Generate — the clip keeps its place and
 * re-snaps to however long the new take runs.
 */

import { Switch } from "@actioneditor/ui";
import {
	AlertTriangle,
	Loader2,
	Mic,
	RotateCcw,
	StopCircle,
	Trash2,
} from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback } from "react";
import {
	deleteVoiceover,
	patchVoiceover,
} from "../../services/ai-scene-actions";
import {
	abortVoiceoverJob,
	startVoiceoverJob,
	useVoiceoverJob,
} from "../../services/voiceover-jobs";
import { toast } from "../../stores/notification-store";
import { ScriptTranslationBox } from "./ScriptTranslationBox";
import { useVoiceoverForClip } from "../ai-scene-ext";
import { VoiceSettingsControls } from "./VoiceSettingsControls";

const labelCls =
	"text-9px font-medium uppercase tracking-wider text-text-muted block";
const inputCls =
	"w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary transition-colors";

/** Words a Kokoro voice gets through in a second, near enough for an estimate. */
const WORDS_PER_SECOND = 2.5;

export interface VoiceoverInspectorSectionProps {
	clipId: string;
}

export const VoiceoverInspectorSection: React.FC<
	VoiceoverInspectorSectionProps
> = ({ clipId }) => {
	const t = useTranslations("inspector.voiceoverInspectorSection");
	const recipe = useVoiceoverForClip(clipId);
	const job = useVoiceoverJob(clipId);

	const setVoiceId = useCallback(
		(value: string) => patchVoiceover(clipId, { voiceId: value, translation: "" }),
		[clipId],
	);
	const setExaggeration = useCallback(
		(value: number) => patchVoiceover(clipId, { exaggeration: value }),
		[clipId],
	);

	if (!recipe) return null;

	const script = recipe.script.trim();
	const words = script ? script.split(/\s+/).length : 0;
	const blocker = !script ? t("blockerNoScript") : null;

	return (
		<div className="space-y-3">
			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("script")}</span>
					{words > 0 && (
						<button
							type="button"
							onClick={() => patchVoiceover(clipId, { script: "", translation: "" })}
							className="text-9px text-text-muted hover:text-text-secondary flex items-center gap-0.5"
						>
							<RotateCcw size={9} /> {t("clear")}
						</button>
					)}
				</div>
				<textarea
					className={`${inputCls} min-h-ui-80 resize-y`}
					placeholder={t("scriptPlaceholder")}
					value={recipe.script}
					onChange={(e) =>
						patchVoiceover(clipId, { script: e.target.value, translation: "" })
					}
				/>
				<ScriptTranslationBox
					script={recipe.script}
					voiceId={recipe.voiceId ?? "af_heart"}
					translation={recipe.translation ?? ""}
					onTranslationChange={(next) =>
						patchVoiceover(clipId, { translation: next })
					}
				/>
				{words > 0 && (
					<p className="text-9px text-text-muted">
						{t("wordsEstimate", {
							words,
							seconds: Math.max(
								1,
								Math.round(words / WORDS_PER_SECOND / (recipe.speed ?? 1)),
							),
						})}
					</p>
				)}
			</div>

			<VoiceSettingsControls
				voiceId={recipe.voiceId ?? "af_heart"}
				exaggeration={recipe.exaggeration ?? 0.5}
				onVoiceIdChange={setVoiceId}
				onExaggerationChange={setExaggeration}
				hint={t("voiceHint")}
			/>

			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("speakingRate")}</span>
					<span className="text-10px text-text-muted">
						{(recipe.speed ?? 1).toFixed(2)}×
					</span>
				</div>
				<input
					type="range"
					min={0.5}
					max={2}
					step={0.05}
					value={recipe.speed ?? 1}
					onChange={(e) =>
						patchVoiceover(clipId, { speed: Number(e.target.value) })
					}
					className="w-full h-1.5 accent-primary"
				/>
			</div>

			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<span className={labelCls}>{t("karaokeCaptions")}</span>
					<p className="text-9px text-text-muted mt-0.5">
						{t("karaokeCaptionsHint")}
					</p>
				</div>
				<Switch
					checked={recipe.captions ?? false}
					onCheckedChange={(next) => patchVoiceover(clipId, { captions: next })}
					className="shrink-0 scale-90"
				/>
			</div>

			{blocker && (
				<p className="text-10px text-amber-11 flex items-start gap-1">
					<AlertTriangle size={10} className="mt-px shrink-0" />
					{blocker}
				</p>
			)}

			{job ? (
				<div className="space-y-1.5">
					<div className="h-1 rounded bg-background-tertiary overflow-hidden">
						<div
							className={`h-full bg-primary ${job.pct == null ? "animate-pulse w-1/3" : "transition-all"}`}
							style={
								job.pct == null
									? undefined
									: { width: `${Math.min(100, Math.max(0, job.pct))}%` }
							}
						/>
					</div>
					<p className="text-9px text-text-muted flex items-center gap-1 truncate">
						<Loader2 size={9} className="animate-spin shrink-0" />
						{job.message}
					</p>
					<button
						type="button"
						onClick={() => abortVoiceoverJob(clipId)}
						className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary"
					>
						<StopCircle size={11} /> {t("abort")}
					</button>
				</div>
			) : (
				<button
					type="button"
					disabled={Boolean(blocker)}
					onClick={() => void startVoiceoverJob(clipId, recipe)}
					className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg bg-primary text-primary-foreground text-11px font-medium disabled:opacity-40"
				>
					<Mic size={11} />
					{recipe.status === "done" ? t("regenerateSpeech") : t("generateSpeech")}
				</button>
			)}

			<p className="text-9px text-text-muted text-center">
				{t("runsInTab")}
			</p>

			<button
				type="button"
				onClick={() => {
					void deleteVoiceover(clipId).catch((e: unknown) =>
						toast.error(
							t("couldNotDelete"),
							e instanceof Error ? e.message : String(e),
						),
					);
				}}
				className="w-full flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border border-border text-10px text-text-muted hover:text-red-11 hover:border-red-8/40"
			>
				<Trash2 size={10} /> {t("deleteVoiceover")}
			</button>
		</div>
	);
};

/**
 * Adopt a plain audio clip as a voiceover.
 *
 * Speech generated before the recipe existed is just a WAV on a lane, and so is
 * a clip someone wants to replace with narration. Either way this is the way in:
 * the audio is left alone until a Generate is pressed.
 */
export const TurnIntoVoiceoverButton: React.FC<{ clipId: string }> = ({
	clipId,
}) => {
	const t = useTranslations("inspector.voiceoverInspectorSection");
	return (
	<button
		type="button"
		onClick={() => {
			void import("../../services/ai-scene-actions").then((m) => {
				if (!m.convertClipToVoiceover(clipId)) return;
				toast.success(
					t("nowVoiceoverTitle"),
					t("nowVoiceoverBody"),
				);
			});
		}}
		className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-fuchsia-8/40 text-fuchsia-11 text-11px font-medium hover:bg-fuchsia-10/10"
	>
		<Mic size={11} /> {t("turnIntoVoiceover")}
	</button>
	);
};

export default VoiceoverInspectorSection;
