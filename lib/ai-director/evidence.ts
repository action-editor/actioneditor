/**
 * Evidence for beat planning (lib/ai-director/beat-board.ts): per file, the
 * spoken words, on-screen text, vision hits and tagged people / logos /
 * objects the spec's beats can be matched against. Used by the brand clip
 * board. Also: the draft keys slide_plan does not take.
 */

import type { ClipSpec } from "../clip/clip-spec";
import type { EvidenceSource } from "./beat-board";
import type { MatchSource, MomentHit } from "../media/search/types";
import { waitForJobResult } from "./background-jobs";
import type { DirectorClipFile } from "./clip-sources";
import { mediaSearchOutputOf, momentsIn } from "./look";
import { invokeDirectorServerTool } from "./run-mcp-tool";
import type { DeckTranscript } from "./slide-deck";

/** slide_plan does not know `campaign` (old drafts), `brandClip` or `recipe`; keep them on the draft, not on the tool call. */
export function withoutDraftMeta(args: Record<string, unknown>): Record<string, unknown> {
	const { campaign: _campaign, brandClip: _brandClip, recipe: _recipe, targetSeconds: _target, language: _language, visualStyle: _look, ...rest } = args;
	return rest;
}

const MAX_SOURCES = 6;
/** Terms searched for one clip, brand first: one media_search each. */
const MAX_TERMS = 6;
/** Moments one term may bring back across the files. */
const TERM_LIMIT = 100;
/** How long the looks-like pass of a visual term is waited on. */
const VISUAL_WAIT_MS = 45_000;
/** What the beats read from a search: the words come from the transcript and a file name places no beat. */
const EVIDENCE_SOURCES: MatchSource[] = ["ocr", "caption", "entity", "object"];

type ServerToolCall = (tool: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }>;

