"use client";

import { useTranslations } from "use-intl";
import React, { useEffect, useId, useRef } from "react";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import { useClonedVoicesStore } from "../../stores/cloned-voices-store";

type Props = {
	voiceId: string | null | undefined;
	value: number;
	onChange: (value: number) => void;
	/** Visual variant — editor dark UI vs pipeline light UI. */
	variant?: "editor" | "pipeline";
};

/**
 * Expressiveness slider shown only when `voiceId` is a Chatterbox clone.
 * Syncs from the clone's saved default when the voice changes.
 */
export function ClonedVoiceExaggerationControl({
	voiceId,
	value,
	onChange,
	variant = "editor",
}: Props) {
	const t = useTranslations("inspector.clonedVoiceExaggerationControl");
	const voices = useClonedVoicesStore((s) => s.voices);
	const loaded = useClonedVoicesStore((s) => s.loaded);
	const fetchVoices = useClonedVoicesStore((s) => s.fetchVoices);
	const syncedForVoice = useRef<string | null>(null);
	const inputId = useId();

	useEffect(() => {
		if (!loaded) void fetchVoices();
	}, [loaded, fetchVoices]);

	useEffect(() => {
		if (!voiceId || !isClonedVoiceId(voiceId)) {
			syncedForVoice.current = null;
			return;
		}
		if (syncedForVoice.current === voiceId) return;
		const clone = voices.find((v) => v.id === voiceId);
		if (!clone || typeof clone.exaggeration !== "number") return;
		syncedForVoice.current = voiceId;
		onChange(clone.exaggeration);
	}, [voiceId, voices, onChange]);

	if (!isClonedVoiceId(voiceId)) return null;

	const labelCls =
		variant === "pipeline"
			? "text-11px font-medium text-gray-11"
			: "text-10px font-medium text-text-secondary";
	const valueCls =
		variant === "pipeline"
			? "text-11px font-bold text-fuchsia-11"
			: "text-10px text-text-muted";
	const rangeCls =
		variant === "pipeline"
			? "w-full h-1.5 accent-fuchsia-9"
			: "w-full h-1.5 accent-primary";
	const hintCls =
		variant === "pipeline" ? "text-10px text-gray-11" : "text-9px text-text-muted";

	return (
		<div className="space-y-1">
			<div className="flex items-center justify-between">
				<label htmlFor={inputId} className={labelCls}>{t("expressiveness")}</label>
				<span className={valueCls}>{value.toFixed(2)}</span>
			</div>
			<input
				id={inputId}
				type="range"
				min={0}
				max={1.5}
				step={0.05}
				value={value}
				onChange={(e) => onChange(parseFloat(e.target.value))}
				className={rangeCls}
			/>
			<p className={hintCls}>
				{t("hint")}
			</p>
		</div>
	);
}
