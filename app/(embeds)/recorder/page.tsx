"use client";

import { useTranslations } from "use-intl";
import React, { useState, useRef, useCallback, useEffect } from "react";
import {
	apiAuthHeaders,
	RECORDER_TOKEN_HEADER,
	setApiAuthHeaders,
} from "@/lib/auth/api-headers";
import { themeColor } from "@/packages/actioneditor-editor/editor/theme-color";
import { uploadToSource } from "@/packages/actioneditor-editor/services/pipeline-source-upload";
import {
	DestinationPicker,
	destinationLabel,
	MY_FILES_DESTINATION,
	type RecorderDestination,
} from "./destination-picker";

type RecordingMode = "mic" | "system" | "screen" | "webcam";
type Phase = "setup" | "requesting" | "recording" | "sending" | "done" | "error";

interface StreamMeta {
	mode: RecordingMode;
	filename: string;
	mimeType: string;
	bytesSent: number;
}

interface RecorderState {
	recorder: MediaRecorder;
	chunks: Blob[];
	stream: MediaStream;
	mode: RecordingMode;
}

/** `labelKey` names the mode's label in publicPages.recorder. */
const MODE_META: Record<
	RecordingMode,
	{ labelKey: "modeMic" | "modeSystem" | "modeScreen" | "modeWebcam"; icon: string; filePrefix: string }
> = {
	mic: { labelKey: "modeMic", icon: "🎙️", filePrefix: "mic-recording" },
	system: { labelKey: "modeSystem", icon: "🔊", filePrefix: "system-audio" },
	screen: { labelKey: "modeScreen", icon: "🖥️", filePrefix: "screen-recording" },
	webcam: { labelKey: "modeWebcam", icon: "📷", filePrefix: "webcam-recording" },
};

function getExtFromMime(mime: string): string {
	if (mime.includes("mp4")) return "mp4";
	if (mime.includes("ogg")) return "ogg";
	return "webm";
}

function getBestAudioMime(): string {
	const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
	for (const t of types) {
		if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) return t;
	}
	return "audio/webm";
}

function getBestVideoMime(): string {
	const types = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
	for (const t of types) {
		if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) return t;
	}
	return "video/webm";
}

/**
 * Shortest voice-clone take we'll accept. Chatterbox builds a speaker embedding
 * from ~10s of continuous speech; a shorter sample doesn't fail here, it fails
 * inside the clone minutes later, which is a much worse place to find out.
 */
const MIN_CLONE_TAKE_MS = 12_000;

/**
 * The project library the editor asked us to file takes into.
 *
 * Separate from the save destination and not user-pickable here: it is a
 * catalogue row that makes the take appear in the editor's Assets panel, and the
 * ids come from the signed link's claims. Where the bytes actually go is the
 * destination picker's business.
 */
interface ProjectFiling {
	projectId: string;
	/** A `library_folders` id — unrelated to the destination's folder. */
	folderId: string | null;
}

