"use client";

/**
 * VoiceSettingsControls — the voice a generated speaker speaks with: clone or
 * Kokoro preset, its language, and a clone's expressiveness.
 *
 * Every surface that generates speech from a script offers exactly this block —
 * heading, clone manager, pickers — so the choice reads the same wherever it is
 * made: the presenter inspector (where it is stored on the clip), the AI
 * Presenter panel (where it is the default for the next presenter added), and
 * the talking portrait inspector. Only `hint` differs, because what a change
 * takes effect on does.
 *
 * Language is derived state, not a stored setting — a Kokoro voice id names its
 * language. It is kept here only so the list stays put while a clone is
 * selected, since a clone has no language of its own.
 */

import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useId, useMemo, useState } from "react";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import { useClonedVoicesStore } from "../../stores/cloned-voices-store";
import { ClonedVoiceExaggerationControl } from "./ClonedVoiceExaggerationControl";
import { ClonedVoicesSection } from "./ClonedVoicesSection";
import { KOKORO_LANGUAGES, KOKORO_VOICES } from "./tts-constants";
import { useVoicePreview, VoicePreviewButton } from "./voice-preview-ui";

const selectCls =
	"w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-text-primary focus:ring-1 focus:ring-primary/50 outline-none";
const labelCls =
	"text-10px font-medium text-text-muted uppercase tracking-wider block mb-1";

export interface VoiceSettingsControlsProps {
	voiceId: string;
	/** Chatterbox clone expressiveness (0–1.5); ignored for Kokoro. */
	exaggeration: number;
	onVoiceIdChange: (voiceId: string) => void;
	onExaggerationChange: (value: number) => void;
	/** What a change here applies to, in this surface's terms. */
	hint?: string;
}

export const VoiceSettingsControls: React.FC<VoiceSettingsControlsProps> = ({
	voiceId,
	exaggeration,
	onVoiceIdChange,
	onExaggerationChange,
	hint,
}) => {
	const t = useTranslations("inspector.voiceSettingsControls");
	const uid = useId();
	const [lang, setLang] = useState(
		() => KOKORO_VOICES.find((v) => v.id === voiceId)?.language ?? "en-US",
	);
	const { previewingVoice, previewVoice } = useVoicePreview();
	const clonedVoices = useClonedVoicesStore((s) => s.voices);
	const isClone = isClonedVoiceId(voiceId);

	// Follow a voice set from elsewhere — a regenerated clip, or the clone list.
	useEffect(() => {
		const next = KOKORO_VOICES.find((v) => v.id === voiceId)?.language;
		if (next) setLang((cur) => (cur === next ? cur : next));
	}, [voiceId]);

	const voicesForLang = useMemo(
		() => KOKORO_VOICES.filter((v) => v.language === lang),
		[lang],
	);

	const handleLangChange = useCallback(
		(next: string) => {
			setLang(next);
			const first = KOKORO_VOICES.find((v) => v.language === next);
			if (first) onVoiceIdChange(first.id);
		},
		[onVoiceIdChange],
	);

	const langMeta = KOKORO_LANGUAGES.find((l) => l.code === lang);

	return (
		<div className="space-y-3">
			<div>
				<h3 className="text-1 font-semibold text-text-primary mb-1">
					{t("title")}
				</h3>
				{hint ? <p className="text-10px text-text-muted">{hint}</p> : null}
			</div>

			<ClonedVoicesSection
				selectedVoice={voiceId}
				onSelectVoice={onVoiceIdChange}
			/>

			<div className="space-y-2">
				<div>
					<label htmlFor={`${uid}-lang`} className={labelCls}>{t("voiceLanguage")}</label>
					<select
						id={`${uid}-lang`}
						value={lang}
						onChange={(e) => handleLangChange(e.target.value)}
						className={selectCls}
						disabled={isClone}
					>
						{KOKORO_LANGUAGES.map((l) => (
							<option key={l.code} value={l.code}>
								{l.flag}{" "}
								{t.has(`languages.${l.code}` as never)
									? t(`languages.${l.code}` as never)
									: l.label}
							</option>
						))}
					</select>
				</div>

				<div>
					<div className="flex items-center justify-between mb-1">
						<label htmlFor={`${uid}-voice`} className={labelCls} style={{ marginBottom: 0 }}>
							{t("kokoroVoice")}
						</label>
						<span className="text-9px text-text-muted">
							{langMeta?.flag}{" "}
							{t("voiceCount", { count: voicesForLang.length })}
						</span>
					</div>
					<div className="flex items-center gap-1.5">
						<select
							id={`${uid}-voice`}
							value={isClone ? (voicesForLang[0]?.id ?? "af_heart") : voiceId}
							onChange={(e) => onVoiceIdChange(e.target.value)}
							className={selectCls}
						>
							{/*
								A clone selected in the section above is not in this list, so
								the select needs a row standing in for it — otherwise it shows
								a Kokoro voice that is not what will speak.
							*/}
							{isClone ? (
								<option value={voiceId}>
									{t("cloneSelectedAbove", {
										name:
											clonedVoices.find((v) => v.id === voiceId)?.name ??
											t("clonedVoice"),
									})}
								</option>
							) : null}
							{voicesForLang.map((v) => (
								<option key={v.id} value={v.id}>
									{v.name} · {t(v.gender === "male" ? "male" : "female")}
								</option>
							))}
						</select>
						{!isClone ? (
							<VoicePreviewButton
								voiceId={voiceId}
								previewingVoice={previewingVoice}
								onToggle={previewVoice}
								size={14}
								className="shrink-0 flex items-center justify-center w-8 h-8 rounded-lg border border-border bg-background-secondary text-text-secondary hover:text-text-primary transition-colors"
							/>
						) : null}
					</div>
				</div>

				<ClonedVoiceExaggerationControl
					voiceId={voiceId}
					value={exaggeration}
					onChange={onExaggerationChange}
				/>
			</div>
		</div>
	);
};

export default VoiceSettingsControls;
