/**
 * A queued clip-ideas job run on this page, with the same steps as the
 * server's run (lib/clip/ideas-run.ts): the page asks its own model (or the
 * job's own-key pass) for every prompt, and our server only reads and saves
 * through `/api/clip-ideas/job`, checked against the job.
 *
 * The pieces that already ran in the tab are reused: the cards runner
 * (lib/cards/tab-run.ts) and the links rebuild with the page typing the pairs.
 * A scene timeline the scorer wants is read here with the page's own
 * `media_understand` handler.
 *
 * A file with no speech is planned from its scenes (read here when none are
 * stored). Returns null when the file is not transcribed yet and has no video
 * to read: the caller's own path says so. Browser only.
 */

import { runAccountCards } from "@/lib/cards/tab-run";
import type { Card } from "@/lib/cards/types";
import { type ClipIdeasMix, type ClipIdeasPort, type ClipIdeasSource, type ClipSignals, runClipIdeasOnTranscript, runSpeechlessClipIdeas } from "@/lib/clip/ideas-run";
import type { TypedPair } from "@/lib/clip/links/store";
import type { ClipLink } from "@/lib/clip/links/types";
import { askRunModelStructured, typeClipLinkPairs } from "@/lib/clip/segment-detection-llm";
import { isOwnMachineLanguageJob } from "@/lib/fleet/own-machine-language";
import { SPAN_TIMELINE_ARG, SPAN_TIMELINE_WAIT_MAX_MS, VISION_GAVE_UP_ARG } from "@/lib/fleet/vision-wait";
import { hasWorkflowMachineArg } from "@/lib/fleet/workflow-stamp";
import { asExtra } from "@/lib/llm/own-keys/job-key";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import { onlyWhatIsAsked } from "@/lib/llm/workflow-writer";
import { clipSourceGate, normalizeVisionFrames, type VisionFrame } from "@/lib/vision/clip-fallback";
import { stillsTakeMinutesHere } from "./browser-understand";

type Start = {
	source: ClipIdeasSource;
	mix: ClipIdeasMix;
	signals: ClipSignals;
	timelineFile: { provider: string; fileId: string; name?: string } | null;
};

async function jobCall<T>(jobId: string, action: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
	const res = await fetch("/api/clip-ideas/job", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jobId, action, ...body }),
		signal,
	});
	const json = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(json.error || `Clip ideas could not ${action === "start" ? "start" : "save"} (${res.status})`);
	return json;
}

async function rebuildLinks(file: { provider: string; fileId: string; sourceId?: string }, typed?: ClipLink[]) {
	const res = await fetch("/api/clip-links/rebuild", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...file, ...(typed ? { typed } : {}) }),
	});
	if (!res.ok) return null;
	return (await res.json().catch(() => null)) as { links?: number; pairs?: TypedPair[] } | null;
}

