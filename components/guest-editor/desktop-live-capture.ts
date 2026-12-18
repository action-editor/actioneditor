/**
 * The desktop app streaming a playlist out by itself. The app's main process
 * (desktop/src/live.ts) opens the player window, then asks this page to record
 * its own picture and sound and hand the recording over as it is made; the
 * main process feeds that to FFmpeg, which sends it to the address the person
 * typed. In a browser the bridge is absent and nothing here does anything.
 *
 * `getDisplayMedia` here does not show a picker: the main process answers the
 * request with this window itself, and only for the player window.
 */

import { desktopBridge } from "@/lib/desktop/bridge";

interface CaptureOptions {
	width: number;
	height: number;
}

interface CaptureHandle {
	start(opts: CaptureOptions): Promise<boolean>;
	stop(): void;
}

/** What Chromium can record that FFmpeg can read, cheapest to make first. */
const RECORDING_TYPES = [
	"video/webm;codecs=h264,opus",
	"video/webm;codecs=vp8,opus",
	"video/webm;codecs=vp9,opus",
	"video/webm",
];

export function pickRecordingType(supported: (type: string) => boolean): string | null {
	return RECORDING_TYPES.find((type) => supported(type)) ?? null;
}

/** Put `window.__aeLiveCapture` on the player page. Returns the removal. */
export function installDesktopLiveCapture(): () => void {
	const live = desktopBridge()?.live;
	if (typeof window === "undefined" || !live?.chunk || !live.captureState) return () => {};
	const host = window as unknown as { __aeLiveCapture?: CaptureHandle };

	let recorder: MediaRecorder | null = null;
	let stream: MediaStream | null = null;
	/** Chunks are sent in the order they were recorded, whatever order their bytes become readable in. */
	let sending: Promise<void> = Promise.resolve();

	const release = () => {
		for (const track of stream?.getTracks() ?? []) track.stop();
		stream = null;
		recorder = null;
	};

	const stop = () => {
		const held = recorder;
		if (held && held.state !== "inactive") {
			try {
				held.stop();
			} catch {
				/* already stopping */
			}
		}
		release();
	};

	const start = async (opts: CaptureOptions): Promise<boolean> => {
		stop();
		try {
			const type = pickRecordingType((t) => MediaRecorder.isTypeSupported(t));
			if (!type) throw new Error("This computer cannot record the player window.");
			stream = await navigator.mediaDevices.getDisplayMedia({
				video: { width: opts.width, height: opts.height, frameRate: 30 },
				audio: true,
			});
			const made = new MediaRecorder(stream, {
				mimeType: type,
				videoBitsPerSecond: 12_000_000,
				audioBitsPerSecond: 192_000,
			});
			recorder = made;
			made.ondataavailable = (event) => {
				if (!event.data.size) return;
				const blob = event.data;
				sending = sending.then(async () => {
					try {
						live.chunk?.(await blob.arrayBuffer());
					} catch {
						/* the stream was stopped under us */
					}
				});
			};
			made.onerror = () => {
				live.captureState?.("failed", "Recording the player window stopped.");
				release();
			};
			made.onstop = () => {
				if (recorder === made) release();
				void sending.then(() => live.captureState?.("stopped"));
			};
			// The window's own picture ending (the window closing) ends the recording.
			stream.getVideoTracks()[0]?.addEventListener("ended", () => stop());
			made.start(250);
			live.captureState?.("recording", type);
			return true;
		} catch (err) {
			release();
			live.captureState?.("failed", err instanceof Error ? err.message : String(err));
			return false;
		}
	};

	host.__aeLiveCapture = { start, stop };
	return () => {
		stop();
		if (host.__aeLiveCapture?.start === start) delete host.__aeLiveCapture;
	};
}
