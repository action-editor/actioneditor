import type { SupabaseClient } from "@supabase/supabase-js";
import { type BrandGuide, parseBrandGuide } from "@/lib/pipeline/brand-guide";
import { keywordTags } from "@/lib/social/copy-text";
import { splitHashtags } from "@/lib/text/words";

/**
 * Public social review plans (`/social/[slug]`).
 *
 * The board stores references. Attaching a template, video, clip idea, or
 * social account copies an id onto this document and does not write the
 * source row.
 */

const SOCIAL_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

const RESERVED_SOCIAL_IDS = new Set([
	"new",
	"create",
	"admin",
	"api",
	"_next",
	"favicon",
]);

export const SOCIAL_BOARD_PROVIDER = "social-board";

/** Same starting average as the organic calculator on a promotion plan. */
export const DEFAULT_VIEWS_PER_VIDEO = 500;

/** Views from posts per day, pages, and average views per video. */
export function estimateReach(opts: {
	postsPerDay: number;
	pages: number;
	viewsPerVideo: number;
}): { perDay: number; perMonth: number } {
	const posts = nonNeg(opts.postsPerDay);
	const pages = nonNeg(opts.pages);
	const views = nonNeg(opts.viewsPerVideo);
	const perDay = Math.round(posts * pages * views);
	return { perDay, perMonth: perDay * 30 };
}

function nonNeg(value: number): number {
	if (!Number.isFinite(value) || value < 0) return 0;
	return value;
}

export type SocialIdParseResult =
	| { ok: true; id: string }
	| { ok: false; error: string };

export function parseSocialId(raw: unknown): SocialIdParseResult {
	if (typeof raw !== "string") {
		return { ok: false, error: "social id is required" };
	}
	const id = raw.trim().toLowerCase();
	if (!id) return { ok: false, error: "social id is required" };
	if (id.length < 3) {
		return { ok: false, error: "social id must be at least 3 characters" };
	}
	if (id.length > 64) {
		return { ok: false, error: "social id must be at most 64 characters" };
	}
	if (!SOCIAL_ID_RE.test(id)) {
		return {
			ok: false,
			error: "social id may only contain lowercase letters, digits, and dashes",
		};
	}
	if (RESERVED_SOCIAL_IDS.has(id)) {
		return { ok: false, error: `"${id}" is a reserved social id` };
	}
	return { ok: true, id };
}

export type Approval = "pending" | "approved" | "rejected";
export type SocialRole = "editor" | "viewer";
export type CommentTarget = "clip" | "copy" | "intro" | "outro" | "destination";

export interface SocialAsset {
	label: string;
	url: string;
	status: Approval;
}

export interface SocialChannelCopy {
	title: string;
	description: string;
	hashtags: string[];
	scheduledFor: string | null;
	timezone: string | null;
	postedAt: string | null;
	ghlPostId: string | null;
}

export const PLAN_TIMEZONES = [
	{ id: "America/New_York", label: "Eastern", short: "ET" },
	{ id: "America/Chicago", label: "Central", short: "CT" },
	{ id: "America/Denver", label: "Mountain", short: "MT" },
	{ id: "America/Los_Angeles", label: "Pacific", short: "PT" },
	{ id: "UTC", label: "UTC", short: "UTC" },
] as const;

export const DEFAULT_PLAN_TIMEZONE = "America/New_York";

const PLAN_SLOT_RE = /^(\d{4}-\d{2}-\d{2})(?:T([01]\d|2[0-3]):([0-5]\d))?$/;

/** Wall-clock date, and a time when the plan names one. Not a post time. */
export function planSlot(
	scheduledFor: string | null | undefined,
): { day: string; time: string | null } | null {
	if (!scheduledFor) return null;
	const match = PLAN_SLOT_RE.exec(scheduledFor.trim());
	if (!match) return null;
	return { day: match[1], time: match[2] ? `${match[2]}:${match[3]}` : null };
}

