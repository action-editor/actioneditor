"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Download, Library, Loader2, Pause, Play } from "lucide-react";
import { useTranslations } from "use-intl";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { generateTTS } from "@/lib/editor/service-bridge";
import { useProjectStore } from "../stores/project-store";
import { toast } from "../stores/notification-store";
import { persistImportedMedia } from "../services/local-media-persist";
import { KOKORO_LANGUAGES, KOKORO_VOICES } from "./inspector/tts-constants";
import { useVoicePreview, VoicePreviewButton } from "./inspector/voice-preview-ui";
import { ClonedVoicesSection } from "./inspector/ClonedVoicesSection";
import { VoiceSelect } from "./VoiceSelect";
import { useKitMembership } from "./kit-membership";
import type { LibrarySourceHint } from "./LibraryFilePicker";

/** A line spoken under "Say something": kept so it can be saved without speaking it again. */
interface SpokenTake {
	blob: Blob;
	url: string;
	voiceId: string;
	text: string;
	duration: number;
	/** The Media Library item it was saved as, once saved. */
	mediaId: string | null;
}

/** Control characters (below U+0020) become "/" so the one regex below folds them in with the other unsafe characters. */
function controlsToSlash(s: string): string {
	let out = "";
	for (const ch of s) out += ch.charCodeAt(0) < 0x20 ? "/" : ch;
	return out;
}