export async function runClipIdeasJobInBrowser(
	jobId: string,
	args: Record<string, unknown>,
	opts: {
		signal?: AbortSignal;
		/** The page's own scene timeline (its media_understand handler), or none. It stops when `signal` aborts. */
		sceneTimeline?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
		/** The style line from a list kept in this browser, when the job's list is one. */
		steerLine?: () => Promise<string>;
		/** Told at each step of the run, so the job's line moves while a slow machine works. */
		onProgress?: (p: { phase?: string; message?: string; progress?: number }) => void;
	} = {},
): Promise<Record<string, unknown> | null> {
	const say = (phase: string, message: string, progress: number) => opts.onProgress?.({ phase, message, progress });
	const provider = String(args.provider ?? "");
	const fileId = String(args.fileId ?? "");
	const sourceId = typeof args.sourceId === "string" && args.sourceId ? args.sourceId : undefined;
	const start = await jobCall<Start>(jobId, "start", {}, opts.signal);
	const { source } = start;
	const gate = clipSourceGate({
		status: source.status,
		text: source.text,
		wordCount: source.words.length,
		visionFrameCount: normalizeVisionFrames(source.vision).length,
	});
	// A HighLevel workflow runs with nobody at a computer: its file must already be transcribed. Reading
	// scenes instead is work a workflow never waits on.
	const workflow = hasWorkflowKeyArg(args) || hasWorkflowMachineArg(args);
	if (gate === "missing" && workflow) {
		throw new Error("This file has no completed transcript yet. Transcribe it in Action Editor first, then run this step again.");
	}
	const videoUrl = String(args.sourceVideoUrl ?? args.videoUrl ?? "").trim();
	const speechless = gate === "vision" || (gate === "missing" && !!videoUrl);
	if (!speechless && (gate !== "use" || source.words.length === 0)) return null;

	const mix: ClipIdeasMix = { ...start.mix };
	if (!mix.steerHint && opts.steerLine) {
		const line = await opts.steerLine().catch(() => "");
		if (line) mix.steerHint = line;
	}
	const file = { provider, fileId, ...(sourceId ? { sourceId } : {}) };
	// With no key of theirs, and no graphics card on their own machine, its processor writes every answer.
	const slowModel = isOwnMachineLanguageJob("clip_generate_ideas", args) && (await stillsTakeMinutesHere().catch(() => false));
	// The cards are read twice: before the ideas, and once more after they are saved.
	let saved = false;

	const port: ClipIdeasPort = {
		// A slow machine spends minutes on each of these.
		onFinding: (at) => {
			if (at.phase === "analyzing" && at.total > 0) {
				say("ideas", `Finding clip ideas: part ${at.done + 1} of ${at.total}…`, 35 + Math.round((at.done / at.total) * 20));
			} else if (at.phase === "scoring" && at.clip) {
				say("scoring", `Scoring idea ${at.clip.n} of ${at.clip.total}…`, 60 + Math.round((at.clip.n / at.clip.total) * 15));
			} else if (at.phase === "quality" && at.clip) {
				say("checking", `Checking idea ${at.clip.n} of ${at.clip.total}…`, 80);
			}
		},
		timelineFrames: async (timelineJobId) => {
			const out = await jobCall<{ frames?: VisionFrame[]; running?: boolean }>(jobId, "timeline", { timelineJobId }, opts.signal);
			if (out.running) throw new Error("The scene timeline is still running.");
			return normalizeVisionFrames(out.frames);
		},
		saveFrames: async (frames) => {
			await jobCall(jobId, "save-frames", { frames }, opts.signal);
		},
		spanTimeline: async (times) => {
			if (!opts.sceneTimeline) return undefined;
			// Most of the stills would not be read inside the wait below, with the writing standing still
			// meanwhile, so the ideas are scored on the words now. A file with no speech is still read
			// whole (fileTimeline): its ideas come from the scenes.
			if (await stillsTakeMinutesHere().catch(() => false)) return undefined;
			// Scoring works without these frames, so the page waits for them no longer than the
			// server's run does (SPAN_TIMELINE_WAIT_MAX_MS), then stops the timeline. A CPU Space
			// reading an 85 MB file's stills sat here with the ideas unsaved.
			say("scenes", "Looking at the scenes in each idea…", 55);
			const stop = new AbortController();
			const timer = setTimeout(() => stop.abort(new Error("span timeline took too long")), SPAN_TIMELINE_WAIT_MAX_MS);
			const onAbort = () => stop.abort(opts.signal?.reason);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const timeline = opts.sceneTimeline(
					{
						mode: "describe",
						clipTimeline: true,
						videoUrl,
						times,
						keepImages: false,
						...(start.timelineFile ? { file: start.timelineFile } : {}),
						[SPAN_TIMELINE_ARG]: true,
					},
					stop.signal,
				);
				const stopped = new Promise<never>((_, reject) => {
					stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
				});
				const out = (await Promise.race([timeline, stopped])) as { frames?: unknown; result?: { frames?: unknown } } | null;
				return normalizeVisionFrames(out?.frames ?? out?.result?.frames ?? out);
			} catch (err) {
				if (opts.signal?.aborted) throw err;
				console.warn("[clip ideas] span timeline skipped", err);
				return undefined;
			} finally {
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				say("scoring", "Scoring the ideas…", 75);
			}
		},
		readSignals: async () => start.signals,
		labelCards: async () => {
			if (saved) say("cards", "Updating the file's topics…", 97);
			else say("cards", "Sorting what is said into topics…", 20);
			await runAccountCards(file, askRunModelStructured, { signal: opts.signal });
			const q = new URLSearchParams({ provider, fileId, links: "1" });
			if (sourceId) q.set("sourceId", sourceId);
			const res = await fetch(`/api/cards?${q}`, { credentials: "include" });
			if (!res.ok) throw new Error(`Couldn't read the cards (${res.status})`);
			const json = (await res.json()) as { cards?: Card[]; links?: ClipLink[] };
			const cards = (json.cards ?? []).map((c) => ({ ...c, signposts: Array.isArray(c.signposts) ? c.signposts : [] }));
			if (!saved) say("ideas", "Finding clip ideas…", 35);
			return { cards, links: json.links ?? [] };
		},
		saveAnalysis: async (tagged, frames) => {
			say("saving", "Saving the ideas…", 88);
			await jobCall(jobId, "save", { ideas: tagged, ...(frames ? { frames } : {}) }, opts.signal);
			saved = true;
		},
		fileTimeline: async (times) => {
			if (!opts.sceneTimeline) throw new Error("This page cannot read the file's scenes.");
			say("scenes", "Reading the file's scenes…", 25);
			const out = (await opts.sceneTimeline({
				mode: "describe",
				clipTimeline: true,
				videoUrl,
				...(times ? { times } : {}),
				keepImages: false,
				...(start.timelineFile ? { file: start.timelineFile } : {}),
			})) as { frames?: unknown; result?: { frames?: unknown } } | null;
			say("ideas", "Planning clips from the scenes…", 60);
			return normalizeVisionFrames(out?.frames ?? out?.result?.frames ?? out);
		},
		rebuildLinks: async () => {
			say("links", "Linking related moments…", 93);
			// Links are an extra: a failure here never fails the run.
			try {
				const first = await rebuildLinks(file);
				const pairs = first?.pairs ?? [];
				// A slow model is not asked how each pair relates: the links are there without it. Nor is
				// anything once the ideas are saved in a workflow's run that pays for each question, or has no key.
				if (pairs.length === 0 || slowModel || onlyWhatIsAsked("clipping", workflow)) return { links: first?.links ?? 0 };
				const typed = await asExtra("clipping", () => typeClipLinkPairs(pairs));
				const second = typed.length > 0 ? await rebuildLinks(file, typed) : null;
				return { links: second?.links ?? first?.links ?? 0 };
			} catch (err) {
				console.warn("[clip ideas] links skipped", err);
				return { links: 0 };
			}
		},
	};

	const waited = typeof args.__visionWait === "string" ? args.__visionWait : null;
	say("ideas", speechless ? "Reading the file…" : "Finding clip ideas…", 15);
	if (speechless) {
		return runSpeechlessClipIdeas({ args, source, mix, port, workflow, waited, videoUrl });
	}
	return runClipIdeasOnTranscript({
		args,
		source,
		mix,
		port,
		workflow,
		waited,
		gaveUp: typeof args[VISION_GAVE_UP_ARG] === "string" ? (args[VISION_GAVE_UP_ARG] as string) : null,
		videoUrl,
		slowModel,
	});
}
