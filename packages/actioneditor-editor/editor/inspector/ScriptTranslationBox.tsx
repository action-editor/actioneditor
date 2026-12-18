"use client";

/**
 * Shown when the script language and the chosen Kokoro voice differ.
 * The original script stays put. The voice reads this text, and a person can edit it.
 */

import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { downloadConsentDeclined } from "@/lib/browser-ai/download-consent";
import { LANG_NAME, translationPair } from "@/lib/speech/script-lang";
import { translateText } from "@/lib/translate/text";
import { KOKORO_VOICES } from "./tts-constants";

export const ScriptTranslationBox: React.FC<{
	script: string;
	voiceId: string;
	translation: string;
	onTranslationChange: (next: string) => void;
}> = ({ script, voiceId, translation, onTranslationChange }) => {
	const t = useTranslations("inspector.scriptTranslationBox");
	const locale = useLocale();
	const pair = translationPair(script, voiceId);
	const couldNotFill = t("couldNotFill");
	const [note, setNote] = useState("");
	// The box translates on its own, so it never starts a model download by
	// itself: it says the model is not here, and a click on Download does it.
	const [needsDownload, setNeedsDownload] = useState(false);
	const [downloadAgreed, setDownloadAgreed] = useState(false);
	const key = pair ? `${pair.source}>${pair.target}\n${script}` : "";
	const onChangeRef = useRef(onTranslationChange);
	onChangeRef.current = onTranslationChange;

	useEffect(() => {
		if (!key || translation.trim()) {
			setNote("");
			setNeedsDownload(false);
			return;
		}
		const splitAt = key.indexOf("\n");
		const [source, target] = key.slice(0, splitAt).split(">");
		const text = key.slice(splitAt + 1);
		const ac = new AbortController();
		const timer = window.setTimeout(() => {
			// A guest translates in this tab; an account asks the server first.
			void translateText({
				text,
				source,
				target,
				signal: ac.signal,
				onStatus: (line) => setNote(line),
				download: downloadAgreed ? "granted" : "never",
			})
				.then((out) => {
					if (out.text) {
						setNote("");
						setNeedsDownload(false);
						onChangeRef.current(out.text);
					}
				})
				.catch((err: unknown) => {
					if (err instanceof DOMException && err.name === "AbortError") return;
					const line = err instanceof Error && err.message ? err.message : "";
					// The pair's model is not in this browser yet: its name and size, and a button.
					if (downloadConsentDeclined(err) === false) {
						setNeedsDownload(true);
						setNote(line);
						return;
					}
					setNote(line || couldNotFill);
				});
		}, 400);
		return () => {
			window.clearTimeout(timer);
			ac.abort();
		};
	}, [key, translation, downloadAgreed, couldNotFill]);

	if (!pair) return null;
	const voice = KOKORO_VOICES.find((row) => row.id === voiceId);
	const langName = (code: string) => {
		try {
			return new Intl.DisplayNames([locale], { type: "language" }).of(code) || LANG_NAME[code] || code;
		} catch {
			return LANG_NAME[code] || code;
		}
	};
	const sourceName = langName(pair.source);
	const targetName = langName(pair.target);
	return (
		<div className="space-y-1">
			<span className="text-10px font-medium text-text-muted uppercase tracking-wider block">
				{t("translation")}
			</span>
			<textarea
				value={translation}
				onChange={(e) => onTranslationChange(e.target.value)}
				placeholder={t("placeholder")}
				rows={3}
				className="w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-text-primary placeholder:text-text-muted focus:ring-1 focus:ring-primary/50 outline-none resize-y min-h-ui-64"
			/>
			<p className="text-9px text-text-muted">
				{voice?.name
					? t("explainNamed", { source: sourceName, voice: voice.name, target: targetName })
					: t("explain", { source: sourceName, target: targetName })}
			</p>
			{note ? <p className="text-9px text-amber-11">{note}</p> : null}
			{needsDownload ? (
				<button
					type="button"
					onClick={() => {
						setNeedsDownload(false);
						setDownloadAgreed(true);
					}}
					className="text-10px px-2 py-1 rounded-md border border-border bg-background-tertiary text-text-primary hover:bg-background-secondary"
				>
					{t("downloadAndTranslate")}
				</button>
			) : null}
		</div>
	);
};
