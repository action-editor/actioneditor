/**
 * The rules of HighLevel workflow triggers and actions, with no I/O: what a
 * subscription webhook says, which events a changed row makes, whether a
 * subscription's filters take an event, the run limits, and how an action's
 * form becomes a tool call and a tool's result becomes the action's answer.
 * test/highlevel-workflows.test.ts covers it.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { DEFAULT_TALKING_VOICE_ID } from "@/lib/avatar/voice";
import { videosOfRun } from "@/lib/pipeline/agent/render-tools";
import { wasApproved } from "@/lib/pipeline/approval";
import { type CopyLayer, readCopy, resolveCopy, toTagList } from "@/lib/posting/copy";
import { normalizePlatform } from "@/lib/posting/types";
import { siteName } from "@/lib/site/name";
import { platformsToWrite } from "@/lib/social/copy-platforms";
import { ACTION_BRANCHES, type ActionBranch, UPCOMING_MINUTES } from "./catalog";

// ── Secrets ─────────────────────────────────────────────────────────────────

export const WORKFLOW_SECRET_HEADER = "x-ae-workflow-secret";

/**
 * Whether the header holds the configured secret. False when either is missing.
 * Both are hashed first, so the comparison takes the same time whatever was
 * sent: neither the secret's length nor how much of it matched shows.
 */
export function secretMatches(given: string | null | undefined, expected: string | null | undefined): boolean {
	if (!given || !expected) return false;
	const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
	return timingSafeEqual(digest(given), digest(expected));
}

// ── Subscriptions ───────────────────────────────────────────────────────────

export interface SubscriptionFilter {
	field: string;
	operator: string;
	value: unknown;
}

export interface SubscriptionChange {
	eventType: "CREATED" | "UPDATED" | "DELETED";
	/** HighLevel's id for this trigger in this workflow. */
	subscriptionId: string;
	triggerKey: string;
	targetUrl: string | null;
	filters: SubscriptionFilter[];
	locationId: string;
	companyId: string | null;
	workflowId: string | null;
}

