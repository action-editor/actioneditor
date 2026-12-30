"use client";

import React, { useEffect } from "react";
import { KOKORO_LANGUAGES, KOKORO_VOICES } from "./inspector/tts-constants";
import { ClonedVoiceSelectOptions } from "./inspector/ClonedVoiceSelectOptions";
import { useClonedVoicesStore } from "../stores/cloned-voices-store";

const SELECT_CLS =
	"w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary";

/** Kokoro built-ins plus every clone the signed-in user owns or can use. */
export function VoiceSelect({
	value,
	onChange,
	allowNone = true,
	noneLabel = "None",
	className,
	id,
}: {
	value: string;
	onChange: (voiceId: string) => void;
	allowNone?: boolean;
	noneLabel?: string;
	className?: string;
	/** For a label of its own. */
	id?: string;
}) {
	const fetchVoices = useClonedVoicesStore((s) => s.fetchVoices);
	const loaded = useClonedVoicesStore((s) => s.loaded);

	useEffect(() => {
		if (!loaded) void fetchVoices();
	}, [loaded, fetchVoices]);

	return (
		<select
			id={id}
			value={value}
			onChange={(e) => onChange(e.target.value)}
			className={className ?? SELECT_CLS}
		>
			{allowNone ? <option value="">{noneLabel}</option> : null}
			<ClonedVoiceSelectOptions />
			{KOKORO_LANGUAGES.map((lang) => {
				const voices = KOKORO_VOICES.filter((v) => v.language === lang.code);
				if (voices.length === 0) return null;
				return (
					<optgroup key={lang.code} label={`${lang.flag} ${lang.label}`}>
						{voices.map((v) => (
							<option key={v.id} value={v.id}>
								{v.name} · {v.gender}
							</option>
						))}
					</optgroup>
				);
			})}
		</select>
	);
}
