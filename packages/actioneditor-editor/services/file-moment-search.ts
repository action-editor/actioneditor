/**
 * Search inside one cloud file: its transcript and a vision job through
 * /api/source-vision/search, and beside them what media search holds on the
 * file (captions, text on screen, objects, tags) in one request to
 * /api/media/search. Words and moments show once both are in; the looks-like
 * hits join when the vision job is done. The Sources tab's search box and the
 * previewer's both run this.
 */

import type { MatchSource, MomentHit } from "@/lib/media/search/types";
import { withoutNearby } from "../editor/MomentList";

/**
 * One hit in a file's own search: words said (its transcript), a looks-like
 * window (the vision job), or a moment media search fused from captions,
 * on-screen text, objects and tags.
 */
export interface FileSearchHit {
	t0: number;
	t1: number;
	text?: string;
	kind: "spoken" | "vision" | "moment";
	/** The matchers behind a moment, strongest first. */
	matchedOn?: MatchSource[];
	/** The matcher behind a hit found in this browser. */
	source?: MatchSource;
	/** How strong the matcher found it, when it says. */
	score?: number;
	/** A matcher that covers most of the file, as one hit. */
	standing?: boolean;
	/** On a standing hit: 0..1 of the file that matched. */
	coverage?: number;
}

/**
 * Below this a look-alike window is not a match. The windows are CLIP, whose
 * scores sit in a narrow band: on three ad clips, 2026-11-14, sentences the
 * footage does not show ("a crane lifting a house", "a truck on a road")
 * topped out at 0.230 and ones it does show at 0.26 to 0.27, the same floor
 * local files use (CLIP_MIN_SCORE in local-vision.ts). The ranking always
 * returns 20 windows, so without a floor every search would list twenty
 * ranges. (0.2 until 2026-11-14, measured on the retired box model.)
 */
export const VISUAL_MIN_SCORE = 0.23;

/** The look-alike windows worth listing. A hit with no score is kept: nothing says it is weak. */
export function visualFileHits(raw: unknown): FileSearchHit[] {
	if (!Array.isArray(raw)) return [];
	const out: FileSearchHit[] = [];
	for (const hit of raw as Array<{ t0?: number; t1?: number; score?: number }>) {
		const scored = typeof hit.score === "number";
		if (scored && (hit.score as number) < VISUAL_MIN_SCORE) continue;
		out.push({
			t0: Number(hit.t0) || 0,
			t1: Number(hit.t1) || 0,
			text: scored ? `visual ${(hit.score as number).toFixed(2)}` : "visual",
			kind: "vision",
			...(scored ? { score: hit.score } : {}),
		});
	}
	return out;
}

/** Look-alike scores this close together do not tell one window from another. */
const FLAT_LOOK_ALIKE_SPREAD = 0.02;
/** One or two windows are places, not a ranking with nothing to separate. */
const FLAT_LOOK_ALIKE_MIN = 3;

/**
 * When captions, text or tags already say the file is mostly this, look-alike
 * windows that all score the same are just its stills: the ranking has to return
 * something. They join that one row. Windows that stand out, or a file with no
 * such row, keep their own.
 */
export function absorbFlatLookAlikes(hits: readonly FileSearchHit[]): FileSearchHit[] {
	const standing = hits.find((hit) => hit.standing);
	const visual = hits.filter((hit) => hit.kind === "vision");
	if (!standing || visual.length < FLAT_LOOK_ALIKE_MIN) return [...hits];
	const scores = visual.map((hit) => hit.score ?? 0);
	if (Math.max(...scores) - Math.min(...scores) > FLAT_LOOK_ALIKE_SPREAD) return [...hits];
	return hits
		.filter((hit) => hit.kind !== "vision")
		.map((hit) =>
			hit === standing ? { ...hit, matchedOn: [...new Set<MatchSource>([...(hit.matchedOn ?? []), "visual"])] } : hit,
		);
}

/** Said here as the query was typed, as strong as a word in the transcript gets. */
const SPOKEN_SCORE = 1;
/** Said here, but only one word of what was typed. */
const SPOKEN_ANY_WORD_SCORE = 0.5;

export const ANY_WORD_NOTE = "Nothing has all of those words, so these have any of them.";

/** Media-search moments of one file, minus places that start within 1 s of a spoken hit already listed. */
function momentFileHits(
	moments: readonly MomentHit[],
	spoken: readonly FileSearchHit[],
): FileSearchHit[] {
	// A row for most of the file starts near anything, and is not the same hit.
	const places = moments.filter((m) => !m.standing);
	const near = new Set(withoutNearby(places, spoken));
	return moments.filter((m) => m.standing || near.has(m)).map((m) => ({
		t0: m.t0,
		t1: m.t1,
		text: m.snippet,
		kind: "moment" as const,
		matchedOn: m.matchedOn,
		score: m.score,
		...(m.standing ? { standing: true, ...(typeof m.coverage === "number" ? { coverage: m.coverage } : {}) } : {}),
	}));
}

