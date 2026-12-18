/**
 * useSpokenReplies — read short assistant replies aloud with the in-browser
 * Kokoro TTS engine (the same one the generator uses for narration).
 *
 * Lazily loads the Kokoro scripts on first use, synthesises the text with the
 * chosen voice, and plays it through a single reused <audio> element so a new
 * reply always interrupts the previous one. Everything is best-effort: failures
 * (TTS not available, autoplay blocked, etc.) are swallowed so the chat keeps
 * working silently.
 */

import { useLocale } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { replyVoiceFor } from "@/lib/ai-director/reply-language";

export interface UseSpokenRepliesOptions {
	/** Master on/off. When false, `speak()` is a no-op and any audio is stopped. */
	enabled: boolean;
	/**
	 * The voice the user chose: a Kokoro voice id or a Chatterbox clone id
	 * (`clone:{uuid}`). Unset (or the stock "af_heart") speaks with a voice in
	 * the reply's language, so its G2P rules read the words.
	 */
	voiceId?: string;
	/** Playback speed (default 1.0). */
	speed?: number;
	/** Chatterbox clone expressiveness (0–1.5). */
	exaggeration?: number;
}

export interface UseSpokenReplies {
	/** Synthesize + play `text` (interrupts any current playback). */
	speak: (text: string) => void;
	/** Stop current playback immediately. */
	stop: () => void;
	/** True while audio is currently playing. */
	speaking: boolean;
}

export function useSpokenReplies(opts: UseSpokenRepliesOptions): UseSpokenReplies {
	const { enabled, voiceId, speed = 1.0, exaggeration } = opts;
	const locale = useLocale();
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const urlRef = useRef<string | null>(null);
	// Monotonic token: a newer speak() invalidates older in-flight synthesis.
	const tokenRef = useRef(0);
	const [speaking, setSpeaking] = useState(false);

	const cleanupUrl = useCallback(() => {
		if (urlRef.current) {
			URL.revokeObjectURL(urlRef.current);
			urlRef.current = null;
		}
	}, []);

	const stop = useCallback(() => {
		tokenRef.current++;
		const el = audioRef.current;
		if (el) {
			try {
				el.pause();
				el.currentTime = 0;
			} catch {
				/* noop */
			}
		}
		cleanupUrl();
		setSpeaking(false);
	}, [cleanupUrl]);

	const speak = useCallback(
		(text: string) => {
			const clean = (text || "").replace(/\s+/g, " ").trim();
			if (!enabled || !clean) return;
			const token = ++tokenRef.current;

			void (async () => {
				try {
					const { ensureTTSLoaded, generateTTS } = await import(
						"@/lib/editor/service-bridge"
					);
					const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
					let useVoiceId = replyVoiceFor({ voiceId, locale, text: clean });
					if (isClonedVoiceId(useVoiceId)) {
						// Chatterbox downloads once (about 1.4 GB): asked first, as for a
						// voiceover. "Not now" leaves this reply unspoken.
						const { checkChatterboxDownload } = await import("@/lib/tts/chatterbox-client");
						await checkChatterboxDownload("ask");
						if (token !== tokenRef.current) return; // superseded while the question was up
						// Chatterbox is 1.5 GB in its own worker. Ask the budget for it at
						// background priority: when it would not fit beside the Director's
						// model (or the GPU is busy with it), speak with Kokoro instead of
						// evicting the model the reply is about.
						const { acquire, FamilyBusyError } = await import("@/lib/browser-ai/model-manager");
						const { BudgetExceededError } = await import("@/lib/browser-ai/types");
						try {
							const lease = await acquire("chatterbox", {
								reason: "spoken reply",
								priority: "background",
								onProgress: () => {},
							});
							lease.release();
						} catch (err) {
							if (err instanceof BudgetExceededError || err instanceof FamilyBusyError) {
								console.info("[ai-director] clone voice does not fit right now; using Kokoro:", err.message);
								useVoiceId = replyVoiceFor({ locale, text: clean });
							} else {
								throw err;
							}
						}
					}
					if (!isClonedVoiceId(useVoiceId)) {
						await ensureTTSLoaded();
					}
					const { blob } = await generateTTS(clean, {
						voiceId: useVoiceId,
						speed,
						exaggeration,
					});
					if (token !== tokenRef.current) return; // superseded

					// Reuse one audio element so playback is always exclusive.
					let el = audioRef.current;
					if (!el) {
						el = new Audio();
						el.onended = () => {
							if (token === tokenRef.current) setSpeaking(false);
						};
						audioRef.current = el;
					}
					cleanupUrl();
					const url = URL.createObjectURL(blob);
					urlRef.current = url;
					el.src = url;
					el.playbackRate = speed;
					setSpeaking(true);
					await el.play();
				} catch (err) {
					if (token === tokenRef.current) setSpeaking(false);
					console.warn("[ai-director] spoken reply failed:", err);
				}
			})();
		},
		[enabled, voiceId, locale, speed, exaggeration, cleanupUrl],
	);

	// Stop talking the moment spoken replies are switched off.
	useEffect(() => {
		if (!enabled) stop();
	}, [enabled, stop]);

	// Cleanup on unmount.
	useEffect(() => {
		return () => {
			tokenRef.current++;
			const el = audioRef.current;
			if (el) {
				try {
					el.pause();
				} catch {
					/* noop */
				}
			}
			if (urlRef.current) URL.revokeObjectURL(urlRef.current);
		};
	}, []);

	return { speak, stop, speaking };
}