function formatDuration(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** The finished takes with a "Save to this computer" button each. */
function TakesToSave({
	takes,
	saved,
	onSave,
}: {
	takes: { mode: RecordingMode; filename: string; blob: Blob }[];
	saved: Set<string>;
	onSave: (take: { filename: string; blob: Blob }) => void;
}) {
	const t = useTranslations("publicPages.recorder");
	return (
		<div data-takes-to-save className="space-y-1.5 text-left">
			<p className="text-10px text-gray-11">{t("keepCopy")}</p>
			{takes.map((take) => (
				<div key={take.filename} className="flex items-center gap-2 text-1 text-gray-11">
					<span>{MODE_META[take.mode].icon}</span>
					<span className="flex-1 truncate">{take.filename}</span>
					<span className="font-mono text-gray-11">{(take.blob.size / 1048576).toFixed(1)} MB</span>
					<button
						type="button"
						onClick={() => onSave(take)}
						className="px-2 py-1 rounded bg-gray-a3 hover:bg-gray-a5 text-gray-12 text-10px font-medium"
					>
						{saved.has(take.filename) ? t("saved") : t("saveToComputer")}
					</button>
				</div>
			))}
		</div>
	);
}

/**
 * The editor window that opened this recorder, when it is a page of this same
 * origin; null otherwise. The recording streams to it, so another site that
 * opened /recorder in a window of its own must not count as the editor: it gets
 * nothing, and this page then saves the takes itself as in a standalone tab.
 * Reading another origin's `location.origin` throws, which is the test.
 */
function editorOpener(): Window | null {
	if (typeof window === "undefined") return null;
	const opener = window.opener as Window | null;
	if (!opener || opener.closed) return null;
	try {
		return opener.location.origin === window.location.origin ? opener : null;
	} catch {
		return null;
	}
}

/** Post to the editor that opened this page, on this origin only. */
function postToEditor(message: unknown): void {
	editorOpener()?.postMessage(message, window.location.origin);
}

export default function RecorderPage() {
	const t = useTranslations("publicPages.recorder");
	const [enabledModes, setEnabledModes] = useState<Set<RecordingMode>>(new Set());
	const [phase, setPhase] = useState<Phase>("setup");
	const [elapsed, setElapsed] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const [sentCount, setSentCount] = useState(0);
	const [streamMetas, setStreamMetas] = useState<StreamMeta[]>([]);
	// True when we uploaded directly to the user's library (standalone/Safari
	// tab with no editor opener to stream back to).
	const [savedToLibrary, setSavedToLibrary] = useState(false);
	/** Where My Files kept a recording when it was not its usual store ("Your storage is full — saved to … instead."). */
	const [libraryNotice, setLibraryNotice] = useState<string | null>(null);
	// Opened from the guest editor: no library anywhere, so no folder picker and
	// no upload; the takes stream back to the editor and can be saved here.
	const [guest, setGuest] = useState(false);
	// Opened from the Claude artifact: guest mode with no editor to stream to.
	// The takes live only in this tab until they are saved to this computer,
	// and the artifact adds the saved files.
	const [fromArtifact, setFromArtifact] = useState(false);
	/** The finished takes, kept so "Save to this computer" can hand them over. */
	const [takes, setTakes] = useState<{ mode: RecordingMode; filename: string; blob: Blob }[]>([]);
	const [savedTakes, setSavedTakes] = useState<Set<string>>(new Set());

	const saveTakeToComputer = useCallback(async (take: { filename: string; blob: Blob }) => {
		const { saveBlobToComputer } = await import("@/packages/actioneditor-editor/services/save-to-computer");
		const how = await saveBlobToComputer(take.blob, take.filename, { ask: true });
		if (how !== "cancelled") setSavedTakes((prev) => new Set(prev).add(take.filename));
	}, []);
	// Voice-clone link: mic only, and the take has to be long enough to clone from.
	const [forClone, setForClone] = useState(false);

	const recordersRef = useRef<RecorderState[]>([]);
	const displayStreamRef = useRef<MediaStream | null>(null);
	const webcamStreamRef = useRef<MediaStream | null>(null);
	const timerRef = useRef<number | null>(null);
	const startTimeRef = useRef(0);


	const screenVideoRef = useRef<HTMLVideoElement>(null);
	const webcamVideoRef = useRef<HTMLVideoElement>(null);
	const micCanvasRef = useRef<HTMLCanvasElement>(null);
	const systemCanvasRef = useRef<HTMLCanvasElement>(null);
	const animFramesRef = useRef<number[]>([]);
	const audioCtxsRef = useRef<AudioContext[]>([]);
	// The link's signed token (from /recorder/authorize): what this page saves a take with
	// when nobody is signed in in this browser. The link itself signs nobody in.
	const recorderTokenRef = useRef<string | null>(null);
	/** Project catalogue row to write, from the signed link. Not user-pickable. */
	const projectFilingRef = useRef<ProjectFiling | null>(null);
	/**
	 * Where the bytes go: a content source and a folder inside it, chosen by the
	 * picker below. Defaults to the App Storage root, which is where every take
	 * went before this was selectable.
	 */
	const [destination, setDestination] = useState<RecorderDestination>(
		MY_FILES_DESTINATION,
	);
	// stopRecording reads this from a callback that must not be re-created on
	// every picker interaction, so the live value is mirrored into a ref.
	const destinationRef = useRef<RecorderDestination>(MY_FILES_DESTINATION);
	useEffect(() => {
		destinationRef.current = destination;
	}, [destination]);

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);

		// /recorder/authorize only sets this from signed claims, so a voice-clone
		// link can't be widened into a screen capture by editing the URL.
		const clone = params.get("purpose") === "voice-clone";
		setForClone(clone);

		setGuest(params.get("guest") === "1");
		setFromArtifact(params.get("from") === "artifact");

		const modesParam = params.get("modes");
		if (clone) {
			setEnabledModes(new Set(["mic"]));
		} else if (modesParam) {
			const parsed = modesParam.split(",").filter((m): m is RecordingMode =>
				["mic", "system", "screen", "webcam"].includes(m),
			);
			if (parsed.length > 0) setEnabledModes(new Set(parsed));
		}

		// The token saves takes to the account for the next two hours: keep it out of the
		// address (history, a copied link, a screen share). It moves into this history entry,
		// where a reload of this tab finds it again and no other page does.
		const linked = params.get("rt");
		const kept = (window.history.state as { recorderToken?: string } | null)?.recorderToken;
		const token = linked || kept || null;
		recorderTokenRef.current = token;
		if (linked) {
			const clean = new URL(window.location.href);
			clean.searchParams.delete("rt");
			window.history.replaceState({ ...window.history.state, recorderToken: linked }, "", `${clean.pathname}${clean.search}${clean.hash}`);
		}
		// Register the token for every shared browse/upload helper this page uses.
		// Without it the folder picker is empty and no take can be saved in a browser
		// where nobody is signed in.
		setApiAuthHeaders(token ? { [RECORDER_TOKEN_HEADER]: token } : {});

		const projectId = params.get("projectId");
		const folderId = params.get("folderId");
		if (projectId) {
			projectFilingRef.current = { projectId, folderId: folderId || null };
		}

		// Notify the opener we're ready
		if (editorOpener()) {
			try {
				postToEditor({ type: "recorder-ready" });
			} catch (e) {
				console.warn("[Recorder] Could not notify opener:", e);
			}
		}
	}, []);

	useEffect(() => {
		const handleBeforeUnload = () => {
			try { postToEditor({ type: "recorder-closed" }); } catch { /* ignore */ }
		};
		window.addEventListener("beforeunload", handleBeforeUnload);
		return () => window.removeEventListener("beforeunload", handleBeforeUnload);
	}, []);

	// With no editor and no upload, closing the tab loses any take not yet saved: ask first.
	const unsavedTakes = guest && takes.some((take) => !savedTakes.has(take.filename));
	useEffect(() => {
		if (!unsavedTakes || editorOpener()) return;
		const warn = (e: BeforeUnloadEvent) => {
			e.preventDefault();
			e.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [unsavedTakes]);

	const toggleMode = useCallback((mode: RecordingMode) => {
		if (forClone) return;
		setEnabledModes((prev) => {
			const next = new Set(prev);
			if (next.has(mode)) next.delete(mode);
			else next.add(mode);
			return next;
		});
	}, [forClone]);

	const cleanupAll = useCallback(() => {
		for (const rs of recordersRef.current) {
			rs.stream.getTracks().forEach((t) => t.stop());
		}
		recordersRef.current = [];
		displayStreamRef.current?.getTracks().forEach((t) => t.stop());
		displayStreamRef.current = null;
		webcamStreamRef.current = null;
		if (timerRef.current) {
			clearInterval(timerRef.current);
			timerRef.current = null;
		}
		for (const id of animFramesRef.current) cancelAnimationFrame(id);
		animFramesRef.current = [];
		for (const ctx of audioCtxsRef.current) ctx.close().catch(() => {});
		audioCtxsRef.current = [];
	}, []);

	useEffect(() => () => cleanupAll(), [cleanupAll]);

	// Assign srcObject to video previews after they mount (phase === "recording")
	useEffect(() => {
		if (phase === "recording") {
			if (screenVideoRef.current && displayStreamRef.current) {
				screenVideoRef.current.srcObject = displayStreamRef.current;
			}
			if (webcamVideoRef.current && webcamStreamRef.current) {
				webcamVideoRef.current.srcObject = webcamStreamRef.current;
			}
		}
	}, [phase]);

	const startWaveform = useCallback((stream: MediaStream, canvas: HTMLCanvasElement | null) => {
		if (!canvas) return;
		const ctx2d = canvas.getContext("2d");
		if (!ctx2d) return;
		const actx = new AudioContext();
		audioCtxsRef.current.push(actx);
		const source = actx.createMediaStreamSource(stream);
		const analyser = actx.createAnalyser();
		analyser.fftSize = 2048;
		source.connect(analyser);
		const bufLen = analyser.frequencyBinCount;
		const data = new Uint8Array(bufLen);
		const waveColor = themeColor(canvas, "--brand");
		const draw = () => {
			const id = requestAnimationFrame(draw);
			animFramesRef.current.push(id);
			analyser.getByteTimeDomainData(data);
			ctx2d.fillStyle = "rgba(0,0,0,0.15)";
			ctx2d.fillRect(0, 0, canvas.width, canvas.height);
			ctx2d.lineWidth = 2;
			ctx2d.strokeStyle = waveColor;
			ctx2d.beginPath();
			const sliceWidth = canvas.width / bufLen;
			let x = 0;
			for (let i = 0; i < bufLen; i++) {
				const v = data[i] / 128.0;
				const y = (v * canvas.height) / 2;
				if (i === 0) ctx2d.moveTo(x, y);
				else ctx2d.lineTo(x, y);
				x += sliceWidth;
			}
			ctx2d.lineTo(canvas.width, canvas.height / 2);
			ctx2d.stroke();
		};
		draw();
	}, []);

	const sendToOpener = useCallback((msg: Record<string, unknown>) => {
		try { postToEditor(msg); } catch (e) { console.warn("[Recorder] postMessage failed:", e); }
	}, []);

	/**
	 * Upload a finished recording into the chosen destination, when there's no
	 * editor opener to stream back to (standalone tab, or iOS webview → Safari).
	 *
	 * Goes through the same uploader the editor's Sources drawer uses, so the take
	 * lands in the folder the picker selected — including a HighLevel
	 * location, not only App Storage — and an over-long take is split
	 * into parts rather than rejected. Authenticates with the link's registered
	 * token, or, on a page opened with no link, as whoever is signed in here.
	 *
	 * Returns the permanent URL + provider file id on success, or null on failure.
	 * The URL can come back empty (HighLevel occasionally
	 * returns none): the recording is stored either way, so that is
	 * success with nothing to catalogue.
	 */
	const uploadToLibrary = useCallback(
		async (
			blob: Blob,
			filename: string,
			contentType: string,
		): Promise<{ url: string; sourceId: string; notice?: string } | null> => {
			const dest = destinationRef.current;
			try {
				const up = await uploadToSource({
					provider: dest.provider,
					sourceId: dest.sourceId,
					parentFolderId: dest.folderId,
					file: new File([blob], filename, { type: contentType }),
				});
				return { url: up.url ?? "", sourceId: up.fileId, ...(up.notice ? { notice: up.notice } : {}) };
			} catch (err) {
				console.warn("[Recorder] Upload failed:", err);
				return null;
			}
		},
		[],
	);

	/**
	 * Persist an uploaded recording as a project media item so it appears in the
	 * editor's Assets panel. Authenticated by the recorder token (project-scoped).
	 * Best-effort: the recording is already safe in its destination regardless.
	 */
	const persistToProject = useCallback(
		async (
			mode: RecordingMode,
			filename: string,
			contentType: string,
			url: string,
			sourceId: string,
		): Promise<void> => {
			const filing = projectFilingRef.current;
			if (!filing || !url) return;
			const { folderId } = filing;
			const mediaType = mode === "mic" || mode === "system" ? "audio" : "video";
			try {
				await fetch("/api/library/media", {
					method: "POST",
					credentials: "same-origin",
					headers: {
						"Content-Type": "application/json",
						...apiAuthHeaders(),
					},
					body: JSON.stringify({
						source: "ghl",
						source_id: sourceId || null,
						name: filename,
						media_type: mediaType,
						url,
						mime_type: contentType,
						file_size: null,
						folder_id: folderId || null,
					}),
				});
			} catch (err) {
				console.warn("[Recorder] Persist to project media failed:", err);
			}
		},
		[],
	);

	/**
	 * Report a saved take to the server, which does the parts only the signed
	 * token knows about: selecting it as a pipeline source, and marking a
	 * voice-clone reference as such so the agent can find it again.
	 */
	const reportCompletion = useCallback(
		async (
			filename: string,
			contentType: string,
			url: string,
			sourceId: string,
			sizeBytes: number,
		): Promise<void> => {
			const token = recorderTokenRef.current;
			if (!token || !url) return;
			try {
				await fetch("/api/recorder/complete", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						token,
						url,
						name: filename,
						contentType,
						fileId: sourceId || undefined,
						sizeBytes,
					}),
				});
			} catch (err) {
				// The recording is already saved; this only attaches it.
				console.warn("[Recorder] Completion report failed:", err);
			}
		},
		[],
	);

	const sendChunkToEditor = useCallback(async (streamIndex: number, blob: Blob) => {
		if (!editorOpener()) return;
		try {
			const buffer = await blob.arrayBuffer();
			postToEditor({ type: "stream-chunk", streamIndex, data: buffer });
			setStreamMetas((prev) => {
				const next = [...prev];
				if (next[streamIndex]) {
					next[streamIndex] = { ...next[streamIndex], bytesSent: next[streamIndex].bytesSent + buffer.byteLength };
				}
				return next;
			});
		} catch (err) {
			console.warn("[Recorder] Failed to send chunk:", err);
		}
	}, []);

	const startRecording = useCallback(async () => {
		if (enabledModes.size === 0) return;
		setError(null);
		setPhase("requesting");
		cleanupAll();

		const modes = Array.from(enabledModes);
		const needsDisplay = modes.includes("screen") || modes.includes("system");
		const needsMic = modes.includes("mic");
		const needsWebcam = modes.includes("webcam");

		try {
			let displayStream: MediaStream | null = null;
			if (needsDisplay) {
				displayStream = await navigator.mediaDevices.getDisplayMedia({
					video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
					audio: true,
				});
				displayStreamRef.current = displayStream;
			}

			const recorders: RecorderState[] = [];

			if (modes.includes("screen") && displayStream) {
				const screenMime = getBestVideoMime();
				const rec = new MediaRecorder(displayStream, { mimeType: screenMime });
				const chunks: Blob[] = [];
				const screenIdx = recorders.length;
				rec.ondataavailable = (e) => {
					if (e.data.size > 0) {
						chunks.push(e.data);
						sendChunkToEditor(screenIdx, e.data);
					}
				};
				recorders.push({ recorder: rec, chunks, stream: displayStream, mode: "screen" });
			}

			if (modes.includes("system") && displayStream) {
				const audioTracks = displayStream.getAudioTracks();
				if (audioTracks.length === 0) {
					throw new Error(t("errNoSystemAudio"));
				}
				const audioOnly = new MediaStream(audioTracks);
				const sysMime = getBestAudioMime();
				const rec = new MediaRecorder(audioOnly, { mimeType: sysMime });
				const chunks: Blob[] = [];
				const sysIdx = recorders.length;
				rec.ondataavailable = (e) => {
					if (e.data.size > 0) {
						chunks.push(e.data);
						sendChunkToEditor(sysIdx, e.data);
					}
				};
				recorders.push({ recorder: rec, chunks, stream: audioOnly, mode: "system" });
				startWaveform(audioOnly, systemCanvasRef.current);
			}

			if (needsMic) {
				const micStream = await navigator.mediaDevices.getUserMedia({
					audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
				});
				const micMime = getBestAudioMime();
				const rec = new MediaRecorder(micStream, { mimeType: micMime });
				const chunks: Blob[] = [];
				const micIdx = recorders.length;
				rec.ondataavailable = (e) => {
					if (e.data.size > 0) {
						chunks.push(e.data);
						sendChunkToEditor(micIdx, e.data);
					}
				};
				recorders.push({ recorder: rec, chunks, stream: micStream, mode: "mic" });
				startWaveform(micStream, micCanvasRef.current);
			}

			if (needsWebcam) {
				const webcamStream = await navigator.mediaDevices.getUserMedia({
					video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
					audio: { echoCancellation: true, noiseSuppression: true },
				});
				const wcMime = getBestVideoMime();
				const rec = new MediaRecorder(webcamStream, { mimeType: wcMime });
				const chunks: Blob[] = [];
				const wcIdx = recorders.length;
				rec.ondataavailable = (e) => {
					if (e.data.size > 0) {
						chunks.push(e.data);
						sendChunkToEditor(wcIdx, e.data);
					}
				};
				recorders.push({ recorder: rec, chunks, stream: webcamStream, mode: "webcam" });
				webcamStreamRef.current = webcamStream;
			}

			if (recorders.length === 0) {
				throw new Error(t("errNoSources"));
			}

			recordersRef.current = recorders;

			if (displayStream) {
				const primaryVideoTrack = displayStream.getVideoTracks()[0];
				if (primaryVideoTrack) {
					primaryVideoTrack.onended = () => stopRecording();
				}
			}

			// Send stream-init to the editor before starting
			const ts = Date.now();
			const initMetas: StreamMeta[] = recorders.map((rs) => {
				const mimeType = rs.mode === "mic" || rs.mode === "system" ? getBestAudioMime() : getBestVideoMime();
				const ext = getExtFromMime(mimeType);
				return { mode: rs.mode, filename: `${MODE_META[rs.mode].filePrefix}-${ts}.${ext}`, mimeType, bytesSent: 0 };
			});
			setStreamMetas(initMetas);
			// The destination rides along with stream-init: in the popup case the
			// editor does the uploading, so it has to file the take where this page
			// says rather than wherever the editor was last pointed.
			const dest = destinationRef.current;
			sendToOpener({
				type: "stream-init",
				destination: {
					provider: dest.provider,
					sourceId: dest.sourceId,
					folderId: dest.folderId,
				},
				streams: initMetas.map((m) => ({ mode: m.mode, filename: m.filename, mimeType: m.mimeType })),
			});

			for (const rs of recorders) rs.recorder.start(1000);

			startTimeRef.current = Date.now();
			setPhase("recording");
			timerRef.current = window.setInterval(() => {
				setElapsed(Date.now() - startTimeRef.current);
			}, 100);
		} catch (err) {
			console.error("[Recorder] Failed to start:", err);
			setError(err instanceof Error ? err.message : t("errStartFailed"));
			setPhase("error");
			cleanupAll();
		}
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [enabledModes, cleanupAll, startWaveform, sendChunkToEditor, t]);

	const stopRecording = useCallback(async () => {
		if (phase !== "recording") return;
		// A clone built from four seconds of speech sounds like nobody. Refuse the
		// short take here, where the user can just keep talking.
		if (forClone && Date.now() - startTimeRef.current < MIN_CLONE_TAKE_MS) return;
		setPhase("sending");

		const stopPromises = recordersRef.current.map(
			(rs) =>
				new Promise<void>((resolve) => {
					if (rs.recorder.state === "inactive") {
						resolve();
						return;
					}
					rs.recorder.onstop = () => resolve();
					rs.recorder.stop();
				}),
		);

		await Promise.all(stopPromises);

		if (timerRef.current) {
			clearInterval(timerRef.current);
			timerRef.current = null;
		}

		// Capture finished recordings BEFORE clearing refs — needed if we have to
		// upload them ourselves (no opener), and for "Save to this computer".
		const finished = recordersRef.current.map((rs) => ({ mode: rs.mode, chunks: rs.chunks }));
		const newTakes = finished.flatMap((f, i) => {
			const meta = streamMetas[i];
			if (!meta) return [];
			const baseMime = meta.mimeType.split(";")[0].trim();
			const blob = new Blob(f.chunks, { type: baseMime });
			return blob.size < 100 ? [] : [{ mode: f.mode, filename: meta.filename, blob }];
		});
		// A guest's takes exist only in this tab until saved, so Record Again keeps the earlier ones.
		if (guest && !editorOpener()) {
			setTakes((prev) => [...prev, ...newTakes]);
		} else {
			setTakes(newTakes);
			setSavedTakes(new Set());
		}

		// Cleanup streams
		for (const rs of recordersRef.current) {
			rs.stream.getTracks().forEach((t) => t.stop());
		}
		displayStreamRef.current?.getTracks().forEach((t) => t.stop());
		displayStreamRef.current = null;
		recordersRef.current = [];
		for (const id of animFramesRef.current) cancelAnimationFrame(id);
		animFramesRef.current = [];
		for (const ctx of audioCtxsRef.current) ctx.close().catch(() => {});
		audioCtxsRef.current = [];

		if (editorOpener()) {
			// Streamed live to the editor — just signal completion.
			sendToOpener({ type: "stream-done" });
			setSentCount(streamMetas.length);
			setPhase("done");
		} else if (guest) {
			// No editor to stream to and no library: the takes are saved from here.
			setSentCount(finished.length);
			setPhase("done");
		} else {
			// Standalone tab (iOS webview → Safari): no opener to stream to, so
			// upload each recording directly to the user's library.
			let ok = 0;
			for (let i = 0; i < finished.length; i++) {
				const meta = streamMetas[i];
				if (!meta) continue;
				const baseMime = meta.mimeType.split(";")[0].trim();
				const blob = new Blob(finished[i].chunks, { type: baseMime });
				if (blob.size < 100) continue;
				const uploaded = await uploadToLibrary(blob, meta.filename, baseMime);
				if (uploaded?.notice) setLibraryNotice(uploaded.notice);
				if (uploaded) {
					ok += 1;
					// Also surface it in the editor's Assets panel for this project.
					await persistToProject(
						finished[i].mode,
						meta.filename,
						baseMime,
						uploaded.url,
						uploaded.sourceId,
					);
					await reportCompletion(
						meta.filename,
						baseMime,
						uploaded.url,
						uploaded.sourceId,
						blob.size,
					);
				}
			}
			if (ok > 0) {
				setSentCount(ok);
				setSavedToLibrary(true);
				setPhase("done");
			} else {
				setError(t("errLibrary"));
				setPhase("error");
			}
		}

		setElapsed(0);
	}, [
		phase,
		forClone,
		guest,
		streamMetas,
		sendToOpener,
		uploadToLibrary,
		persistToProject,
		reportCompletion,
		t,
	]);

	const cancelRecording = useCallback(() => {
		cleanupAll();
		setPhase("setup");
		setElapsed(0);
		setError(null);
	}, [cleanupAll]);

	const activeVideoCount = (enabledModes.has("screen") ? 1 : 0) + (enabledModes.has("webcam") ? 1 : 0);
	const activeAudioCount = (enabledModes.has("mic") ? 1 : 0) + (enabledModes.has("system") ? 1 : 0);

	return (
		<div className="min-h-screen bg-gray-1 text-gray-12 flex flex-col">
			{/* Header */}
			<div className="flex items-center justify-between px-4 py-3 border-b border-gray-a6 bg-gray-2">
				<div className="flex items-center gap-2">
					<div className="w-3 h-3 bg-red-9 rounded-full animate-pulse" style={{ animationPlayState: phase === "recording" ? "running" : "paused", opacity: phase === "recording" ? 1 : 0.3 }} />
					<h1 className="text-2 font-semibold">{t("title")}</h1>
				</div>
				{phase === "recording" && (
					<div className="flex items-center gap-2 px-3 py-1 bg-red-9/20 rounded-full border border-red-8/40">
						<div className="w-2 h-2 bg-red-9 rounded-full animate-pulse" />
						<span className="text-1 font-mono text-red-11">{formatDuration(elapsed)}</span>
					</div>
				)}
			</div>

			{/* Mode toggles */}
			{(phase === "setup" || phase === "error") && (
				<div className="p-4 space-y-3">
					{forClone ? (
						<div className="space-y-1">
							<p className="text-1 text-gray-11">{t("cloneHeading")}</p>
							<p className="text-11px text-gray-11">
								{t("cloneHint", { seconds: Math.round(MIN_CLONE_TAKE_MS / 1000) })}
							</p>
						</div>
					) : (
						<p className="text-1 text-gray-11">{t("selectSources")}</p>
					)}
					<div className="grid grid-cols-2 gap-2">
						{(Object.entries(MODE_META) as [RecordingMode, typeof MODE_META.mic][]).map(([mode, meta]) => {
							const active = enabledModes.has(mode);
							if (forClone && mode !== "mic") return null;
							return (
								<button
									key={mode}
									onClick={() => toggleMode(mode)}
									className={`flex items-center gap-3 px-3 py-3 rounded-lg border transition-all text-left ${
										active
											? "bg-red-9/15 border-red-8/50 text-white"
											: "bg-gray-a2 border-gray-a6 text-gray-11 hover:border-gray-a7 hover:text-gray-11"
									}`}
								>
									<span className="text-4">{meta.icon}</span>
									<div>
										<div className="text-1 font-medium">{t(meta.labelKey)}</div>
										<div className="text-10px opacity-60">{active ? t("enabled") : t("disabled")}</div>
									</div>
									<div className={`ml-auto w-4 h-4 rounded border-2 flex items-center justify-center transition-colors ${
										active ? "bg-red-9 border-red-8" : "border-gray-a7"
									}`}>
										{active && (
											<svg width="10" height="8" viewBox="0 0 10 8" fill="none">
												<path d="M1 4L3.5 6.5L9 1" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
											</svg>
										)}
									</div>
								</button>
							);
						})}
					</div>

					{/* Voice-clone samples are consumed by the clone job rather than
					    filed as media, so the picker would be a no-op there. */}
					{!forClone && !guest && (
						<DestinationPicker value={destination} onChange={setDestination} />
					)}
					{guest && (
						<p className="text-10px text-gray-11">{fromArtifact ? t("artifactHint") : t("guestHint")}</p>
					)}

					{/* An upload that failed still leaves the takes here to save, and a guest's earlier takes stay listed on Record Again. */}
					{(phase === "error" || guest) && !forClone && takes.length > 0 && (
						<TakesToSave takes={takes} saved={savedTakes} onSave={saveTakeToComputer} />
					)}

					{error && (
						<div className="p-3 bg-red-9/10 border border-red-8/30 rounded-lg">
							<p className="text-1 text-red-11">{error}</p>
						</div>
					)}

					<button
						onClick={startRecording}
						disabled={enabledModes.size === 0}
						className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-red-9 hover:bg-red-10 disabled:bg-gray-a3 disabled:text-gray-10 text-white font-semibold rounded-lg transition-colors text-2"
					>
						<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><circle cx="6" cy="6" r="6" /></svg>
						{enabledModes.size > 0
							? t("startRecordingCount", { count: enabledModes.size })
							: t("startRecording")}
					</button>
				</div>
			)}

			{/* Requesting */}
			{phase === "requesting" && (
				<div className="flex-1 flex items-center justify-center p-4">
					<div className="text-center space-y-3">
						<div className="w-8 h-8 border-2 border-gray-a7 border-t-gray-12 rounded-full animate-spin mx-auto" />
						<p className="text-1 text-gray-11">{t("requesting")}</p>
						<p className="text-10px text-gray-11">{t("grantPermissions")}</p>
					</div>
				</div>
			)}

			{/* Preview area during recording */}
			{phase === "recording" && (
				<div className="flex-1 p-3 space-y-2 overflow-auto">
					{/* Video previews */}
					{(activeVideoCount > 0 || activeAudioCount > 0) && (
						<div className={`grid gap-2 ${
							activeVideoCount + activeAudioCount > 2 ? "grid-cols-2" :
							activeVideoCount + activeAudioCount === 2 ? "grid-cols-2" : "grid-cols-1"
						}`}>
							{enabledModes.has("screen") && (
								<div className="relative rounded-lg overflow-hidden bg-black border border-gray-a6">
									<video ref={screenVideoRef} autoPlay muted playsInline className="w-full aspect-video object-contain" />
									<div className="absolute bottom-1 left-1 px-1.5 py-0.5 bg-black/70 rounded text-9px text-white/70">{t("modeScreen")}</div>
								</div>
							)}
							{enabledModes.has("webcam") && (
								<div className="relative rounded-lg overflow-hidden bg-black border border-gray-a6">
									<video ref={webcamVideoRef} autoPlay muted playsInline className="w-full aspect-video object-contain" />
									<div className="absolute bottom-1 left-1 px-1.5 py-0.5 bg-black/70 rounded text-9px text-white/70">{t("modeWebcam")}</div>
								</div>
							)}
							{enabledModes.has("mic") && (
								<div className="relative rounded-lg overflow-hidden bg-black border border-gray-a6 h-16">
									<canvas ref={micCanvasRef} width={300} height={64} className="w-full h-full" />
									<div className="absolute bottom-1 left-1 px-1.5 py-0.5 bg-black/70 rounded text-9px text-white/70">{t("previewMic")}</div>
								</div>
							)}
							{enabledModes.has("system") && (
								<div className="relative rounded-lg overflow-hidden bg-black border border-gray-a6 h-16">
									<canvas ref={systemCanvasRef} width={300} height={64} className="w-full h-full" />
									<div className="absolute bottom-1 left-1 px-1.5 py-0.5 bg-black/70 rounded text-9px text-white/70">{t("modeSystem")}</div>
								</div>
							)}
						</div>
					)}

					{/* Controls */}
					<div className="flex gap-2 pt-1">
						<button
							onClick={stopRecording}
							disabled={forClone && elapsed < MIN_CLONE_TAKE_MS}
							className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-red-9 hover:bg-red-10 disabled:bg-gray-a3 disabled:text-gray-10 text-white rounded-lg transition-colors text-2 font-medium"
						>
							<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect x="1" y="1" width="10" height="10" rx="1" /></svg>
							{forClone && elapsed < MIN_CLONE_TAKE_MS
								? t("keepTalking", { seconds: Math.ceil((MIN_CLONE_TAKE_MS - elapsed) / 1000) })
								: t("stopRecording")}
						</button>
						<button
							onClick={cancelRecording}
							className="px-3 py-2.5 bg-gray-a3 hover:bg-gray-a4 text-gray-11 rounded-lg transition-colors text-2"
							title={t("cancel")}
							aria-label={t("cancel")}
						>
							✕
						</button>
					</div>
				</div>
			)}

			{/* Sending / Finalizing */}
			{phase === "sending" && (
				<div className="flex-1 flex items-center justify-center p-4">
					<div className="text-center space-y-4 max-w-xs">
						<div className="w-8 h-8 border-2 border-gray-a7 border-t-gray-12 rounded-full animate-spin mx-auto" />
						<p className="text-2 font-medium text-gray-12">{t("finalizing")}</p>
						<div className="space-y-2">
							{streamMetas.map((m, i) => (
								<div key={i} className="flex items-center gap-2 text-1 text-gray-11">
									<span>{MODE_META[m.mode].icon}</span>
									<span className="flex-1 text-left">{t(MODE_META[m.mode].labelKey)}</span>
									<span className="font-mono text-gray-11">{(m.bytesSent / 1024).toFixed(0)} KB</span>
								</div>
							))}
						</div>
						<div className="flex items-center gap-2 px-3 py-2 bg-yellow-9/10 border border-yellow-8/30 rounded-lg">
							<span className="text-yellow-11 text-2">⚠️</span>
							<p className="text-10px text-yellow-11">
								{editorOpener() ? t("doNotCloseEditor") : t("doNotCloseLibrary")}
							</p>
						</div>
					</div>
				</div>
			)}

			{/* Done */}
			{phase === "done" && (
				<div className="flex-1 flex items-center justify-center p-4">
					<div className="text-center space-y-4">
						<div className="w-12 h-12 rounded-full bg-green-9/20 flex items-center justify-center mx-auto">
							<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" style={{ color: "var(--brand)" }} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
						</div>
						<div>
							<p className="text-2 font-medium text-green-11">
								{savedToLibrary ? t("savedToLibrary") : guest && !editorOpener() ? t("recordingFinished") : t("sentToEditor")}
							</p>
							<p className="text-1 text-gray-11 mt-1">
								{forClone
									? t("cloneSaved")
									: guest && !editorOpener()
										? null
										: savedToLibrary
										? t("savedCount", { count: sentCount, destination: destinationLabel(destination) })
										: t("sentCount", { count: sentCount })}
							</p>
							{savedToLibrary && libraryNotice ? (
								<p role="status" className="text-1 text-amber-11 mt-1">
									{libraryNotice}
								</p>
							) : null}
						</div>
						{!forClone && takes.length > 0 && <TakesToSave takes={takes} saved={savedTakes} onSave={saveTakeToComputer} />}
						{fromArtifact && takes.length > 0 && (
							<p data-artifact-next className="text-10px text-gray-11">{t("artifactNext")}</p>
						)}
						<div className="flex gap-2">
							<button
								onClick={() => { setPhase("setup"); setError(null); setSentCount(0); setLibraryNotice(null); }}
								className="flex-1 px-4 py-2 bg-gray-a3 hover:bg-gray-a4 text-gray-12 rounded-lg transition-colors text-1 font-medium"
							>
								{t("recordAgain")}
							</button>
							<button
								onClick={() => window.close()}
								className="flex-1 px-4 py-2 bg-red-9 hover:bg-red-10 text-white rounded-lg transition-colors text-1 font-medium"
							>
								{t("closeWindow")}
							</button>
						</div>
					</div>
				</div>
			)}

			{/* Footer */}
			<div className="px-4 py-2 border-t border-gray-a6 bg-gray-2">
				<p className="text-10px text-gray-11 text-center">
					{enabledModes.size > 0
						? `${t("footerSelected", { count: enabledModes.size })}${
								forClone
									? ""
									: t("footerSaving", {
											destination: guest ? t("thisComputer") : destinationLabel(destination),
										})
							}`
						: t("footerEmpty")}
				</p>
			</div>
		</div>
	);
}