/** "Heart - Test this.wav": the voice, then the start of the line. */
export function spokenTakeFileName(voiceName: string, text: string): string {
	const words = controlsToSlash(text)
		.replace(/[\\/:*?"<>|]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 40)
		.trim();
	const voice = controlsToSlash(voiceName).replace(/[\\/:*?"<>|]+/g, " ").trim() || "Voice";
	return `${voice} - ${words || "line"}.wav`;
}

export function PipelineVoicesSection({
	sourceFiles,
	voiceIds = [],
	onVoiceIdsChange,
	hideHeading = false,
	restrictToSelection = false,
}: {
	sourceFiles?: LibrarySourceHint[];
	/** The voice ids this pipeline uses. */
	voiceIds?: string[];
	onVoiceIdsChange?: (next: string[]) => void;
	/** The Voices modal already titles the dialog. */
	hideHeading?: boolean;
	/** Shared-pipeline viewers only see voices selected on this pipeline. */
	restrictToSelection?: boolean;
}) {
	const t = useTranslations("generate.voices.pipeline");
	const [lang, setLang] = useState("en-US");
	const [speakVoice, setSpeakVoice] = useState("af_heart");
	const [speakText, setSpeakText] = useState("");
	const [speakBusy, setSpeakBusy] = useState(false);
	const [speakError, setSpeakError] = useState<string | null>(null);
	const { previewingVoice, previewVoice } = useVoicePreview();
	const [take, setTake] = useState<SpokenTake | null>(null);
	const [saving, setSaving] = useState(false);
	const importMedia = useProjectStore((s) => s.importMedia);

	// The take's object URL lives as long as the take.
	useEffect(() => {
		if (!take) return;
		return () => URL.revokeObjectURL(take.url);
	}, [take?.url]); // eslint-disable-line react-hooks/exhaustive-deps

	const takeFileName = (tk: SpokenTake) =>
		spokenTakeFileName(KOKORO_VOICES.find((v) => v.id === tk.voiceId)?.name ?? tk.voiceId, tk.text);

	/** Into this project's Media Library, kept with the project like an imported file. */
	const saveTake = async () => {
		if (!take || take.mediaId || saving) return;
		setSaving(true);
		try {
			const file = new File([take.blob], takeFileName(take), { type: take.blob.type || "audio/wav" });
			const result = await importMedia(file);
			if (!result.success || !result.actionId) {
				toast.error(t("couldNotSave"), result.error?.message || file.name);
				return;
			}
			void persistImportedMedia(result.actionId, file);
			const mediaId = result.actionId;
			setTake((tk) => (tk && tk.url === take.url ? { ...tk, mediaId } : tk));
			toast.success(t("savedToLibrary"), file.name);
		} catch (e) {
			toast.error(t("couldNotSave"), e instanceof Error ? e.message : undefined);
		} finally {
			setSaving(false);
		}
	};

	/** A .wav on this computer, through the browser's download (the desktop app saves it to Downloads). */
	const downloadTake = () => {
		if (!take) return;
		const a = document.createElement("a");
		a.href = take.url;
		a.download = takeFileName(take);
		document.body.appendChild(a);
		a.click();
		a.remove();
	};

	// Chosen voices are a set, not a single pick: narration, presenters and
	// avatar casts draw from it.
	const membership = useKitMembership(voiceIds, onVoiceIdsChange ?? (() => {}));
	const voices = useMemo(() => {
		const inLang = KOKORO_VOICES.filter((v) => v.language === lang);
		return restrictToSelection
			? inLang.filter((v) => membership.isSelected(v.id))
			: inLang;
	}, [lang, restrictToSelection, membership]);

	const speak = async () => {
		const line = speakText.trim();
		if (!line || !speakVoice) return;
		setSpeakBusy(true);
		setSpeakError(null);
		try {
			const { blob, duration } = await generateTTS(line, { voiceId: speakVoice });
			const url = URL.createObjectURL(blob);
			setTake({ blob, url, voiceId: speakVoice, text: line, duration, mediaId: null });
			previewVoice(url, `speak-${speakVoice}`);
		} catch (e) {
			setSpeakError(e instanceof Error ? e.message : t("couldNotSpeak"));
		} finally {
			setSpeakBusy(false);
		}
	};

	return (
		<div data-tour="voices-preview" className="space-y-2">
			{hideHeading ? null : (
				<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider">
					{t("heading")}
				</h4>
			)}
			<p className="text-10px text-text-muted leading-relaxed">
				{t(isClaudeArtifact() ? "introArtifact" : "intro")}
			</p>
			<div className="rounded-lg border border-border bg-background-tertiary p-3 space-y-3">
				<div>
					<p className="text-11px font-medium text-text-secondary mb-1">{t("saySomething")}</p>
					<div className="flex flex-col gap-1.5">
						<VoiceSelect
							value={speakVoice}
							onChange={setSpeakVoice}
							allowNone={false}
						/>
						<div className="flex gap-1">
							<input
								value={speakText}
								onChange={(e) => setSpeakText(e.target.value)}
								placeholder={t("linePlaceholder")}
								className="flex-1 text-1 px-2 py-1.5 rounded-lg border border-border bg-background"
							/>
							<button
								type="button"
								disabled={!speakText.trim() || speakBusy}
								onClick={() => void speak()}
								className="text-10px px-2 py-1.5 rounded-lg border border-border disabled:opacity-50"
							>
								{speakBusy ? <Loader2 size={12} className="animate-spin" /> : t("play")}
							</button>
						</div>
						{speakError ? <p className="text-10px text-red-11">{speakError}</p> : null}
						{take ? (
							<div data-tour="voices-take" className="flex items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1.5">
								<button
									type="button"
									onClick={() => previewVoice(take.url, `speak-${take.voiceId}`)}
									title={previewingVoice === `speak-${take.voiceId}` ? t("stop") : t("playAgain")}
									aria-label={previewingVoice === `speak-${take.voiceId}` ? t("stop") : t("playAgain")}
									className="p-1 rounded border border-border text-text-secondary"
								>
									{previewingVoice === `speak-${take.voiceId}` ? <Pause size={12} /> : <Play size={12} />}
								</button>
								<span className="flex-1 min-w-0 text-10px text-text-secondary truncate" title={take.text}>
									{takeFileName(take)}
									{take.duration > 0 ? <span className="text-text-muted"> · {t("seconds", { seconds: take.duration.toFixed(1) })}</span> : null}
								</span>
								<button
									type="button"
									onClick={() => void saveTake()}
									disabled={saving || !!take.mediaId}
									title={t("saveTitle")}
									className="flex items-center gap-1 text-10px px-2 py-1 rounded-lg border border-border disabled:opacity-50"
								>
									{saving ? <Loader2 size={11} className="animate-spin" /> : <Library size={11} />}
									{take.mediaId ? t("saved") : t("saveToLibrary")}
								</button>
								<button
									type="button"
									onClick={downloadTake}
									title={t("downloadTitle")}
									aria-label={t("download")}
									className="p-1 rounded-lg border border-border text-text-secondary"
								>
									<Download size={11} />
								</button>
							</div>
						) : null}
					</div>
				</div>

				<div>
					<div className="flex items-center justify-between mb-1">
						<p className="text-11px font-medium text-text-secondary">Kokoro</p>
						<select
							value={lang}
							onChange={(e) => setLang(e.target.value)}
							className="text-10px px-1 py-0.5 rounded border border-border bg-background"
						>
							{KOKORO_LANGUAGES.map((l) => (
								<option key={l.code} value={l.code}>
									{l.flag}{" "}
									{t.has(`languages.${l.code.replace("-", "")}` as never)
										? t(`languages.${l.code.replace("-", "")}` as never)
										: l.label}
								</option>
							))}
						</select>
					</div>
					<div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-background divide-y divide-border">
						{voices.map((v) => (
							<div key={v.id} className="flex items-center gap-2 px-2 py-1.5">
								<label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
									<input
										type="checkbox"
										checked={membership.isSelected(v.id)}
										onChange={() => membership.toggle(v.id)}
									/>
									<span className="text-11px text-text-primary truncate">
										{v.name}
										<span className="text-text-muted">
											{" · "}
											{t.has(`gender.${v.gender}` as never) ? t(`gender.${v.gender}` as never) : v.gender}
										</span>
									</span>
								</label>
								<VoicePreviewButton
									voiceId={v.id}
									previewingVoice={previewingVoice}
									onToggle={previewVoice}
									size={12}
									className="p-1 rounded border border-border text-text-secondary"
								/>
							</div>
						))}
					</div>
				</div>

				<ClonedVoicesSection
					layout="library"
					sourceFiles={sourceFiles}
					isChecked={membership.isSelected}
					onToggleChecked={membership.toggle}
					onlySelected={restrictToSelection}
				/>
			</div>
		</div>
	);
}