function str(v: unknown): string | null {
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** HighLevel's subscription webhook body, or null when it is not one. */
export function parseSubscriptionChange(body: unknown): SubscriptionChange | null {
	if (!body || typeof body !== "object") return null;
	const b = body as { triggerData?: Record<string, unknown>; extras?: Record<string, unknown>; meta?: Record<string, unknown> };
	const t = b.triggerData ?? {};
	const extras = b.extras ?? {};
	const eventType = str(t.eventType)?.toUpperCase();
	if (eventType !== "CREATED" && eventType !== "UPDATED" && eventType !== "DELETED") return null;
	const subscriptionId = str(t.id);
	const triggerKey = str(t.key) ?? str(b.meta?.key);
	const locationId = str(extras.locationId);
	if (!subscriptionId || !triggerKey || !locationId) return null;
	const targetUrl = str(t.targetUrl);
	if (eventType !== "DELETED" && !targetUrl) return null;
	const filters: SubscriptionFilter[] = [];
	for (const f of Array.isArray(t.filters) ? t.filters : []) {
		if (!f || typeof f !== "object") continue;
		const field = str((f as Record<string, unknown>).field);
		if (!field) continue;
		filters.push({
			field,
			operator: str((f as Record<string, unknown>).operator) ?? "==",
			value: (f as Record<string, unknown>).value,
		});
	}
	return {
		eventType,
		subscriptionId,
		triggerKey,
		targetUrl,
		filters,
		locationId,
		companyId: str(extras.companyId),
		workflowId: str(extras.workflowId),
	};
}

/** Only HighLevel's own addresses may be fired at: a stored targetUrl never sends us elsewhere. */
export function isHighLevelTargetUrl(url: string): boolean {
	try {
		const u = new URL(url);
		if (u.protocol !== "https:") return false;
		const host = u.hostname.toLowerCase();
		return (
			host === "services.leadconnectorhq.com" ||
			host.endsWith(".leadconnectorhq.com") ||
			host.endsWith(".gohighlevel.com") ||
			host.endsWith(".msgsndr.com")
		);
	} catch {
		return false;
	}
}

function asList(v: unknown): string[] {
	if (Array.isArray(v)) return v.map((x) => String(x));
	if (v === null || v === undefined || v === "") return [];
	return [String(v)];
}

/**
 * Whether an event's payload passes a subscription's filters. A filter with no
 * value passes everything; a list value passes when the field is any of it.
 */
export function matchesFilters(filters: readonly SubscriptionFilter[], payload: Record<string, unknown>): boolean {
	for (const f of filters) {
		// Under any of its names: the filter says "google" and an account is stored as "google_business".
		const spelled = f.field === "platform" ? normalizePlatform : (value: string) => value;
		const wanted = asList(f.value).map(spelled);
		if (wanted.length === 0) continue;
		const have = spelled(String(payload[f.field] ?? ""));
		const op = f.operator.toLowerCase();
		const hit = wanted.includes(have);
		if (op === "!=" || op === "not_in" || op === "is_not") {
			if (hit) return false;
		} else if (op === "contains") {
			if (!wanted.some((w) => have.toLowerCase().includes(w.toLowerCase()))) return false;
		} else if (!hit) {
			return false;
		}
	}
	return true;
}

// ── Events ──────────────────────────────────────────────────────────────────

/** One thing that happened to an account, ready to fire at matching subscriptions. */
export interface WorkflowEvent {
	trigger: string;
	userId: string;
	/** Unique per trigger and occurrence: a fire happens once per subscription and dedupe key. */
	dedupe: string;
	payload: Record<string, unknown>;
}

function num(v: unknown): number | null {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : null;
}

function event(trigger: string, userId: string, dedupe: string, occurredAt: string, fields: Record<string, unknown>): WorkflowEvent {
	return { trigger, userId, dedupe: `${trigger}:${dedupe}`, payload: { event: trigger, occurredAt, ...fields } };
}

export interface QueueRow {
	id: string;
	user_id: string;
	status: string;
	pipeline_id: string | null;
	template_id: string | null;
	clip_title: string | null;
	start_sec: number | string | null;
	end_sec: number | string | null;
	preview_link: string | null;
	trimmed_video_url: string | null;
	scheduled_for: string | null;
	social_meta: Record<string, unknown> | null;
	post_result: Record<string, unknown> | null;
	error: string | null;
	updated_at: string;
}

/** The caption a queued video carries, from its general social copy. */
export function captionOf(meta: Record<string, unknown> | null): string {
	if (!meta) return "";
	const general = (meta.general && typeof meta.general === "object" ? meta.general : meta) as Record<string, unknown>;
	const parts = [general.description, general.caption, general.title].map((v) => (typeof v === "string" ? v : ""));
	return parts.find((p) => p.trim()) ?? "";
}

interface PostResultEntry {
	accountId?: string;
	platform?: string;
	ok?: boolean;
	error?: string;
	postId?: string;
	url?: string;
	postUrl?: string;
}

function postResults(row: QueueRow): PostResultEntry[] {
	const r = row.post_result?.results;
	return Array.isArray(r) ? (r.filter((x) => x && typeof x === "object") as PostResultEntry[]) : [];
}

/** The events a queue row's current state stands for. An approval or a rejection is noted where it is made (approvalEvent, rejectionEvent). */
export function queueRowEvents(row: QueueRow): WorkflowEvent[] {
	const at = row.updated_at;
	const start = num(row.start_sec);
	const end = num(row.end_sec);
	const base = {
		videoId: row.id,
		title: row.clip_title ?? "",
		pipelineId: row.pipeline_id ?? "",
	};
	const out: WorkflowEvent[] = [];
	if (row.status === "reviewing") {
		out.push(
			event("video_ready_for_review", row.user_id, row.id, at, {
				...base,
				templateId: row.template_id ?? "",
				previewUrl: row.preview_link ?? row.trimmed_video_url ?? "",
				thumbnailUrl: "",
				durationSec: start !== null && end !== null ? Math.max(0, end - start) : null,
			}),
		);
	}
	if (row.status === "posted") {
		for (const r of postResults(row)) {
			if (r.ok === false) continue;
			out.push(
				event("post_published", row.user_id, `${row.id}:${r.accountId ?? r.platform ?? ""}`, at, {
					postId: row.id,
					platform: r.platform ?? "",
					accountId: r.accountId ?? "",
					accountName: "",
					postUrl: r.postUrl ?? r.url ?? "",
					caption: captionOf(row.social_meta),
					videoId: row.id,
				}),
			);
		}
	}
	if (row.status === "failed") {
		const failed = postResults(row).filter((r) => r.ok === false);
		const entries = failed.length > 0 ? failed : [{ platform: "", error: row.error ?? "" } as PostResultEntry];
		for (const r of entries) {
			out.push(
				event("post_failed", row.user_id, `${row.id}:${r.accountId ?? r.platform ?? ""}:${at}`, at, {
					postId: row.id,
					platform: r.platform ?? "",
					accountId: r.accountId ?? "",
					accountName: "",
					error: r.error || row.error || "",
					videoId: row.id,
				}),
			);
		}
	}
	return out;
}

/** A queue row as it was when somebody decided on it. */
export type DecidedRow = Pick<QueueRow, "id" | "user_id" | "status" | "clip_title" | "pipeline_id"> & { post_result?: unknown };

const decisionEvent = (row: DecidedRow, decision: "approved" | "rejected", dedupe: string, decidedBy: string, now: Date) =>
	event("video_reviewed", row.user_id, dedupe, now.toISOString(), {
		videoId: row.id,
		title: row.clip_title ?? "",
		pipelineId: row.pipeline_id ?? "",
		decision,
		decidedBy,
		note: "",
	});

/** A queue row that was rejected (removed while waiting for review or approved). */
export function rejectionEvent(row: DecidedRow, decidedBy: string, now: Date): WorkflowEvent | null {
	if (!["pending", "trimming", "reviewing", "approved"].includes(row.status)) return null;
	return decisionEvent(row, "rejected", `${row.id}:rejected`, decidedBy, now);
}

/** A queue row that was let out of review. `row`: as it was before. One video is approved once, also when it goes back to review in between. */
export function approvalEvent(row: DecidedRow, decidedBy: string, now: Date): WorkflowEvent | null {
	return wasApproved(row) ? null : decisionEvent(row, "approved", row.id, decidedBy, now);
}

/**
 * The upcoming-post event a scheduled row is due for now: the smallest window
 * (15 minutes, 1 hour, 1 day) the time left falls in, or null.
 */
export function upcomingEvent(
	row: Pick<QueueRow, "id" | "user_id" | "status" | "scheduled_for" | "clip_title" | "preview_link"> & {
		platforms?: string[];
	},
	now: Date,
): WorkflowEvent | null {
	if (row.status !== "scheduled" || !row.scheduled_for) return null;
	const at = Date.parse(row.scheduled_for);
	if (!Number.isFinite(at)) return null;
	const left = (at - now.getTime()) / 60_000;
	if (left <= 0) return null;
	const window = UPCOMING_MINUTES.find((m) => left <= m);
	if (window === undefined) return null;
	return event("post_upcoming", row.user_id, `${row.id}:${row.scheduled_for}:${window}`, now.toISOString(), {
		postId: row.id,
		platform: (row.platforms ?? [])[0] ?? "",
		title: row.clip_title ?? "",
		scheduledAt: new Date(at).toISOString(),
		previewUrl: row.preview_link ?? "",
		minutesBefore: String(window),
	});
}

export interface JobRow {
	id: string;
	user_id: string;
	tool: string;
	status: string;
	args: Record<string, unknown> | null;
	result: Record<string, unknown> | null;
	error: string | null;
	finished_at: string | null;
	updated_at: string;
}

const RENDER_FORMAT: Record<string, string> = {
	template_render_video: "video",
	template_render_gif: "gif",
	template_render_image: "image",
};

/** The jobs whose end is a trigger. */
export const EVENT_JOB_TOOLS = [...Object.keys(RENDER_FORMAT), "clip_generate_ideas", "source_transcribe"] as const;

/** The first file address a tool's result carries. */
export function readFileUrl(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const r = result as Record<string, unknown>;
	for (const k of ["videoUrl", "fileUrl", "gifUrl", "imageUrl", "audioUrl", "url", "publicUrl", "outputUrl"]) {
		if (typeof r[k] === "string" && r[k]) return r[k] as string;
	}
	for (const k of ["previews", "files", "outputs"]) {
		const list = r[k];
		if (Array.isArray(list)) for (const x of list) {
			const u = readFileUrl(x);
			if (u) return u;
		}
	}
	return "";
}

export interface ClipIdea {
	title: string;
	startSec: number | null;
	endSec: number | null;
	score: number | null;
}

/** Clip ideas from clip_generate_ideas' result, in one shape. */
export function readClipIdeas(result: unknown): ClipIdea[] {
	if (!result || typeof result !== "object") return [];
	const r = result as Record<string, unknown>;
	const list = [r.ideas, r.clips, r.clipIdeas].find(Array.isArray) as unknown[] | undefined;
	if (!list) return [];
	return list
		.filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
		.map((x) => ({
			title: String(x.title ?? x.headline ?? ""),
			startSec: num(x.startSec ?? x.start ?? x.start_sec),
			endSec: num(x.endSec ?? x.end ?? x.end_sec),
			score: num(x.score),
		}));
}

/** The event a finished job stands for, or null. */
export function jobEvent(row: JobRow): WorkflowEvent | null {
	if (row.status !== "done" && row.status !== "error") return null;
	const at = row.finished_at ?? row.updated_at;
	const args = row.args ?? {};
	const result = row.result ?? {};
	const format = RENDER_FORMAT[row.tool];
	if (format) {
		return event("render_finished", row.user_id, row.id, at, {
			jobId: row.id,
			templateId: String(args.templateId ?? ""),
			status: row.status === "done" ? "done" : "failed",
			format,
			fileUrl: row.status === "done" ? readFileUrl(result) : "",
			durationSec: num(result.durationSec ?? result.duration),
			error: row.status === "error" ? (row.error ?? "") : "",
		});
	}
	if (row.status !== "done") return null;
	if (row.tool === "clip_generate_ideas") {
		const ideas = readClipIdeas(result);
		return event("clip_ideas_ready", row.user_id, row.id, at, {
			jobId: row.id,
			sourceId: String(args.fileId ?? ""),
			pipelineId: String(args.pipelineId ?? ""),
			count: ideas.length,
			ideas,
		});
	}
	if (row.tool === "source_transcribe") {
		return event("source_transcribed", row.user_id, row.id, at, {
			jobId: row.id,
			sourceId: String(args.fileId ?? ""),
			title: String(args.name ?? ""),
			wordCount: num(result.wordCount),
			durationSec: num(result.durationSec),
			textPreview: typeof result.textPreview === "string" ? result.textPreview : "",
		});
	}
	return null;
}

export interface RssItemRow {
	id: string;
	feed_id: string;
	title: string | null;
	item_url: string | null;
	published_at: string | null;
	body_text: string | null;
	created_at: string;
}

export function feedItemEvent(item: RssItemRow, feed: { user_id: string; title: string | null; url: string }): WorkflowEvent {
	return event("feed_item_new", feed.user_id, item.id, item.created_at, {
		feedId: item.feed_id,
		feedName: feed.title ?? feed.url,
		itemTitle: item.title ?? "",
		itemUrl: item.item_url ?? "",
		summary: (item.body_text ?? "").slice(0, 500),
		publishedAt: item.published_at ?? "",
	});
}

export interface PlanRow {
	id: string;
	user_id: string;
	product_id: string;
	status: string;
	current_period_end: string | null;
	started_at: string | null;
	cancelled_at: string | null;
	reminder_period_end: string | null;
	reminder_days: number | null;
	updated_at: string;
}

/** The plan events a subscription row's state stands for. */
export function planEvents(row: PlanRow): WorkflowEvent[] {
	const out: WorkflowEvent[] = [];
	const fields = (change: string) => ({ plan: row.product_id, change, periodEnd: row.current_period_end ?? "" });
	const at = row.updated_at;
	if (row.status === "active") {
		const started = row.started_at ? Date.parse(row.started_at) : Number.NaN;
		const fresh = Number.isFinite(started) && Date.parse(at) - started < 15 * 60_000;
		const change = fresh ? "started" : "renewed";
		out.push(event("plan_changed", row.user_id, `${row.id}:${change}:${row.current_period_end ?? ""}`, at, fields(change)));
	} else if (row.status === "past_due") {
		out.push(event("plan_changed", row.user_id, `${row.id}:payment_failed:${row.current_period_end ?? ""}`, at, fields("payment_failed")));
	} else if (row.status === "cancelled" || row.status === "expired") {
		out.push(event("plan_changed", row.user_id, `${row.id}:cancelled`, at, fields("cancelled")));
	}
	if (row.reminder_days !== null && row.reminder_period_end) {
		out.push(
			event("plan_changed", row.user_id, `${row.id}:ending:${row.reminder_period_end}:${row.reminder_days}`, at, fields("ending")),
		);
	}
	return out;
}

/** The storage event an account's use stands for this month, or null under 80%. */
export function storageEvent(userId: string, usedBytes: number, limitBytes: number, now: Date): WorkflowEvent | null {
	if (!(limitBytes > 0)) return null;
	const percent = Math.round((usedBytes / limitBytes) * 100);
	const level = percent >= 95 ? 95 : percent >= 80 ? 80 : null;
	if (level === null) return null;
	const month = now.toISOString().slice(0, 7);
	return event("storage_threshold", userId, `${userId}:${level}:${month}`, now.toISOString(), {
		usedBytes,
		limitBytes,
		percent,
		level: String(level),
	});
}

// ── Limits ──────────────────────────────────────────────────────────────────

export interface LimitRow {
	company_id: string | null;
	location_id: string | null;
	user_id: string | null;
	monthly_runs: number | null;
}

export interface EffectiveLimits {
	location: number | null;
	user: number | null;
}

/**
 * The limits that apply to one run: the agency's (company) rows win over the
 * location's; a row without a user is the location's total, one with a user
 * that person's share.
 */
export function effectiveLimits(
	rows: readonly LimitRow[],
	at: { companyId: string | null; locationId: string; userId: string },
): EffectiveLimits {
	const pick = (forUser: boolean): number | null => {
		const matchesUser = (r: LimitRow) => (forUser ? r.user_id === at.userId : r.user_id === null);
		const company = at.companyId ? rows.find((r) => r.company_id === at.companyId && !r.location_id && matchesUser(r)) : undefined;
		if (company && company.monthly_runs !== null) return company.monthly_runs;
		const location = rows.find((r) => r.location_id === at.locationId && matchesUser(r));
		return location?.monthly_runs ?? null;
	};
	return { location: pick(false), user: pick(true) };
}

/** Null when the run may go ahead; otherwise why not, in words for the workflow. */
export function limitRefusal(limits: EffectiveLimits, used: { location: number; user: number }): string | null {
	if (limits.location !== null && used.location >= limits.location) {
		return `This location's limit of ${limits.location} workflow runs this month is reached.`;
	}
	if (limits.user !== null && used.user >= limits.user) {
		return `This account's limit of ${limits.user} workflow runs this month is reached.`;
	}
	return null;
}

/** The first instant of the month `now` is in, UTC. */
export function monthStart(now: Date): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

// ── Actions ─────────────────────────────────────────────────────────────────

export interface ActionCall {
	data: Record<string, unknown>;
	locationId: string;
	contactId: string | null;
	workflowId: string | null;
	extras: Record<string, unknown>;
}

/**
 * The developer portal's "Test your request" (and a marketplace reviewer's)
 * posts only the typed field values: no data, extras or meta. A workflow's
 * real call always carries extras, so only that bare shape counts as a test.
 */
export function isPortalTest(body: unknown): boolean {
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	return !("extras" in body) && !("data" in body) && !("meta" in body);
}

export const PORTAL_TEST_NOTE = "Test call from the HighLevel developer portal: no location was sent, so nothing ran. This is the sample reply.";

/** HighLevel's action body, or null when it names no location. */
export function parseActionCall(body: unknown): ActionCall | null {
	if (!body || typeof body !== "object") return null;
	const b = body as { data?: unknown; extras?: unknown };
	const extras = b.extras && typeof b.extras === "object" ? (b.extras as Record<string, unknown>) : {};
	const locationId = str(extras.locationId);
	if (!locationId) return null;
	return {
		data: b.data && typeof b.data === "object" && !Array.isArray(b.data) ? (b.data as Record<string, unknown>) : {},
		locationId,
		contactId: str(extras.contactId),
		workflowId: str(extras.workflowId),
		extras,
	};
}

/** A form value as text ("" when empty). */
export function text(v: unknown): string {
	if (typeof v === "string") return v.trim();
	if (typeof v === "number" && Number.isFinite(v)) return String(v);
	return "";
}

/** A form value as a list: a multi-select's array, or a comma list typed in. */
export function list(v: unknown): string[] {
	if (Array.isArray(v)) return v.map((x) => text(typeof x === "object" && x ? (x as { value?: unknown }).value : x)).filter(Boolean);
	return text(v)
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/** The languages a Translate step asks for, each once. */
export function languagesOf(data: Record<string, unknown>): string[] {
	return [...new Set(list(data.languages).map((code) => code.toLowerCase()))];
}

/** What is to be translated in such a step. Not into the language the text is in: that one is given back as it is (actionOutput). */
export function translationWork(data: Record<string, unknown>): { text: string; source: string; languages: string[] } {
	const source = text(data.source).toLowerCase();
	return { text: text(data.text), source, languages: languagesOf(data).filter((code) => code !== source) };
}

function toggle(v: unknown): boolean {
	return v === true || v === "true" || v === "1" || v === 1 || v === "yes" || v === "on";
}

export interface ToolStep {
	tool: string;
	args: Record<string, unknown>;
}

/** What a library row needs for the transcript and clip tools. */
export function sourceRef(item: { id: string; source: string; source_id: string | null; url: string; media_type: string; name: string }) {
	const highLevel = item.source === "ghl" && !!item.source_id;
	return {
		provider: highLevel ? "HighLevel" : "url",
		fileId: highLevel ? (item.source_id as string) : item.id,
		url: item.url,
		mediaType: item.media_type,
		name: item.name,
	};
}

export class ActionInputError extends Error {}

/**
 * The tool call(s) an action's form becomes, for the actions that are a plain
 * mapping. post_video, add_source, generate_clip_ideas and account_status need
 * a lookup first and are planned in actions.ts.
 */
export function planToolSteps(key: string, data: Record<string, unknown>): ToolStep[] {
	const need = (field: string, label: string): string => {
		const v = text(data[field]);
		if (!v) throw new ActionInputError(`${label} is required.`);
		return v;
	};
	switch (key) {
		case "render_template": {
			const templateId = need("templateId", "Template");
			const format = text(data.format) || "mp4";
			const quality = text(data.quality);
			if (format === "gif") return [{ tool: "template_render_gif", args: { templateId, ...(quality ? { quality } : {}) } }];
			if (format === "png" || format === "image") return [{ tool: "template_render_image", args: { templateId, format: "png" } }];
			return [{ tool: "template_render_video", args: { templateId, ...(quality ? { outputQuality: quality } : {}) } }];
		}
		case "generate_pipeline_videos": {
			const pipelineId = need("pipelineId", "Pipeline");
			const count = num(data.count);
			if (count !== null && count >= 1) {
				return [{ tool: "generate_run", args: { pipelineId, mode: "range", fromRow: 1, toRow: Math.floor(count) } }];
			}
			return [{ tool: "generate_run", args: { pipelineId, mode: "all" } }];
		}
		case "review_video": {
			const id = need("videoId", "Video id");
			const decision = text(data.decision).toLowerCase();
			if (decision.startsWith("rej")) return [{ tool: "queue_reject", args: { id } }];
			if (!decision.startsWith("app")) throw new ActionInputError("Decision must be approve or reject.");
			const accountIds = list(data.accountIds);
			// The person set the step up to approve: their own yes (lib/mcp/approval.ts).
			return [{ tool: "queue_approve", args: { id, ...(accountIds.length ? { accountIds } : {}), userApproved: true } }];
		}
		case "write_social_copy": {
			const queueItemId = need("videoId", "Video id");
			const named = list(data.platforms);
			const platforms = named.length ? platformsToWrite(named) : [];
			if (named.length && platforms.length === 0) throw new ActionInputError(`${siteName()} writes no captions for ${named.join(", ")}. Pick platforms from the list.`);
			return [{ tool: "generate_social_meta", args: { queueItemId, ...(platforms.length ? { platforms } : {}) } }];
		}
		case "narrate": {
			const t = need("text", "Text");
			// The Voice field is optional, and the tool speaks only with a voice it is given: the app's own default.
			const voiceId = text(data.voiceId) || DEFAULT_TALKING_VOICE_ID;
			const speed = num(data.speed);
			return [
				{
					tool: "ai_preview_voice",
					args: { text: t.slice(0, NARRATION_CHARACTERS), voiceId, ...(speed !== null ? { speed } : {}) },
				},
			];
		}
		case "translate": {
			need("text", "Text");
			if (languagesOf(data).length === 0) throw new ActionInputError("Pick at least one language.");
			const { text: t, source, languages } = translationWork(data);
			return languages.map((target) => ({ tool: "translate", args: { text: t, target, ...(source ? { source } : {}) } }));
		}
		case "run_saved_call":
			return [{ tool: "scheduled_call", args: { op: "run_now", scheduledId: need("scheduledId", "Saved call") } }];
		default:
			throw new ActionInputError(`No plain mapping for ${key}.`);
	}
}

/** Characters of a text that Narrate speaks. */
export const NARRATION_CHARACTERS = 400;

/** Whether add_source should transcribe what it added. */
export function wantsTranscript(data: Record<string, unknown>): boolean {
	const kind = text(data.mediaType) || "video";
	return toggle(data.transcribe) && (kind === "video" || kind === "audio");
}

/**
 * The text of generate_social_meta's answer that a step passes on: with platforms named, that of the first
 * one the run wrote a caption for (General then still holds the video's earlier text), else General's.
 * Empty when the run wrote none: the text is then all the video's earlier one. Null when the answer has
 * no copy.
 */
function writtenCopy(result: Record<string, unknown>, named: readonly string[]): CopyLayer | null {
	const meta = result.socialMeta;
	if (!meta || typeof meta !== "object") return null;
	const copy = readCopy(meta as Record<string, unknown>);
	const written = list(result.written);
	// A job from before `written` was answered does not say.
	if (Array.isArray(result.written) && written.length === 0) return {};
	const platforms = named.map((name) => normalizePlatform(name));
	const platform = platforms.find((p) => written.includes(p)) ?? platforms[0];
	return platform ? resolveCopy(copy, platform) : copy.general;
}

/** The one sample of ai_preview_voice's answer that has an audio file: { samples: [{ previewUrl, durationSec }] }, one voice, one sample. */
export function spokenSample(result: Record<string, unknown>): Record<string, unknown> | null {
	const samples = Array.isArray(result.samples) ? (result.samples as unknown[]) : [];
	return samples.find((x): x is Record<string, unknown> => !!x && typeof x === "object" && !!text((x as { previewUrl?: unknown }).previewUrl)) ?? null;
}

/** The audio file of ai_preview_voice's answer. */
export function spokenUrl(result: Record<string, unknown>): string {
	const sample = spokenSample(result);
	return sample ? text(sample.previewUrl) : readFileUrl(result);
}

/** The translations in a result: of the job that makes all of a step's, or of the calls that each made one. */
export function translationsOf(result: unknown): Array<{ language: string; text: string }> {
	const given = (result as { results?: unknown } | null)?.results;
	if (!Array.isArray(given)) return [];
	return given.map((r: { language?: unknown; text?: unknown } | null) => ({ language: text(r?.language), text: text(r?.text) })).filter((r) => r.language && r.text);
}

/** The most lines a step gives of what went wrong in a pipeline's run that made other videos. */
const RUN_PROBLEMS_MAX = 10;

/** What a tool's result answers on a step, by action. */
export function actionOutput(key: string, result: unknown, data: Record<string, unknown>): Record<string, unknown> {
	const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
	switch (key) {
		case "render_template":
			return { status: "done", fileUrl: readFileUrl(r) };
		case "generate_pipeline_videos": {
			const videos = videosOfRun(r);
			// The first one by itself: a later step takes one video.
			const { queueItemId = "", videoUrl = "" } = videos[0] ?? {};
			return {
				status: "done",
				count: videos.length,
				videoId: queueItemId,
				videoUrl,
				videoIds: videos.flatMap((v) => (v.queueItemId ? [v.queueItemId] : [])),
				problems: list(r.errors).slice(0, RUN_PROBLEMS_MAX).join("\n"),
			};
		}
		case "review_video":
			return { videoId: text(data.videoId), status: text(data.decision).toLowerCase().startsWith("rej") ? "rejected" : "approved" };
		case "write_social_copy": {
			const copy = writtenCopy(r, list(data.platforms));
			if (copy) {
				const hashtags = toTagList(copy.hashtags).map((tag) => `#${tag}`).join(" ");
				return { videoId: text(data.videoId), title: text(copy.title), caption: text(copy.caption), hashtags };
			}
			const meta = (r.social_meta ?? r.meta ?? r.copy ?? r) as Record<string, unknown>;
			const general = (meta.general && typeof meta.general === "object" ? meta.general : meta) as Record<string, unknown>;
			const tags = general.hashtags;
			return {
				videoId: text(data.videoId),
				title: text(general.title),
				caption: text(general.description) || text(general.caption),
				hashtags: Array.isArray(tags) ? tags.map(String).join(" ") : text(tags),
			};
		}
		case "generate_clip_ideas": {
			const ideas = readClipIdeas(r);
			return { count: ideas.length, ideas };
		}
		case "narrate":
			return { audioUrl: spokenUrl(r) };
		case "translate": {
			const made = new Map(translationsOf(r).map((t) => [t.language, t.text]));
			// In the order the step names them. One that was not made is the language the text is in: it is given back as it was.
			const results = languagesOf(data).map((language) => ({ language, text: made.get(language) ?? text(data.text) }));
			return { results, text: results[0]?.text ?? "" };
		}
		case "run_saved_call":
			return { result: r };
		default:
			return { result: r };
	}
}

export interface ActionAnswer {
	ok: boolean;
	branchId: ActionBranch;
	reason: string;
	[field: string]: unknown;
}

export function answer(branchId: ActionBranch, fields: Record<string, unknown> = {}, reason = ""): ActionAnswer {
	return { ...fields, ok: branchId === "done", branchId, reason };
}

/** What the list of runs (ghl_workflow_runs) calls a step that has ended, by the branch it answered. */
export const RUN_STATUS = { done: "done", limit_reached: "limit", failed: "failed" } as const satisfies Record<ActionBranch, string>;

export function branchOfRun(status: string): ActionBranch {
	return status === "done" ? "done" : status === "limit" ? "limit_reached" : "failed";
}

/**
 * HighLevel holds the contact at a step that can take long whatever the step's answer says, so one that was answered at
 * once is sent on too (resume.ts), this long after its answer: HighLevel has to have read that first.
 */
export const ANSWERED_WAIT_MS = 5_000;

/**
 * The branch id HighLevel moves the contact along. Each predefined branch in
 * the marketplace app gets an id HighLevel makes up, and every action call
 * lists them (`data.branches: [{ id, name }]`): answer with the id of the
 * branch named like ours (Done, Limit reached, Failed; case and spacing
 * ignored), or one whose id already is ours. Without a match, our own id.
 */
export function highLevelBranchId(ours: ActionBranch, data: unknown): string {
	const branches = (data as { branches?: unknown } | null)?.branches;
	if (!Array.isArray(branches)) return ours;
	const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase().replace(/[^a-z]/g, "") : "");
	const name = norm(ACTION_BRANCHES.find((b) => b.id === ours)?.name);
	const list = branches.filter((b): b is { id: unknown; name?: unknown } => !!b && typeof b === "object" && "id" in b);
	const hit = list.find((b) => b.id === ours) ?? list.find((b) => norm(b.name) === name || norm(b.name) === norm(ours));
	return hit && (typeof hit.id === "string" || typeof hit.id === "number") ? String(hit.id) : ours;
}

/** The branch such an id is, in what another site answered to the same call. Null when it is none of ours. */
export function branchOfId(id: unknown, data: unknown): ActionBranch | null {
	return ACTION_BRANCHES.find((b) => id === b.id || id === highLevelBranchId(b.id, data))?.id ?? null;
}

/** How invokeToolForUser's outcome reads for a workflow step. */
export function classifyInvoke(outcome: { status: number; body: Record<string, unknown> }):
	| { kind: "done"; result: unknown }
	| { kind: "running"; jobId: string }
	| { kind: "limit"; reason: string }
	| { kind: "failed"; reason: string } {
	if (outcome.status === 402) {
		const reply = outcome.body as { askUser?: unknown; error?: unknown; message?: unknown };
		const reason = text(reply.error) || text(reply.message) || text(reply.askUser) || "The account's plan or credits do not cover this.";
		return { kind: "limit", reason };
	}
	if (outcome.status !== 200) {
		return { kind: "failed", reason: text(outcome.body.error) || `Failed (${outcome.status}).` };
	}
	const result = outcome.body.result as Record<string, unknown> | null | undefined;
	// "started" is a saved call's word for it (scheduled_call run_now): its job has only been put in line.
	if (result && typeof result === "object" && (result.status === "running" || result.status === "started") && typeof result.jobId === "string") {
		return { kind: "running", jobId: result.jobId };
	}
	if (result && typeof result === "object" && result.ok === false) {
		return { kind: "failed", reason: text(result.error) || text(result.message) || "Failed." };
	}
	return { kind: "done", result };
}
