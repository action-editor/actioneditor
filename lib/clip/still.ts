/**
 * A still of a finished video: one of its own frames, kept beside it, with its address on the video's row
 * (`pipeline_queue.still_url`). An email cannot play a video, and a plan page shows one before it plays
 * (lib/pages/plan-pipeline.ts). A browser takes it: the one that just made the video, or the owner's own
 * when their list of videos shows one without. Whatever made the video waits a moment for its still, since a
 * machine's page is closed once its work is done; nothing fails without one.
 */
import { personCanAnswerHere } from "@/lib/llm/own-keys/page";
import { postKindOf } from "@/lib/posting/post-kind";
import { uploadToAppStorage } from "@/lib/storage/app-upload";

const LONG_SIDE = 960;
/** Where in the video to look: the first of these that is not one flat colour. */
const PLACES = [0.2, 0.5, 0.05];
/** How many a list asks for each time the page is opened, newest first: each reads a part of a video. */
const A_VISIT = 12;
const PAUSE_MS = 2_000;

const happens = (video: HTMLVideoElement, event: "loadeddata" | "seeked", ms: number): Promise<void> =>
	new Promise((resolve, reject) => {
		const signal = AbortSignal.timeout(ms);
		video.addEventListener(event, () => resolve(), { once: true, signal });
		video.addEventListener("error", () => reject(new Error("the video could not be read")), { once: true, signal });
		signal.addEventListener("abort", () => reject(new Error("the video took too long")), { once: true });
	});

/** One flat colour, such as the black many videos open with. */
function isFlat(canvas: HTMLCanvasElement): boolean {
	const small = Object.assign(document.createElement("canvas"), { width: 16, height: 16 }).getContext("2d");
	if (!small) return false;
	small.drawImage(canvas, 0, 0, 16, 16);
	const light: number[] = [];
	const { data } = small.getImageData(0, 0, 16, 16);
	for (let i = 0; i < data.length; i += 4) light.push(0.3 * data[i] + 0.6 * data[i + 1] + 0.1 * data[i + 2]);
	return Math.max(...light) - Math.min(...light) < 16;
}

/** A frame of a video as a small JPEG; null when this browser cannot draw it. */
export async function frameOf(videoUrl: string): Promise<Blob | null> {
	const video = Object.assign(document.createElement("video"), { crossOrigin: "anonymous", muted: true, playsInline: true, preload: "auto" });
	try {
		video.src = videoUrl;
		await happens(video, "loadeddata", 15_000);
		const scale = Math.min(1, LONG_SIDE / Math.max(video.videoWidth, video.videoHeight));
		const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(video.videoWidth * scale), height: Math.round(video.videoHeight * scale) });
		const at = canvas.getContext("2d");
		if (!at || !canvas.width || !canvas.height) return null;
		for (const place of PLACES) {
			video.currentTime = Number.isFinite(video.duration) ? place * video.duration : 0;
			await happens(video, "seeked", 10_000);
			at.drawImage(video, 0, 0, canvas.width, canvas.height);
			if (!isFlat(canvas)) break;
		}
		return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
	} finally {
		video.removeAttribute("src");
		video.load();
	}
}

/** The videos a still was taken of, or tried, since the page was opened. */
const seen = new Set<string>();
let line: Promise<void> = Promise.resolve();

/** Takes a still of the video on a row of the review queue and keeps it. Never throws. */
export async function keepStill(id: string | undefined, videoUrl: string): Promise<void> {
	if (typeof document === "undefined" || !id || !/^https?:\/\//i.test(videoUrl)) return;
	seen.add(id + videoUrl);
	try {
		const blob = await frameOf(videoUrl);
		// `made`: into the folder the video went to.
		const kept = blob && (await uploadToAppStorage({ blob, filename: `still-${id}.jpg`, contentType: "image/jpeg", kind: "thumbnail", made: true }));
		if (!kept?.url) return;
		const res = await fetch("/api/pipeline-queue", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ id, stillUrl: kept.url, stillOf: videoUrl }),
		});
		if (!res.ok) throw new Error(`it was not kept (${res.status})`);
	} catch (err) {
		console.warn("[still]", err instanceof Error ? err.message : err);
	}
}

/** The same for the person's own videos in an open list that have none yet, one after another. */
export function keepStills(rows: ReadonlyArray<{ id: string; trimmed_video_url?: string | null; still_url?: string | null; social_meta?: unknown }>): void {
	if (!personCanAnswerHere()) return;
	for (const row of rows) {
		const url = row.trimmed_video_url;
		if (!url || row.still_url || seen.has(row.id + url) || postKindOf(row) !== "video") continue;
		if (seen.size >= A_VISIT) return;
		seen.add(row.id + url);
		line = line.then(() => new Promise<void>((go) => setTimeout(go, PAUSE_MS))).then(() => keepStill(row.id, url));
	}
}