export function formatPlanClock(time: string): string {
	const [hourRaw, minuteRaw] = time.split(":");
	const hour = Number(hourRaw);
	const minute = Number(minuteRaw);
	if (!Number.isFinite(hour) || !Number.isFinite(minute)) return time;
	const suffix = hour >= 12 ? "PM" : "AM";
	const hour12 = hour % 12 || 12;
	return `${hour12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

export function planTimezoneShort(id: string | null | undefined): string {
	return PLAN_TIMEZONES.find((zone) => zone.id === id)?.short ?? "ET";
}

export interface SocialChannel {
	id: string;
	platform: string;
	displayName: string;
	profileUrl: string;
	connectionId: string | null;
	brandKit: BrandGuide | null;
	intro: SocialAsset | null;
	outro: SocialAsset | null;
	transition: string;
	postName: string;
	defaultTitle: string;
	defaultDescription: string;
	defaultHashtags: string[];
	goal: string;
	sendLink: string;
	followers: string;
	callToAction: string;
	comments: SocialComment[];
}

export interface SocialSource {
	id: string;
	name: string;
	url: string;
	provider: string | null;
	fileId: string | null;
	durationSec: number | null;
}

/** A URL a client added as material for this plan. */
export interface SocialContentLink {
	id: string;
	url: string;
	label: string;
	/** Hidden from the plan. Still visible to the paid pipeline account. */
	hidden: boolean;
}

export interface SocialComment {
	id: string;
	authorName: string;
	body: string;
	createdAt: string;
	target: CommentTarget;
	channelId: string | null;
}

export interface SocialRevision {
	id: string;
	createdAt: string;
	authorName: string;
	templateId: string | null;
	/** Sizes as they were on this version. */
	ratios?: SocialClipRatio[];
	exportUrl: string | null;
	title: string;
	description: string;
	hashtags: string[];
	note: string;
}

export interface SocialClipOrigin {
	provider: string;
	fileId: string;
	ideaIndex: number | null;
}

export interface SocialClipPart {
	startSec: number;
	endSec: number;
}

export interface SocialClipRatio {
	ratio: string;
	templateId: string;
}

/** A video already rendered for a template. Shown on the plan when enabled. */
export interface SocialFinishedVideo {
	templateId: string;
	ratio: string | null;
	url: string;
	title: string;
}

export interface SocialClip {
	id: string;
	sourceId: string;
	startSec: number;
	endSec: number;
	/** Ordered pieces of the same source. Absent when the clip is one range. */
	parts?: SocialClipPart[];
	title: string;
	reason: string;
	score: number;
	status: Approval;
	templateId: string | null;
	/** Named sizes from one template group. The preview plays the selected size. */
	ratios?: SocialClipRatio[];
	/** Finished renders stored on the clip. A plan plays one only when that template is enabled on the pipeline. */
	finishedVideos?: SocialFinishedVideo[];
	exportUrl: string | null;
	/** Who last saved this version, and when. */
	versionId?: string;
	versionAuthor?: string;
	versionCreatedAt?: string;
	/** Earlier rounds. The fields above are the current round. */
	revisions?: SocialRevision[];
	origin: SocialClipOrigin | null;
	baseCopy: SocialChannelCopy;
	copyByChannel: Record<string, SocialChannelCopy>;
	comments: SocialComment[];
}

export interface SocialBoardData {
	brandKit: BrandGuide;
	salesMessaging: boolean;
	/** Where the whole plan sends people. */
	sendLink: string;
	/** Who the whole plan is speaking to. */
	audience: string;
	/** Used unless a destination has its own call to action. */
	callToAction: string;
	/** A short letter shown above the clips. */
	letter: string;
	/** Unused. Finished renders are enabled per template on the pipeline. */
	showFinishedVideos: boolean;
	/** Calendar date, YYYY-MM-DD. Empty until support sets one. */
	nextBillingDate: string | null;
	showNextBillingDate: boolean;
	channels: SocialChannel[];
	sources: SocialSource[];
	/** Links a client pasted as content for this plan. */
	contentLinks: SocialContentLink[];
	clips: SocialClip[];
	/** Pipelines this plan has been added to, one per account. */
	pipelineLinks: SocialPipelineLink[];
}

export interface SocialPipelineLink {
	userId: string;
	pipelineId: string;
}

export interface SocialBoardRow {
	id: string;
	title: string;
	data: SocialBoardData;
	created_at: string;
	updated_at: string;
	editor: boolean;
}

const VIEWER_OPS = new Set([
	"addComment",
	"setClipStatus",
	"setIntroStatus",
	"setOutroStatus",
	"setDestination",
	"setPlanBrief",
	"approveVersion",
	"addDestinationComment",
	"setSchedule",
	"setBounds",
	"addContentLink",
	"renameContentLink",
	"removeContentLink",
]);

export function defaultSocialData(): SocialBoardData {
	return {
		brandKit: {},
		salesMessaging: false,
		sendLink: "",
		audience: "",
		callToAction: "",
		letter: "",
		showFinishedVideos: false,
		nextBillingDate: null,
		showNextBillingDate: false,
		channels: [],
		sources: [],
		contentLinks: [],
		clips: [],
		pipelineLinks: [],
	};
}

export function newSocialId(): string {
	if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
		return crypto.randomUUID();
	}
	return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function str(raw: unknown, max = 500): string {
	if (typeof raw !== "string") return "";
	return raw.trim().slice(0, max);
}

function num(raw: unknown, fallback = 0): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	return Number.isFinite(n) ? n : fallback;
}

function approval(raw: unknown): Approval {
	return raw === "approved" || raw === "rejected" ? raw : "pending";
}

function emptyCopy(title = "", description = ""): SocialChannelCopy {
	return {
		title,
		description,
		hashtags: [],
		scheduledFor: null,
		timezone: null,
		postedAt: null,
		ghlPostId: null,
	};
}

/** Topic keywords of the title (no stopwords, no ratio), or none. */
function titleHashtags(title: string): string[] {
	return keywordTags(title, 5);
}

function hashtags(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean)
		.slice(0, 40);
}

export function mergeChannelBrand(
	base: BrandGuide,
	override: BrandGuide | null | undefined,
): BrandGuide {
	if (!override) return base;
	return {
		...base,
		...override,
		colors: { ...base.colors, ...override.colors },
		fonts: {
			heading: { ...base.fonts?.heading, ...override.fonts?.heading },
			body: { ...base.fonts?.body, ...override.fonts?.body },
		},
	};
}

export function clipParts(
	clip: Pick<SocialClip, "startSec" | "endSec" | "parts">,
): SocialClipPart[] {
	const listed = (clip.parts ?? []).filter(
		(part) => part.endSec > part.startSec,
	);
	if (listed.length > 0) return listed;
	return [
		{
			startSec: clip.startSec,
			endSec: Math.max(clip.endSec, clip.startSec),
		},
	];
}

export function clipLengthSec(
	clip: Pick<SocialClip, "startSec" | "endSec" | "parts">,
): number {
	return clipParts(clip).reduce(
		(sum, part) => sum + Math.max(0, part.endSec - part.startSec),
		0,
	);
}

const MAX_CLIP_PARTS = 4;

export interface SocialPiece {
	startSec: number;
	endSec: number;
	title: string;
	reason: string;
	score: number;
	text: string;
}

export interface AssembledClip {
	title: string;
	reason: string;
	score: number;
	startSec: number;
	endSec: number;
	parts: SocialClipPart[];
}

export function clipMontagePrompt(pieces: SocialPiece[]): string {
	const lines = pieces.map((piece, index) => {
		const seconds = Math.max(1, Math.round(piece.endSec - piece.startSec));
		const text = piece.text.replace(/\s+/g, " ").trim().slice(0, 280);
		return `${index} (${seconds}s): ${text || piece.title || "excerpt"}`;
	});
	return [
		"These numbered excerpts are separate moments from one source video.",
		"Build social posts from them. A post can be one excerpt, or two to four excerpts played in order when they belong together, such as a hook from one moment and the point from another.",
		"Do not reuse an excerpt index.",
		'Reply with JSON only: {"clips":[{"title":"","reason":"","partIndexes":[0,2]}]}',
		"",
		...lines,
	].join("\n");
}

export function parseClipMontage(
	raw: string,
	pieceCount: number,
): { title: string; reason: string; partIndexes: number[] }[] | null {
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const clips = (parsed as { clips?: unknown }).clips;
	if (!Array.isArray(clips)) return null;
	const used = new Set<number>();
	const out: { title: string; reason: string; partIndexes: number[] }[] = [];
	for (const item of clips) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		if (!Array.isArray(row.partIndexes)) continue;
		const partIndexes: number[] = [];
		for (const value of row.partIndexes) {
			const index = Math.floor(num(value, -1));
			if (
				index < 0 ||
				index >= pieceCount ||
				used.has(index) ||
				partIndexes.includes(index)
			) {
				continue;
			}
			partIndexes.push(index);
			if (partIndexes.length === MAX_CLIP_PARTS) break;
		}
		if (partIndexes.length === 0) continue;
		for (const index of partIndexes) used.add(index);
		out.push({
			title: str(row.title, 200),
			reason: str(row.reason, 2000),
			partIndexes,
		});
	}
	return out.length > 0 ? out : null;
}

export function assembleClipPieces(
	pieces: SocialPiece[],
	montages: { title: string; reason: string; partIndexes: number[] }[],
): AssembledClip[] {
	const used = new Set<number>();
	const assembled: AssembledClip[] = [];
	for (const montage of montages) {
		const indexes = montage.partIndexes
			.filter(
				(index) => index >= 0 && index < pieces.length && !used.has(index),
			)
			.slice(0, MAX_CLIP_PARTS);
		if (indexes.length === 0) continue;
		for (const index of indexes) used.add(index);
		const chosen = indexes.map((index) => pieces[index]);
		const parts = chosen.map((piece) => ({
			startSec: piece.startSec,
			endSec: piece.endSec,
		}));
		assembled.push({
			title: montage.title || chosen[0].title || "Clip",
			reason: montage.reason || chosen[0].reason,
			score: Math.max(...chosen.map((piece) => piece.score)),
			startSec: parts[0].startSec,
			endSec: parts[0].endSec,
			parts,
		});
	}
	pieces.forEach((piece, index) => {
		if (used.has(index)) return;
		assembled.push({
			title: piece.title || "Clip",
			reason: piece.reason,
			score: piece.score,
			startSec: piece.startSec,
			endSec: piece.endSec,
			parts: [{ startSec: piece.startSec, endSec: piece.endSec }],
		});
	});
	return assembled;
}

export function readSocialPieces(raw: unknown): SocialPiece[] {
	if (!Array.isArray(raw)) return [];
	const pieces: SocialPiece[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const startSec = num(row.startSec, Number.NaN);
		const endSec = num(row.endSec, Number.NaN);
		if (!(endSec > startSec)) continue;
		pieces.push({
			startSec,
			endSec,
			title: str(row.title, 200),
			reason: str(row.reason, 2000),
			score: num(row.score, 0),
			text: str(row.text, 2000),
		});
	}
	return pieces.slice(0, 24);
}

/** Template ids this clip can play, including each size in its group. */
export function clipTemplateIds(clip: {
	templateId: string | null;
	ratios?: { templateId: string }[];
}): string[] {
	const ids = [
		clip.templateId,
		...(clip.ratios ?? []).map((item) => item.templateId),
	];
	return [
		...new Set(ids.filter((id): id is string => Boolean(id && id.trim()))),
	];
}

/**
 * Finished renders a plan may play. A render is included only when its template
 * is in the enabled set and this clip uses that template. Other templates stay hidden.
 */
export function finishedVideosForClips<T extends { templateId: string }>(
	clips: {
		id: string;
		templateId: string | null;
		ratios?: { templateId: string }[];
	}[],
	enabledTemplateIds: readonly string[],
	renders: readonly T[],
): Record<string, T[]> {
	const enabled = new Set(enabledTemplateIds);
	const out: Record<string, T[]> = {};
	for (const clip of clips) {
		const ids = new Set(clipTemplateIds(clip));
		const videos = renders.filter(
			(render) => enabled.has(render.templateId) && ids.has(render.templateId),
		);
		if (videos.length > 0) out[clip.id] = videos.slice(0, 8);
	}
	return out;
}

export function filterClips(
	clips: SocialClip[],
	opts: {
		sourceId?: string | null;
		minSec?: number | null;
		maxSec?: number | null;
	},
): SocialClip[] {
	const min = opts.minSec ?? 0;
	const max = opts.maxSec ?? Number.POSITIVE_INFINITY;
	return clips.filter((clip) => {
		if (opts.sourceId && clip.sourceId !== opts.sourceId) return false;
		const len = clipLengthSec(clip);
		return len >= min && len <= max;
	});
}

export interface TranscriptWord {
	text: string;
	start: number;
	end: number;
}

export interface TranscriptSearchHit {
	start: number;
	end: number;
	text: string;
}

/** Find a phrase in word-level transcript times. Times stay on the source. */
export function searchTranscriptWords(
	words: TranscriptWord[],
	query: string,
	limit = 12,
): TranscriptSearchHit[] {
	const needle = query.trim().toLowerCase().replace(/\s+/g, " ");
	if (needle.length < 2 || words.length === 0) return [];
	let haystack = "";
	const spans: { wordIndex: number; startChar: number }[] = [];
	for (let i = 0; i < words.length; i++) {
		const text = words[i].text.trim();
		if (!text) continue;
		if (haystack) haystack += " ";
		spans.push({ wordIndex: i, startChar: haystack.length });
		haystack += text;
	}
	const lower = haystack.toLowerCase();
	const hits: TranscriptSearchHit[] = [];
	let from = 0;
	while (hits.length < limit) {
		const at = lower.indexOf(needle, from);
		if (at < 0) break;
		const endChar = at + needle.length;
		let startSpan = spans[0];
		let endSpan = spans[0];
		for (const span of spans) {
			if (span.startChar <= at) startSpan = span;
			if (span.startChar < endChar) endSpan = span;
		}
		const slice = words.slice(startSpan.wordIndex, endSpan.wordIndex + 1);
		const start = slice[0]?.start ?? 0;
		const end = slice[slice.length - 1]?.end ?? start;
		hits.push({
			start,
			end,
			text: slice
				.map((word) => word.text.trim())
				.filter(Boolean)
				.join(" "),
		});
		from = at + needle.length;
	}
	return hits;
}

const MIN_CLIP_WORDS = 3;

/**
 * Move a clip's start or end by one transcript word.
 * Shrinking stops at three words, matching the main clip editor.
 */
export function nudgeClipBounds(
	words: TranscriptWord[],
	startSec: number,
	endSec: number,
	edge: "start" | "end",
	direction: "expand" | "shrink",
): { startSec: number; endSec: number } | null {
	const sorted = words
		.filter(
			(word) =>
				word.text.trim().length > 0 &&
				Number.isFinite(word.start) &&
				Number.isFinite(word.end) &&
				word.end > word.start,
		)
		.slice()
		.sort((a, b) => a.start - b.start || a.end - b.end);
	if (sorted.length === 0 || !(endSec > startSec)) return null;
	const inside = (start: number, end: number) =>
		sorted.filter(
			(word) => word.end > start + 0.001 && word.start < end - 0.001,
		);
	let first = sorted.findIndex((word) => word.end > startSec + 0.001);
	if (first < 0) first = sorted.length;
	let last = -1;
	for (let i = 0; i < sorted.length; i++) {
		if (sorted[i].start < endSec - 0.001) last = i;
	}
	if (edge === "start" && direction === "expand") {
		if (first <= 0) return null;
		const start = sorted[first - 1].start;
		return start < endSec ? { startSec: start, endSec } : null;
	}
	if (edge === "start" && direction === "shrink") {
		if (first < 0 || first + 1 >= sorted.length) return null;
		const start = sorted[first + 1].start;
		if (!(start < endSec)) return null;
		if (inside(start, endSec).length < MIN_CLIP_WORDS) return null;
		return { startSec: start, endSec };
	}
	if (edge === "end" && direction === "expand") {
		if (last < 0 || last + 1 >= sorted.length) return null;
		const end = sorted[last + 1].end;
		return end > startSec ? { startSec, endSec: end } : null;
	}
	if (edge === "end" && direction === "shrink") {
		if (last <= 0) return null;
		const end = sorted[last - 1].end;
		if (!(end > startSec)) return null;
		if (inside(startSec, end).length < MIN_CLIP_WORDS) return null;
		return { startSec, endSec: end };
	}
	return null;
}

/** Clips cut from this source whose range overlaps a transcript hit. */
export function clipsCoveringTime(
	clips: SocialClip[],
	sourceId: string,
	start: number,
	end: number,
): SocialClip[] {
	return clips.filter(
		(clip) =>
			clip.sourceId === sourceId &&
			clipParts(clip).some(
				(part) => part.startSec < end && part.endSec > start,
			),
	);
}

export function resolveCopy(
	clip: SocialClip,
	channelId: string | null,
): SocialChannelCopy {
	if (channelId && clip.copyByChannel[channelId]) {
		return clip.copyByChannel[channelId];
	}
	return clip.baseCopy;
}

export function clipScheduleDays(
	clip: SocialClip,
	channelId: string | null,
): string[] {
	const copies = channelId
		? [resolveCopy(clip, channelId)]
		: [clip.baseCopy, ...Object.values(clip.copyByChannel)];
	const days = new Set<string>();
	for (const copy of copies) {
		const day = planSlot(copy.scheduledFor)?.day;
		if (day) days.add(day);
	}
	return [...days];
}

/** The copy whose calendar day matches, including its clock time. */
export function scheduleOnDay(
	clip: SocialClip,
	channelId: string | null,
	day: string,
): { title: string; time: string | null; timezone: string | null } | null {
	const copies = channelId
		? [resolveCopy(clip, channelId)]
		: [clip.baseCopy, ...Object.values(clip.copyByChannel)];
	for (const copy of copies) {
		const slot = planSlot(copy.scheduledFor);
		if (slot?.day !== day) continue;
		return {
			title: copy.title || clip.title,
			time: slot.time,
			timezone: copy.timezone,
		};
	}
	return null;
}

/** True when a clip is scheduled before the first day of this month. */
export function hasScheduleBefore(
	clips: SocialClip[],
	channelId: string | null,
	year: number,
	month: number,
): boolean {
	const boundary = `${year}-${String(month + 1).padStart(2, "0")}-01`;
	return clips.some((clip) =>
		clipScheduleDays(clip, channelId).some((day) => day < boundary),
	);
}

export function isPosted(clip: SocialClip, channelId: string | null): boolean {
	return Boolean(resolveCopy(clip, channelId).postedAt);
}

/** The rendered file is part of the plan, so every viewer can play it. */
export function boardForRole(
	data: SocialBoardData,
	_editor: boolean,
	seeHiddenContentLinks = false,
): SocialBoardData {
	if (seeHiddenContentLinks) return data;
	return {
		...data,
		contentLinks: data.contentLinks.filter((link) => !link.hidden),
	};
}

export function clipRevisions(clip: SocialClip): SocialRevision[] {
	return Array.isArray(clip.revisions) ? clip.revisions : [];
}

export interface RevisionDraft {
	title: string;
	description: string;
	hashtags: string[];
	replacements: { find: string; replace: string }[];
	note: string;
}

/** Pull a revision out of a Qwen 9B reply. Extra prose around the JSON is ignored. */
export function parseRevisionDraft(raw: string): RevisionDraft | null {
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const row = parsed as Record<string, unknown>;
	const title = str(row.title, 200);
	const description = str(row.description, 4000);
	if (!title && !description) return null;
	const tags = Array.isArray(row.hashtags)
		? hashtags(row.hashtags)
		: hashtags(
				typeof row.hashtags === "string" ? splitHashtags(row.hashtags) : [],
			);
	const replacements: { find: string; replace: string }[] = [];
	if (Array.isArray(row.replacements)) {
		for (const item of row.replacements) {
			if (!item || typeof item !== "object") continue;
			const pair = item as Record<string, unknown>;
			const find = str(pair.find, 500);
			const replace = str(pair.replace, 500);
			if (!find || find === replace) continue;
			replacements.push({ find, replace });
		}
	}
	return {
		title,
		description,
		hashtags: tags,
		replacements,
		note: str(row.note, 500),
	};
}

/** Short phrases from a template edit, for the revision prompt. */
export function collectEditText(edit: unknown, limit = 40): string[] {
	const found: string[] = [];
	const walk = (value: unknown) => {
		if (found.length >= limit) return;
		if (typeof value === "string") {
			const text = value.trim();
			if (
				text.length < 2 ||
				text.length > 280 ||
				text.startsWith("http") ||
				text.includes("/") ||
				found.includes(text)
			) {
				return;
			}
			found.push(text);
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) walk(item);
			return;
		}
		if (value && typeof value === "object") {
			for (const child of Object.values(value)) walk(child);
		}
	};
	walk(edit);
	return found;
}

/** Replace on-screen phrases inside a saved template edit. */
export function replaceEditText(
	edit: unknown,
	replacements: { find: string; replace: string }[],
): unknown {
	const pairs = replacements.filter(
		(pair) => pair.find && pair.find !== pair.replace,
	);
	if (pairs.length === 0) return edit;
	const walk = (value: unknown): unknown => {
		if (typeof value === "string") {
			let next = value;
			for (const pair of pairs) {
				if (next.includes(pair.find))
					next = next.split(pair.find).join(pair.replace);
			}
			return next;
		}
		if (Array.isArray(value)) return value.map(walk);
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, child] of Object.entries(value)) out[key] = walk(child);
			return out;
		}
		return value;
	};
	return walk(edit);
}

function findClip(
	data: SocialBoardData,
	clipId: string,
): SocialClip | undefined {
	return data.clips.find((c) => c.id === clipId);
}

function findChannel(
	data: SocialBoardData,
	channelId: string,
): SocialChannel | undefined {
	return data.channels.find((c) => c.id === channelId);
}

export type SocialOpResult =
	| { ok: true; data: SocialBoardData }
	| { ok: false; error: string; status: number };

function fail(
	error: string,
	status = 400,
): { ok: false; error: string; status: number } {
	return { ok: false, error, status };
}

function roleDenied(op: string, role: SocialRole): SocialOpResult | null {
	if (role === "editor") return null;
	if (VIEWER_OPS.has(op)) return null;
	return fail("Only the editor can do that", 403);
}

export type CanPostResult =
	| {
			ok: true;
			clip: SocialClip;
			channel: SocialChannel;
			copy: SocialChannelCopy;
	  }
	| { ok: false; error: string; status: number };

export function canPost(
	data: SocialBoardData,
	clipId: string,
	channelId: string,
): CanPostResult {
	const clip = findClip(data, clipId);
	if (!clip) return fail("Clip not found", 404);
	const channel = findChannel(data, channelId);
	if (!channel) return fail("Channel not found", 404);
	if (!channel.connectionId) return fail("This channel is not connected", 400);
	if (!clip.exportUrl) return fail("Export the clip before posting", 400);
	const copy = resolveCopy(clip, channelId);
	if (copy.postedAt)
		return fail("This clip is already posted on this channel", 409);
	return { ok: true, clip, channel, copy };
}

type Op = Record<string, unknown>;

export function applySocialOp(
	data: SocialBoardData,
	body: Op,
	role: SocialRole,
	opts?: { purgeContentLinks?: boolean },
): SocialOpResult {
	const op = typeof body.op === "string" ? body.op : "";
	if (!op) return fail("op is required");
	const denied = roleDenied(op, role);
	if (denied) return denied;

	switch (op) {
		case "addComment":
			return addComment(data, body);
		case "setClipStatus":
			return setClipStatus(data, body);
		case "setIntroStatus":
			return setAssetStatus(data, body, "intro");
		case "setOutroStatus":
			return setAssetStatus(data, body, "outro");
		case "setDestination":
			return setDestination(data, body);
		case "setPlanBrief":
			return setPlanBrief(data, body);
		case "setPitch":
			return setPitch(data, body);
		case "addDestinationComment":
			return addDestinationComment(data, body);
		case "setBrand":
			return {
				ok: true,
				data: { ...data, brandKit: parseBrandGuide(body.brandKit) },
			};
		case "setSalesMessaging":
			return {
				ok: true,
				data: { ...data, salesMessaging: body.on === true },
			};
		case "setShowFinishedVideos":
			return {
				ok: true,
				data: { ...data, showFinishedVideos: body.on === true },
			};
		case "setFinishedVideo":
			return setFinishedVideo(data, body);
		case "setNextBilling":
			return setNextBilling(data, body);
		case "addChannel":
			return addChannel(data, body);
		case "attachVideo":
			return attachVideo(data, body);
		case "addContentLink":
			return addContentLink(data, body);
		case "renameContentLink":
			return renameContentLink(data, body);
		case "removeContentLink":
			return removeContentLink(data, body, opts?.purgeContentLinks === true);
		case "importClipIdeas":
			return importClipIdeas(data, body);
		case "setCopy":
			return setCopy(data, body);
		case "setBounds":
			return setBounds(data, body);
		case "setSchedule":
			return setSchedule(data, body);
		case "setClipTemplate":
			return setClipTemplate(data, body);
		case "setClipRatios":
			return setClipRatios(data, body);
		case "addRevision":
			return addRevision(data, body);
		case "approveVersion":
			return approveVersion(data, body);
		case "setExportUrl":
			return setExportUrl(data, body);
		case "markPosted":
			return markPosted(data, body);
		default:
			return fail(`Unknown operation: ${op}`);
	}
}

function addComment(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const authorName = str(body.authorName, 80);
	const text = str(body.body, 4000);
	if (!authorName) return fail("Name is required");
	if (!text) return fail("Comment is required");
	const target = body.target;
	const comment: SocialComment = {
		id: newSocialId(),
		authorName,
		body: text,
		createdAt: new Date().toISOString(),
		target:
			target === "copy" || target === "intro" || target === "outro"
				? target
				: "clip",
		channelId: str(body.channelId, 80) || null,
	};
	return {
		ok: true,
		data: replaceClip(data, { ...clip, comments: [...clip.comments, comment] }),
	};
}

function setClipStatus(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	return {
		ok: true,
		data: replaceClip(data, { ...clip, status: approval(body.status) }),
	};
}

function setAssetStatus(
	data: SocialBoardData,
	body: Op,
	which: "intro" | "outro",
): SocialOpResult {
	const channel = findChannel(data, str(body.channelId, 80));
	if (!channel) return fail("Channel not found", 404);
	const asset = channel[which];
	if (!asset) return fail(`This channel has no ${which}`, 400);
	const next: SocialChannel = {
		...channel,
		[which]: { ...asset, status: approval(body.status) },
	};
	return { ok: true, data: replaceChannel(data, next) };
}

function addChannel(data: SocialBoardData, body: Op): SocialOpResult {
	const displayName = str(body.displayName, 120);
	const platform = str(body.platform, 40);
	if (!displayName) return fail("displayName is required");
	if (!platform) return fail("platform is required");
	const id = str(body.id, 80) || newSocialId();
	const previous = data.channels.find((channel) => channel.id === id);
	const channel: SocialChannel = {
		id,
		platform,
		displayName,
		profileUrl: str(body.profileUrl, 500),
		connectionId: str(body.connectionId, 80) || null,
		brandKit: body.brandKit ? parseBrandGuide(body.brandKit) : null,
		intro: assetOrNull(body.intro),
		outro: assetOrNull(body.outro),
		transition: str(body.transition, 120),
		postName: str(body.postName, 200),
		defaultTitle: str(body.defaultTitle, 200),
		defaultDescription: str(body.defaultDescription, 2000),
		defaultHashtags: hashtags(body.defaultHashtags),
		goal:
			body.goal === undefined ? (previous?.goal ?? "") : str(body.goal, 2000),
		sendLink:
			body.sendLink === undefined
				? (previous?.sendLink ?? "")
				: str(body.sendLink, 2000),
		followers:
			body.followers === undefined
				? (previous?.followers ?? "")
				: str(body.followers, 40),
		callToAction:
			body.callToAction === undefined
				? (previous?.callToAction ?? "")
				: str(body.callToAction, 200),
		comments: previous?.comments ?? [],
	};
	const exists = data.channels.some((c) => c.id === channel.id);
	const channels = exists
		? data.channels.map((c) => (c.id === channel.id ? channel : c))
		: [...data.channels, channel];
	return { ok: true, data: { ...data, channels } };
}

/** A destination call to action replaces the plan one. A blank one uses the plan. */
export function resolveCallToAction(
	data: Pick<SocialBoardData, "callToAction">,
	channel: Pick<SocialChannel, "callToAction"> | null,
): string {
	const override = channel?.callToAction.trim() ?? "";
	return override || data.callToAction;
}

function setPlanBrief(data: SocialBoardData, body: Op): SocialOpResult {
	return {
		ok: true,
		data: {
			...data,
			sendLink:
				body.sendLink === undefined ? data.sendLink : str(body.sendLink, 2000),
			audience:
				body.audience === undefined ? data.audience : str(body.audience, 2000),
			callToAction:
				body.callToAction === undefined
					? data.callToAction
					: str(body.callToAction, 200),
		},
	};
}

function setPitch(data: SocialBoardData, body: Op): SocialOpResult {
	const brandKit: BrandGuide = { ...data.brandKit };
	if (body.brandName !== undefined) {
		const brandName = str(body.brandName, 120);
		if (brandName) brandKit.brandName = brandName;
		else delete brandKit.brandName;
	}
	if (body.logoUrl !== undefined) {
		const logoUrl = str(body.logoUrl, 2000);
		if (logoUrl) brandKit.logo = { url: logoUrl };
		else delete brandKit.logo;
	}
	return {
		ok: true,
		data: {
			...data,
			letter: body.letter === undefined ? data.letter : str(body.letter, 8000),
			brandKit: parseBrandGuide(brandKit),
		},
	};
}

function setDestination(data: SocialBoardData, body: Op): SocialOpResult {
	const channel = findChannel(data, str(body.channelId, 80));
	if (!channel) return fail("Channel not found", 404);
	return {
		ok: true,
		data: replaceChannel(data, {
			...channel,
			goal: body.goal === undefined ? channel.goal : str(body.goal, 2000),
			sendLink:
				body.sendLink === undefined
					? channel.sendLink
					: str(body.sendLink, 2000),
			followers:
				body.followers === undefined
					? channel.followers
					: str(body.followers, 40),
			callToAction:
				body.callToAction === undefined
					? channel.callToAction
					: str(body.callToAction, 200),
		}),
	};
}

function addDestinationComment(
	data: SocialBoardData,
	body: Op,
): SocialOpResult {
	const channel = findChannel(data, str(body.channelId, 80));
	if (!channel) return fail("Channel not found", 404);
	const authorName = str(body.authorName, 80);
	const text = str(body.body, 4000);
	if (!authorName) return fail("Name is required");
	if (!text) return fail("Comment is required");
	const comment: SocialComment = {
		id: newSocialId(),
		authorName,
		body: text,
		createdAt: new Date().toISOString(),
		target: "destination",
		channelId: channel.id,
	};
	return {
		ok: true,
		data: replaceChannel(data, {
			...channel,
			comments: [...channel.comments, comment],
		}),
	};
}

function assetOrNull(raw: unknown): SocialAsset | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const url = str(o.url, 2000);
	if (!url) return null;
	return { label: str(o.label, 120), url, status: approval(o.status) };
}

const CONTENT_LINK_LIMIT = 40;

function httpLink(raw: unknown): string {
	const url = str(raw, 2000);
	if (url.startsWith("https://") || url.startsWith("http://")) return url;
	return "";
}

function addContentLink(data: SocialBoardData, body: Op): SocialOpResult {
	const url = httpLink(body.url);
	if (!url) return fail("Paste a link that starts with http:// or https://");
	const label = str(body.label, 200);
	const existing = data.contentLinks.find((link) => link.url === url);
	if (existing && !existing.hidden) {
		return fail("That link is already on the plan");
	}
	if (existing) {
		return {
			ok: true,
			data: {
				...data,
				contentLinks: data.contentLinks.map((link) =>
					link.id === existing.id
						? { ...link, hidden: false, label: label || link.label }
						: link,
				),
			},
		};
	}
	const visible = data.contentLinks.filter((link) => !link.hidden).length;
	if (visible >= CONTENT_LINK_LIMIT) {
		return fail("This plan already has 40 content links");
	}
	const link: SocialContentLink = {
		id: newSocialId(),
		url,
		label,
		hidden: false,
	};
	return {
		ok: true,
		data: { ...data, contentLinks: [...data.contentLinks, link] },
	};
}

function renameContentLink(data: SocialBoardData, body: Op): SocialOpResult {
	const id = str(body.id, 80);
	const link = data.contentLinks.find((item) => item.id === id);
	if (!link || link.hidden) return fail("Link not found", 404);
	const label = str(body.label, 200);
	return {
		ok: true,
		data: {
			...data,
			contentLinks: data.contentLinks.map((item) =>
				item.id === id ? { ...item, label } : item,
			),
		},
	};
}

function removeContentLink(
	data: SocialBoardData,
	body: Op,
	purge: boolean,
): SocialOpResult {
	const id = str(body.id, 80);
	const link = data.contentLinks.find((item) => item.id === id);
	if (!link) return fail("Link not found", 404);
	if (purge && link.hidden) {
		return {
			ok: true,
			data: {
				...data,
				contentLinks: data.contentLinks.filter((item) => item.id !== id),
			},
		};
	}
	if (link.hidden) return { ok: true, data };
	return {
		ok: true,
		data: {
			...data,
			contentLinks: data.contentLinks.map((item) =>
				item.id === id ? { ...item, hidden: true } : item,
			),
		},
	};
}

function readContentLinks(raw: unknown): SocialContentLink[] {
	if (!Array.isArray(raw)) return [];
	const links: SocialContentLink[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const url = httpLink(row.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		links.push({
			id: str(row.id, 80) || url,
			url,
			label: str(row.label, 200),
			hidden: row.hidden === true,
		});
		if (links.length >= CONTENT_LINK_LIMIT) break;
	}
	return links;
}

function attachVideo(data: SocialBoardData, body: Op): SocialOpResult {
	const name = str(body.name, 200);
	const url = str(body.url, 2000);
	if (!name) return fail("name is required");
	if (!url) return fail("url is required");
	const source: SocialSource = {
		id: str(body.id, 80) || newSocialId(),
		name,
		url,
		provider: str(body.provider, 80) || null,
		fileId: str(body.fileId, 200) || null,
		durationSec: body.durationSec == null ? null : num(body.durationSec, 0),
	};
	const exists = data.sources.some((s) => s.id === source.id);
	const sources = exists
		? data.sources.map((s) => (s.id === source.id ? source : s))
		: [...data.sources, source];
	return { ok: true, data: { ...data, sources } };
}

function importClipIdeas(data: SocialBoardData, body: Op): SocialOpResult {
	if (!Array.isArray(body.ideas)) return fail("ideas must be an array");
	const added: SocialClip[] = [];
	for (const raw of body.ideas) {
		if (!raw || typeof raw !== "object") continue;
		const idea = raw as Record<string, unknown>;
		const sourceId = str(idea.sourceId, 80);
		if (!data.sources.some((s) => s.id === sourceId)) {
			return fail(`Unknown source ${sourceId || "(missing)"}`);
		}
		const parts = readClipParts(idea.parts);
		const startSec = parts[0]?.startSec ?? num(idea.startSec, 0);
		const endSec =
			parts[0]?.endSec ?? Math.max(num(idea.endSec, startSec), startSec);
		const title = str(idea.title, 200) || "Clip";
		const reason = str(idea.reason, 2000);
		const description = str(idea.description, 4000) || reason;
		const tags = hashtags(idea.hashtags);
		const copy = emptyCopy(title, description);
		copy.hashtags = tags.length > 0 ? tags : titleHashtags(title);
		const originRaw = idea.origin;
		let origin: SocialClipOrigin | null = null;
		if (originRaw && typeof originRaw === "object") {
			const o = originRaw as Record<string, unknown>;
			origin = {
				provider: str(o.provider, 80),
				fileId: str(o.fileId, 200),
				ideaIndex: o.ideaIndex == null ? null : num(o.ideaIndex, 0),
			};
		}
		added.push({
			id: newSocialId(),
			sourceId,
			startSec,
			endSec: Math.max(endSec, startSec),
			...(parts.length > 1 ? { parts } : {}),
			title,
			reason,
			score: num(idea.score, 0),
			status: "pending",
			templateId: null,
			exportUrl: null,
			origin,
			baseCopy: copy,
			copyByChannel: {},
			comments: [],
		});
	}
	return { ok: true, data: { ...data, clips: [...data.clips, ...added] } };
}

function setCopy(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const channelId = str(body.channelId, 80);
	const prev = channelId ? resolveCopy(clip, channelId) : clip.baseCopy;
	const next: SocialChannelCopy = {
		...prev,
		title: body.title === undefined ? prev.title : str(body.title, 200),
		description:
			body.description === undefined
				? prev.description
				: str(body.description, 4000),
		hashtags:
			body.hashtags === undefined ? prev.hashtags : hashtags(body.hashtags),
	};
	if (!channelId) {
		return { ok: true, data: replaceClip(data, { ...clip, baseCopy: next }) };
	}
	if (!findChannel(data, channelId)) return fail("Channel not found", 404);
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			copyByChannel: { ...clip.copyByChannel, [channelId]: next },
		}),
	};
}

function readClipParts(raw: unknown): SocialClipPart[] {
	if (!Array.isArray(raw)) return [];
	const parts: SocialClipPart[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const startSec = num(row.startSec, 0);
		const endSec = num(row.endSec, startSec);
		if (!(endSec > startSec)) continue;
		parts.push({ startSec, endSec });
		if (parts.length === MAX_CLIP_PARTS) break;
	}
	return parts;
}

export function billingDate(raw: unknown): string | null {
	const value = str(raw, 10);
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(Date.UTC(year, month - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return null;
	}
	return value;
}

export function formatBillingDate(iso: string): string {
	const parsed = billingDate(iso);
	if (!parsed) return iso;
	const [year, month, day] = parsed.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
		month: "long",
		day: "numeric",
		year: "numeric",
		timeZone: "UTC",
	});
}

function setNextBilling(data: SocialBoardData, body: Op): SocialOpResult {
	const date =
		body.date === undefined
			? data.nextBillingDate
			: body.date == null || body.date === ""
				? null
				: billingDate(body.date);
	if (body.date != null && body.date !== "" && !date) {
		return fail("Use a date like 2026-11-01");
	}
	const show =
		body.show === undefined ? data.showNextBillingDate : body.show === true;
	return {
		ok: true,
		data: {
			...data,
			nextBillingDate: date,
			showNextBillingDate: Boolean(show && date),
		},
	};
}

function setBounds(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const parts = clipParts(clip);
	const partIndex =
		body.partIndex == null ? 0 : Math.floor(num(body.partIndex, 0));
	if (partIndex < 0 || partIndex >= parts.length) {
		return fail("Part not found", 404);
	}
	const current = parts[partIndex];
	const startSec = num(body.startSec, current.startSec);
	const endSec = num(body.endSec, current.endSec);
	if (endSec < startSec) return fail("endSec must be after startSec");
	const next = parts.map((part, index) =>
		index === partIndex ? { startSec, endSec } : part,
	);
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			startSec: next[0].startSec,
			endSec: next[0].endSec,
			...(next.length > 1 ? { parts: next } : { parts: undefined }),
		}),
	};
}

function setSchedule(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const channelId = str(body.channelId, 80);
	if (channelId && !findChannel(data, channelId))
		return fail("Channel not found", 404);
	const raw =
		body.scheduledFor == null || body.scheduledFor === ""
			? ""
			: str(body.scheduledFor, 40);
	let scheduledFor: string | null = null;
	let timezone: string | null = null;
	if (raw) {
		const slot = planSlot(raw);
		if (!slot) return fail("Use a date and a time like 2026-10-09T09:00");
		scheduledFor = slot.time ? `${slot.day}T${slot.time}` : slot.day;
		const requested = str(body.timezone, 64);
		timezone = PLAN_TIMEZONES.some((zone) => zone.id === requested)
			? requested
			: DEFAULT_PLAN_TIMEZONE;
	}
	const prev = channelId ? resolveCopy(clip, channelId) : clip.baseCopy;
	const next: SocialChannelCopy = { ...prev, scheduledFor, timezone };
	if (!channelId) {
		return { ok: true, data: replaceClip(data, { ...clip, baseCopy: next }) };
	}
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			copyByChannel: { ...clip.copyByChannel, [channelId]: next },
		}),
	};
}

const CLIP_RATIO_ORDER = ["9:16", "1:1", "4:5", "4:3", "16:9", "21:9"];

export function sortClipRatios(ratios: SocialClipRatio[]): SocialClipRatio[] {
	return ratios.slice().sort((a, b) => {
		const ai = CLIP_RATIO_ORDER.indexOf(a.ratio);
		const bi = CLIP_RATIO_ORDER.indexOf(b.ratio);
		if (ai >= 0 && bi >= 0) return ai - bi;
		if (ai >= 0) return -1;
		if (bi >= 0) return 1;
		return a.ratio.localeCompare(b.ratio);
	});
}

export function clipHasTemplate(
	clip: Pick<SocialClip, "templateId" | "ratios" | "revisions">,
	templateId: string,
): boolean {
	if (!templateId) return false;
	if (clip.templateId === templateId) return true;
	if ((clip.ratios ?? []).some((item) => item.templateId === templateId))
		return true;
	return (clip.revisions ?? []).some((item) => item.templateId === templateId);
}

function readRatios(raw: unknown): SocialClipRatio[] {
	if (!Array.isArray(raw)) return [];
	const ratios: SocialClipRatio[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const ratio = str(row.ratio, 20);
		const templateId = str(row.templateId, 80);
		if (!ratio || !templateId) continue;
		if (ratios.some((entry) => entry.ratio === ratio)) continue;
		ratios.push({ ratio, templateId });
		if (ratios.length === 8) break;
	}
	return sortClipRatios(ratios);
}

function setClipTemplate(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const templateId = str(body.templateId, 80) || null;
	return { ok: true, data: replaceClip(data, { ...clip, templateId }) };
}

function setClipRatios(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const ratios = readRatios(body.ratios);
	const templateId = str(body.templateId, 80) || ratios[0]?.templateId || null;
	if (!templateId) return fail("templateId is required");
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			templateId,
			...(ratios.length > 0 ? { ratios } : { ratios: undefined }),
		}),
	};
}

function addRevision(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const channelId = str(body.channelId, 80);
	if (channelId && !findChannel(data, channelId))
		return fail("Channel not found", 404);
	const prev = channelId ? resolveCopy(clip, channelId) : clip.baseCopy;
	const title = str(body.title, 200) || prev.title || clip.title;
	const description =
		body.description === undefined
			? prev.description
			: str(body.description, 4000);
	const tags =
		body.hashtags === undefined ? prev.hashtags : hashtags(body.hashtags);
	const templateId =
		body.templateId === undefined
			? clip.templateId
			: str(body.templateId, 80) || null;
	const editedFrom = str(body.editedTemplateId, 80);
	const now = new Date().toISOString();
	const archived: SocialRevision = {
		id: clip.versionId || newSocialId(),
		createdAt: clip.versionCreatedAt || now,
		authorName: clip.versionAuthor || "",
		templateId: editedFrom || clip.templateId,
		...(clip.ratios && clip.ratios.length > 0 ? { ratios: clip.ratios } : {}),
		exportUrl: clip.exportUrl,
		title: prev.title || clip.title,
		description: prev.description,
		hashtags: prev.hashtags,
		note: str(body.note, 500) || `Round ${clipRevisions(clip).length + 1}`,
	};
	const ratios = editedFrom
		? (clip.ratios ?? []).map((item) =>
				item.templateId === editedFrom
					? { ...item, templateId: templateId || item.templateId }
					: item,
			)
		: clip.ratios;
	const nextTemplateId =
		editedFrom && clip.templateId && clip.templateId !== editedFrom
			? clip.templateId
			: templateId;
	const nextCopy: SocialChannelCopy = {
		...prev,
		title,
		description,
		hashtags: tags,
	};
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			title,
			templateId: nextTemplateId,
			...(ratios && ratios.length > 0 ? { ratios } : {}),
			exportUrl: null,
			versionId: newSocialId(),
			versionAuthor: str(body.authorName, 80),
			versionCreatedAt: now,
			revisions: [...clipRevisions(clip), archived],
			baseCopy: channelId ? clip.baseCopy : nextCopy,
			copyByChannel: channelId
				? { ...clip.copyByChannel, [channelId]: nextCopy }
				: clip.copyByChannel,
		}),
	};
}

function approveVersion(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const revisionId = str(body.revisionId, 80);
	if (!revisionId || revisionId === clip.versionId) {
		return {
			ok: true,
			data: replaceClip(data, { ...clip, status: "approved" }),
		};
	}
	const revisions = clipRevisions(clip);
	const chosen = revisions.find((item) => item.id === revisionId);
	if (!chosen) return fail("Version not found", 404);
	const now = new Date().toISOString();
	const copy = clip.baseCopy;
	const archived: SocialRevision = {
		id: clip.versionId || newSocialId(),
		createdAt: clip.versionCreatedAt || now,
		authorName: clip.versionAuthor || "",
		templateId: clip.templateId,
		...(clip.ratios && clip.ratios.length > 0 ? { ratios: clip.ratios } : {}),
		exportUrl: clip.exportUrl,
		title: copy.title || clip.title,
		description: copy.description,
		hashtags: copy.hashtags,
		note: "",
	};
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			status: "approved",
			title: chosen.title || clip.title,
			templateId: chosen.templateId,
			...(chosen.ratios && chosen.ratios.length > 0
				? { ratios: chosen.ratios }
				: {}),
			exportUrl: chosen.exportUrl,
			versionId: chosen.id,
			versionAuthor: chosen.authorName,
			versionCreatedAt: chosen.createdAt,
			revisions: [
				...revisions.filter((item) => item.id !== chosen.id),
				archived,
			],
			baseCopy: {
				...copy,
				title: chosen.title || copy.title,
				description: chosen.description,
				hashtags: chosen.hashtags,
			},
		}),
	};
}

function readFinishedVideos(raw: unknown): SocialFinishedVideo[] {
	if (!Array.isArray(raw)) return [];
	const videos: SocialFinishedVideo[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const video = item as Partial<SocialFinishedVideo>;
		const url = str(video.url, 2000);
		const templateId = str(video.templateId, 80);
		if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
		if (!templateId) continue;
		videos.push({
			templateId,
			ratio: str(video.ratio, 20) || null,
			url,
			title: str(video.title, 200) || "Finished video",
		});
		if (videos.length === 8) break;
	}
	return videos;
}

function setFinishedVideo(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const templateId = str(body.templateId, 80);
	const ratio = str(body.ratio, 20) || null;
	let videos = readFinishedVideos(clip.finishedVideos);
	if (body.remove === true) {
		videos = templateId
			? videos.filter(
					(video) => video.templateId !== templateId || video.ratio !== ratio,
				)
			: [];
	} else {
		const url = str(body.url, 2000);
		if (!url.startsWith("http://") && !url.startsWith("https://")) {
			return fail("A finished video needs an http URL");
		}
		if (!templateId) return fail("templateId is required");
		const next: SocialFinishedVideo = {
			templateId,
			ratio,
			url,
			title: str(body.title, 200) || "Finished video",
		};
		videos = [
			...videos.filter(
				(video) => video.templateId !== templateId || video.ratio !== ratio,
			),
			next,
		].slice(0, 8);
	}
	return {
		ok: true,
		data: replaceClip(data, {
			...clip,
			finishedVideos: videos.length > 0 ? videos : undefined,
		}),
	};
}

function setExportUrl(data: SocialBoardData, body: Op): SocialOpResult {
	const clip = findClip(data, str(body.clipId, 80));
	if (!clip) return fail("Clip not found", 404);
	const exportUrl = str(body.exportUrl, 2000);
	if (!exportUrl) return fail("exportUrl is required");
	return { ok: true, data: replaceClip(data, { ...clip, exportUrl }) };
}

function markPosted(data: SocialBoardData, body: Op): SocialOpResult {
	const clipId = str(body.clipId, 80);
	const channelId = str(body.channelId, 80);
	const gate = canPost(data, clipId, channelId);
	if (!gate.ok) return gate;
	const postedAt = str(body.postedAt, 40) || new Date().toISOString();
	const ghlPostId = str(body.ghlPostId, 80) || null;
	return {
		ok: true,
		data: replaceClip(data, {
			...gate.clip,
			copyByChannel: {
				...gate.clip.copyByChannel,
				[channelId]: { ...gate.copy, postedAt, ghlPostId },
			},
		}),
	};
}

function replaceClip(data: SocialBoardData, clip: SocialClip): SocialBoardData {
	return {
		...data,
		clips: data.clips.map((c) => (c.id === clip.id ? clip : c)),
	};
}

function replaceChannel(
	data: SocialBoardData,
	channel: SocialChannel,
): SocialBoardData {
	return {
		...data,
		channels: data.channels.map((c) => (c.id === channel.id ? channel : c)),
	};
}

function normaliseChannel(raw: unknown): SocialChannel | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const channel = raw as Partial<SocialChannel>;
	const id = str(channel.id, 80);
	const displayName = str(channel.displayName, 120);
	const platform = str(channel.platform, 40);
	if (!id || !displayName || !platform) return null;
	const comments = Array.isArray(channel.comments)
		? channel.comments.flatMap((item) => {
				const comment = normaliseComment(item, id);
				return comment ? [comment] : [];
			})
		: [];
	return {
		id,
		platform,
		displayName,
		profileUrl: str(channel.profileUrl, 500),
		connectionId: str(channel.connectionId, 80) || null,
		brandKit: channel.brandKit ? parseBrandGuide(channel.brandKit) : null,
		intro: assetOrNull(channel.intro),
		outro: assetOrNull(channel.outro),
		transition: str(channel.transition, 120),
		postName: str(channel.postName, 200),
		defaultTitle: str(channel.defaultTitle, 200),
		defaultDescription: str(channel.defaultDescription, 2000),
		defaultHashtags: hashtags(channel.defaultHashtags),
		goal: str(channel.goal, 2000),
		sendLink: str(channel.sendLink, 2000),
		followers: str(channel.followers, 40),
		callToAction: str(channel.callToAction, 200),
		comments,
	};
}

function normaliseComment(
	raw: unknown,
	channelId: string,
): SocialComment | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const comment = raw as Partial<SocialComment>;
	const authorName = str(comment.authorName, 80);
	const body = str(comment.body, 4000);
	if (!authorName || !body) return null;
	const target = comment.target;
	return {
		id: str(comment.id, 80) || newSocialId(),
		authorName,
		body,
		createdAt: str(comment.createdAt, 40) || new Date().toISOString(),
		target:
			target === "copy" ||
			target === "intro" ||
			target === "outro" ||
			target === "destination"
				? target
				: "clip",
		channelId: str(comment.channelId, 80) || channelId,
	};
}

function readPipelineLinks(raw: unknown): SocialPipelineLink[] {
	if (!Array.isArray(raw)) return [];
	const links: SocialPipelineLink[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Partial<SocialPipelineLink>;
		const userId = str(row.userId, 80);
		const pipelineId = str(row.pipelineId, 80);
		if (!userId || !pipelineId) continue;
		const without = links.filter((link) => link.userId !== userId);
		without.push({ userId, pipelineId });
		links.length = 0;
		links.push(...without);
	}
	return links;
}

export function rememberPipelineLink(
	links: SocialPipelineLink[],
	next: SocialPipelineLink,
): SocialPipelineLink[] {
	return readPipelineLinks([...links, next]);
}

export function normaliseSocialData(raw: unknown): SocialBoardData {
	const base = defaultSocialData();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const o = raw as Record<string, unknown>;
	return {
		brandKit: parseBrandGuide(o.brandKit),
		salesMessaging: o.salesMessaging === true,
		sendLink: str(o.sendLink, 2000),
		audience: str(o.audience, 2000),
		callToAction: str(o.callToAction, 200),
		letter: str(o.letter, 8000),
		showFinishedVideos: o.showFinishedVideos === true,
		nextBillingDate: billingDate(o.nextBillingDate),
		showNextBillingDate:
			o.showNextBillingDate === true && billingDate(o.nextBillingDate) !== null,
		channels: Array.isArray(o.channels)
			? o.channels.flatMap((channel) => {
					const next = normaliseChannel(channel);
					return next ? [next] : [];
				})
			: [],
		sources: Array.isArray(o.sources)
			? o.sources.filter((s): s is SocialSource => !!s && typeof s === "object")
			: [],
		contentLinks: readContentLinks(o.contentLinks),
		clips: Array.isArray(o.clips)
			? o.clips.filter((c): c is SocialClip => !!c && typeof c === "object")
			: [],
		pipelineLinks: readPipelineLinks(o.pipelineLinks),
	};
}

export async function getSocialBoard(
	supabase: SupabaseClient,
	id: string,
): Promise<Omit<SocialBoardRow, "editor"> | null> {
	const { data, error } = await supabase
		.from("social_boards")
		.select("id, title, data, created_at, updated_at")
		.eq("id", id)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) return null;
	return {
		id: data.id as string,
		title: (data.title as string) ?? "",
		data: normaliseSocialData(data.data),
		created_at: data.created_at as string,
		updated_at: data.updated_at as string,
	};
}