export interface FileSearchRequest {
	q: string;
	provider: string;
	fileId: string;
	/** Ask media search for more moments than its default, for a list merged into ranges. */
	momentLimit?: number;
}

export interface FileSearchListener {
	/** False once a newer search, or unmount, has taken over. Nothing is written after that. */
	current: () => boolean;
	onHits: (hits: FileSearchHit[]) => void;
	onNote: (note: string) => void;
	/** The looks-like job is running, or has stopped running. */
	onVisualPending?: (pending: boolean) => void;
}

export async function searchCloudFile(request: FileSearchRequest, listener: FileSearchListener): Promise<void> {
	const { q, provider, fileId, momentLimit } = request;
	const { current, onHits, onNote, onVisualPending } = listener;
	const momentParams = new URLSearchParams({ q, fileIds: fileId });
	if (momentLimit) momentParams.set("momentLimit", String(momentLimit));
	let anyWord = false;
	let spokenIn = false;
	const momentsFound: Promise<MomentHit[]> = fetch(
		`/api/media/search?${momentParams.toString()}`,
		{ credentials: "include" },
	)
		.then((r) => (r.ok ? r.json() : null))
		.then((found: { moments?: unknown; anyWord?: unknown } | null) => {
			if (found?.anyWord === true) anyWord = true;
			return Array.isArray(found?.moments)
				? (found.moments as MomentHit[]).filter((m) => m?.fileId === fileId)
				: [];
		})
		.catch(() => []);
	// The file's own search can wait on the vision box, and these are ready before
	// it: show them now, and the words join them when they come.
	void momentsFound.then((moments) => {
		if (spokenIn || moments.length === 0 || !current()) return;
		onHits(momentFileHits(moments, []));
		if (anyWord) onNote(ANY_WORD_NOTE);
	});

	let body: { spoken?: unknown; jobId?: unknown; hint?: unknown; hits?: unknown; status?: unknown; anyWord?: unknown };
	try {
		body = await fetch("/api/source-vision/search", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider, fileId, query: q }),
		}).then((r) => r.json());
	} catch {
		// The file's own search is down; what media search found still stands.
		spokenIn = true;
		const moments = momentFileHits(await momentsFound, []);
		if (!current()) return;
		onHits(moments);
		if (moments.length === 0) onNote("Search failed");
		return;
	}
	spokenIn = true;
	const moments = await momentsFound;
	// Single words are the fallback for nothing having them all. If a moment does
	// have them all, the words apart are not what was asked for.
	const dropSpoken = body.anyWord === true && moments.length > 0 && !anyWord;
	const spoken: FileSearchHit[] = Array.isArray(body.spoken) && !dropSpoken
		? body.spoken.map((hit: { t0?: number; t1?: number; text?: string }) => ({
				t0: Number(hit.t0) || 0,
				t1: Number(hit.t1) || 0,
				text: hit.text,
				kind: "spoken" as const,
				score: body.anyWord === true ? SPOKEN_ANY_WORD_SCORE : SPOKEN_SCORE,
			}))
		: [];
	const listed = [...spoken, ...momentFileHits(moments, spoken)];
	if (!current()) return;
	// Only when nothing listed has every word, or the note would be untrue.
	if (body.anyWord === true && !dropSpoken) anyWord = true;
	const jobId = body.jobId;
	if (typeof jobId !== "string") {
		// A box that finished inside the route's wait answered with the hits themselves.
		const found = absorbFlatLookAlikes([...listed, ...visualFileHits(body.hits)]);
		onHits(found);
		if (typeof body.hint === "string") onNote(body.hint);
		else if (found.length === 0) {
			onNote(body.status === "error" ? "The look-alike search did not run, and nothing else matches." : "Nothing in this file matches that.");
		} else if (anyWord) onNote(ANY_WORD_NOTE);
		return;
	}
	onHits(listed);
	if (anyWord) onNote(ANY_WORD_NOTE);
	onVisualPending?.(true);
	try {
		for (let i = 0; i < 120; i++) {
			await new Promise((resolve) => setTimeout(resolve, 1500));
			if (!current()) return;
			const job = await fetch(`/api/mcp/jobs/${encodeURIComponent(jobId)}`, {
				credentials: "include",
			})
				.then((r) => r.json())
				.catch(() => null);
			if (!current()) return;
			if (job?.status === "done") {
				const visual = visualFileHits(job.result?.hits);
				onHits(absorbFlatLookAlikes([...listed, ...visual]));
				if (listed.length === 0 && visual.length === 0) {
					onNote("Nothing in this file matches that.");
				}
				return;
			}
			if (job?.status === "error") {
				onNote("Vision search failed");
				return;
			}
		}
		onNote("Vision search is still queued");
	} finally {
		if (current()) onVisualPending?.(false);
	}
}