export interface EvidenceDeps {
	/** The Director's server tool call (a guest's local tool); tests inject one. */
	invoke?: ServerToolCall;
	/** For the looks-like wait; tests inject a clock. */
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

function termKey(term: string): string {
	return term.trim().toLowerCase().replace(/\s+/g, " ");
}

/** The words to search for, brand first, then on-screen text, then looks, then people: MAX_TERMS at most. */
export function evidenceTerms(spec: ClipSpec): Array<{ term: string; visual: boolean }> {
	const visual = spec.beats.flatMap((b) => b.requires.visualAny ?? []);
	const visualKeys = new Set(visual.map(termKey));
	const ordered = [
		...spec.brandTerms,
		...spec.beats.flatMap((b) => b.requires.onScreenAny ?? []),
		...visual,
		...spec.hookSubjects,
		...spec.beats.flatMap((b) => b.requires.subjectsAny ?? []),
	];
	const out: Array<{ term: string; visual: boolean }> = [];
	const seen = new Set<string>();
	for (const raw of ordered) {
		const term = typeof raw === "string" ? raw.trim() : "";
		const key = termKey(term);
		if (!term || seen.has(key)) continue;
		seen.add(key);
		out.push({ term, visual: visualKeys.has(key) });
		if (out.length >= MAX_TERMS) break;
	}
	return out;
}

function plain(text: string): string {
	return text
		.replace(/<\/?[a-z][^>]*>/gi, "")
		.replace(/\*\*/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Whether `text` names `term`, as the board matches them (lowercase, punctuation as spaces). */
function mentions(text: string, term: string): boolean {
	const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9@#\s]/g, " ").replace(/\s+/g, " ").trim();
	const t = norm(term);
	return t !== "" && norm(text).includes(t);
}

/**
 * A tag moment as a board entity: "logo: FOLDHOME" names its kind, a bare
 * label is a person when the entity tagger found it and a product when the
 * object detector did (a "person" label stays a person). The label is the
 * term searched for unless the tag's own label names it, so the board's
 * subject match finds it.
 */
function entityFrom(moment: MomentHit, term: string, score: number): EvidenceSource["entities"][number] {
	const tagged = moment.matchedOn.includes("entity");
	const snippet = plain(moment.snippet).replace(/\s*\(\d+(?:\.\d+)?\)$/, "");
	const prefixed = /^\s*(person|people|face|logo|brand|product|object)\s*:\s*(.+)$/i.exec(snippet);
	let kind: "person" | "logo" | "product" = tagged ? "person" : "product";
	let label = snippet.length <= 40 ? snippet : "";
	if (prefixed) {
		const named = prefixed[1].toLowerCase();
		kind = named === "logo" || named === "brand" ? "logo" : named === "product" || named === "object" ? "product" : "person";
		label = prefixed[2].trim();
	}
	if (!prefixed && /^(?:person|people|man|woman|face)$/i.test(label)) kind = "person";
	if (!label || !mentions(label, term)) label = term;
	return { kind, label, tSec: moment.t0, score };
}

/**
 * Everything the beats can be matched against, per file: the spoken words
 * from the transcript, and one media_search per term (brand, on-screen text,
 * looks, people; MAX_TERMS at most) over the first MAX_SOURCES files, its
 * moments sorted back per file: on-screen text to `textLines`, captions and
 * looks to `visionHits`, tags and objects to `entities`. A visual term also
 * runs the looks-like pass, waited on for VISUAL_WAIT_MS. A missing index or
 * a failed search is an empty list, never an error.
 */
export async function gatherEvidence(
	files: DirectorClipFile[],
	spec: ClipSpec,
	loadTranscript: (file: DirectorClipFile) => Promise<DeckTranscript | null>,
	onStatus?: (text: string) => void,
	deps: EvidenceDeps = {},
): Promise<EvidenceSource[]> {
	const invoke = deps.invoke ?? invokeDirectorServerTool;
	const chosen = files.slice(0, MAX_SOURCES);
	if (!chosen.length) return [];
	onStatus?.(chosen.length === 1 ? `Reading ${chosen[0].name}…` : `Reading ${chosen.length} files…`);
	const transcripts = await Promise.all(chosen.map((file) => loadTranscript(file).catch(() => null)));
	const out: EvidenceSource[] = chosen.map((file, i) => ({
		file,
		durationSec: transcripts[i]?.durationSec,
		words: (transcripts[i]?.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end })),
		textLines: [],
		visionHits: [],
		entities: [],
	}));
	const fileIds = [...new Set(chosen.map((f) => f.fileId))];
	const found: Array<{ term: string; moments: MomentHit[] }> = [];
	const running: Array<{ term: string; jobId: string }> = [];
	for (const { term, visual } of evidenceTerms(spec)) {
		onStatus?.(`Searching ${term}…`);
		const run = await invoke("media_search", {
			q: term,
			fileIds,
			sources: visual ? [...EVIDENCE_SOURCES, "visual"] : EVIDENCE_SOURCES,
			limit: TERM_LIMIT,
			...(visual ? { visual: true } : {}),
		}).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }) as const);
		if (!run.ok) {
			console.warn(`[evidence] media_search for "${term}" failed:`, run.error);
			continue;
		}
		const output = mediaSearchOutputOf(run.result);
		found.push({ term, moments: output.moments });
		if (visual && output.visual?.status === "running") running.push({ term, jobId: output.visual.jobId });
	}
	if (running.length) {
		onStatus?.("Matching what the shots look like…");
		const poll = async (jobId: string) => {
			const status = await invoke("mcp_job_status", { jobId });
			if (!status.ok) throw new Error(status.error ?? "The status check failed.");
			return status.result;
		};
		const waited = await Promise.all(
			running.map((job) =>
				waitForJobResult(job.jobId, poll, { timeoutMs: VISUAL_WAIT_MS, sleep: deps.sleep, now: deps.now }),
			),
		);
		waited.forEach((w, i) => {
			if (w.done) found.push({ term: running[i].term, moments: momentsIn(w.result) });
		});
	}
	const seen = new Set<string>();
	for (const { term, moments } of found) {
		for (const moment of moments) {
			const source =
				out.find((s) => s.file.fileId === moment.fileId && s.file.provider === moment.provider) ??
				out.find((s) => s.file.fileId === moment.fileId);
			if (!source) continue;
			const on = new Set(moment.matchedOn);
			const score = Math.max(0, Math.min(1, moment.score));
			const once = (key: string) => {
				const full = `${source.file.provider}::${source.file.fileId}::${key}`;
				if (seen.has(full)) return false;
				seen.add(full);
				return true;
			};
			if (on.has("ocr")) {
				const snippet = plain(moment.snippet);
				const text = snippet && mentions(snippet, term) ? snippet : term;
				if (once(`text:${text}:${moment.t0}`)) source.textLines.push({ text, t0: moment.t0, t1: moment.t1 });
			}
			if ((on.has("caption") || on.has("visual")) && once(`hit:${termKey(term)}:${moment.t0}`)) {
				source.visionHits.push({ query: term, t0: moment.t0, t1: moment.t1, score });
			}
			if (on.has("entity") || on.has("object")) {
				const entity = entityFrom(moment, term, score);
				if (once(`tag:${entity.kind}:${termKey(entity.label)}:${entity.tSec}`)) source.entities.push(entity);
			}
		}
	}
	return out;
}
