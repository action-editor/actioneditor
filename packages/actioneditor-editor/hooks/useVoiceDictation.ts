/**
 * useVoiceDictation — reusable push-to-talk dictation that reuses the app's
 * existing in-browser Whisper STT (the same engine used by the Captions panel and
 * the video generator: `ensureSTTLoaded` + `generateSTT` from the service
 * bridge). Records mic audio, decodes + downmixes to 16-bit PCM WAV (the format
 * the STT engine is happiest with), transcribes, and hands the text back.
 *
 * Used by the AI Director chat so people can talk to the editor instead of
 * typing, but it's generic enough to drop into any text input.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { forgetDownloadDeclines } from "@/lib/browser-ai/download-consent";
import { checkSpeechDownload } from "@/lib/browser-ai/speech-download";
import { desktopCaptionsReady } from "@/lib/desktop/native-transcribe";
import { getEditorHost } from "@/packages/editor-host";
import { speechModelFailure } from "@/lib/speech/model-errors";
import { phoneNeedsCloud } from "@/lib/device/phone-local-ai";

export type DictationStatus = "idle" | "recording" | "transcribing" | "error";

export interface UseVoiceDictationOptions {
	/** Called with the transcribed text once recording stops + STT finishes. */
	onResult: (text: string) => void;
	/** Called on any failure (permission denied, STT load/transcribe error). */
	onError?: (error: Error) => void;
}

export interface UseVoiceDictation {
	status: DictationStatus;
	recording: boolean;
	transcribing: boolean;
	/** False when the browser lacks mic recording APIs. */
	supported: boolean;
	error: string | null;
	start: () => Promise<void>;
	stop: () => void;
	toggle: () => void;
}

/** Convert an AudioBuffer to a mono 16-bit PCM WAV blob (Whisper-friendly). */
function audioBufferToWav(buffer: AudioBuffer): Blob {
	const sampleRate = buffer.sampleRate;
	const channelData = buffer.getChannelData(0);
	const dataSize = channelData.length * 2;
	const totalSize = 44 + dataSize;
	const ab = new ArrayBuffer(totalSize);
	const view = new DataView(ab);

	const writeStr = (offset: number, str: string) => {
		for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
	};

	writeStr(0, "RIFF");
	view.setUint32(4, totalSize - 8, true);
	writeStr(8, "WAVE");
	writeStr(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeStr(36, "data");
	view.setUint32(40, dataSize, true);

	let offset = 44;
	for (let i = 0; i < channelData.length; i++) {
		const sample = Math.max(-1, Math.min(1, channelData[i]));
		view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
		offset += 2;
	}
	return new Blob([ab], { type: "audio/wav" });
}

function isSupported(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof navigator !== "undefined" &&
		!!navigator.mediaDevices?.getUserMedia &&
		typeof MediaRecorder !== "undefined"
	);
}

export function useVoiceDictation(opts: UseVoiceDictationOptions): UseVoiceDictation {
	const { onResult, onError } = opts;
	const [status, setStatus] = useState<DictationStatus>("idle");
	const [error, setError] = useState<string | null>(null);
	const [supported] = useState(isSupported);

	const recorderRef = useRef<MediaRecorder | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const chunksRef = useRef<Blob[]>([]);
	// Keep latest callbacks without re-creating start/stop each render.
	const onResultRef = useRef(onResult);
	const onErrorRef = useRef(onError);
	onResultRef.current = onResult;
	onErrorRef.current = onError;

	const cleanupStream = useCallback(() => {
		streamRef.current?.getTracks().forEach((t) => t.stop());
		streamRef.current = null;
		recorderRef.current = null;
	}, []);

	const fail = useCallback(
		(err: unknown) => {
			const e = err instanceof Error ? err : new Error(String(err));
			// Whisper not loading (a no to its download, no connection, no room)
			// is said as that, with what to do next.
			setError(speechModelFailure(e)?.message ?? e.message);
			setStatus("error");
			cleanupStream();
			onErrorRef.current?.(e);
		},
		[cleanupStream],
	);

	const transcribe = useCallback(async (blob: Blob) => {
		setStatus("transcribing");
		try {
			const [{ ensureSTTLoaded, generateSTT }, { runExclusive }] = await Promise.all([
				import("@/lib/editor/service-bridge"),
				import("@/lib/browser-ai/work-gate"),
			]);
			await ensureSTTLoaded();

			// Decode the recorded audio and downmix to mono WAV so the Whisper
			// engine gets a clean, supported input regardless of mic codec.
			const arrayBuf = await blob.arrayBuffer();
			let wav: Blob = blob;
			try {
				const Ctx =
					window.AudioContext ||
					(window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
				const ctx = new Ctx();
				const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
				wav = audioBufferToWav(decoded);
				void ctx.close();
			} catch {
				// Decode failed — fall back to the raw blob (engine may still cope).
			}

			// Whisper on the user's words goes ahead of idle transcription and
			// waits for a generation in flight rather than running on top of it.
			const result = await runExclusive("stt", { priority: "interactive", label: "voice dictation" }, () =>
				generateSTT(wav),
			);
			const text = (result.words ?? [])
				.map((w) => w.text)
				.join(" ")
				.replace(/\s+/g, " ")
				.trim();
			setStatus("idle");
			if (text) onResultRef.current(text);
		} catch (err) {
			fail(err);
		}
	}, [fail]);

	const start = useCallback(async () => {
		if (!supported || status === "recording" || status === "transcribing") return;
		// A guest on a phone whose browser cannot hold Whisper is told so (with
		// the cloud as an option) before the browser asks for the microphone.
		if (!getEditorHost().compute.cloud && phoneNeedsCloud("whisper")) return;
		setError(null);
		try {
			// Whisper downloads once (240 to 560 MB): asked before the microphone,
			// not after the words were spoken. The desktop app's own program needs nothing.
			forgetDownloadDeclines();
			if (!(await desktopCaptionsReady())) await checkSpeechDownload("stt");
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			streamRef.current = stream;
			chunksRef.current = [];
			const recorder = new MediaRecorder(stream);
			recorder.ondataavailable = (e) => {
				if (e.data.size > 0) chunksRef.current.push(e.data);
			};
			recorder.onstop = () => {
				cleanupStream();
				const blob = new Blob(chunksRef.current, {
					type: chunksRef.current[0]?.type || "audio/webm",
				});
				if (blob.size > 0) void transcribe(blob);
				else setStatus("idle");
			};
			recorder.start();
			recorderRef.current = recorder;
			setStatus("recording");
		} catch (err) {
			fail(err);
		}
	}, [supported, status, cleanupStream, transcribe, fail]);

	const stop = useCallback(() => {
		if (recorderRef.current && recorderRef.current.state !== "inactive") {
			recorderRef.current.stop();
		}
	}, []);

	const toggle = useCallback(() => {
		if (status === "recording") stop();
		else void start();
	}, [status, start, stop]);

	// Stop the mic if the consumer unmounts mid-recording.
	useEffect(() => {
		return () => {
			if (recorderRef.current && recorderRef.current.state !== "inactive") {
				try {
					recorderRef.current.stop();
				} catch {
					/* ignore */
				}
			}
			cleanupStream();
		};
	}, [cleanupStream]);

	return {
		status,
		recording: status === "recording",
		transcribing: status === "transcribing",
		supported,
		error,
		start,
		stop,
		toggle,
	};
}
