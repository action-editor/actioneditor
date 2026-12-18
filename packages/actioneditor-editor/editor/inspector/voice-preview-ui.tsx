/**
 * voice-preview-ui — shared Kokoro voice-audition primitives.
 *
 * `useVoicePreview` owns a single <audio> element and play/stop/toggle state so
 * any voice picker can offer inline auditioning without each surface
 * reimplementing playback. `VoicePreviewButton` resolves a voice's stable
 * pre-generated clip (lib/tts/voice-previews) and renders a play/pause toggle;
 * it renders nothing when no preview URL exists for the voice.
 */
import React, { useCallback, useRef, useState } from "react";
import { Play, Pause } from "lucide-react";
import { useTranslations } from "use-intl";
import { getVoicePreviewUrl } from "@/lib/tts/voice-previews";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import { useClonedVoicesStore } from "../../stores/cloned-voices-store";

export function useVoicePreview() {
	const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
	const audioRef = useRef<HTMLAudioElement | null>(null);

	const stop = useCallback(() => {
		if (audioRef.current) {
			audioRef.current.pause();
			audioRef.current = null;
		}
		setPreviewingVoice(null);
	}, []);

	const previewVoice = useCallback(
		(previewUrl?: string, voiceId?: string) => {
			if (!previewUrl) return;

			// Toggle off when the same voice is already playing.
			if (audioRef.current && previewingVoice === voiceId) {
				stop();
				return;
			}

			if (audioRef.current) {
				audioRef.current.pause();
				audioRef.current = null;
			}

			setPreviewingVoice(voiceId ?? null);

			const audio = new Audio();
			audio.crossOrigin = "anonymous";
			audioRef.current = audio;
			audio.onended = () => {
				audioRef.current = null;
				setPreviewingVoice(null);
			};
			audio.onerror = () => {
				audioRef.current = null;
				setPreviewingVoice(null);
			};
			audio.src = previewUrl;
			audio.play().catch(() => {
				audioRef.current = null;
				setPreviewingVoice(null);
			});
		},
		[previewingVoice, stop],
	);

	return { previewingVoice, previewVoice, stop };
}

export const VoicePreviewButton: React.FC<{
	voiceId: string;
	previewingVoice: string | null;
	onToggle: (previewUrl: string, voiceId: string) => void;
	size?: number;
	className?: string;
	title?: string;
}> = ({ voiceId, previewingVoice, onToggle, size = 12, className, title }) => {
	const clonedPreview = useClonedVoicesStore((s) =>
		isClonedVoiceId(voiceId)
			? s.voices.find((v) => v.id === voiceId)?.previewUrl ?? null
			: null,
	);
	const t = useTranslations("generate.voices.preview");
	const previewUrl = clonedPreview || getVoicePreviewUrl(voiceId);
	if (!previewUrl) return null;

	const isPlaying = previewingVoice === voiceId;
	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				e.preventDefault();
				onToggle(previewUrl, voiceId);
			}}
			title={title ?? (isPlaying ? t("stopPreview") : t("previewVoice"))}
			aria-label={title ?? t("previewVoice")}
			className={className}
		>
			{isPlaying ? <Pause size={size} /> : <Play size={size} />}
		</button>
	);
};
