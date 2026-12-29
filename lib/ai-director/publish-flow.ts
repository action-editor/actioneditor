/**
 * Publishing from the chat: shape for a platform, the Publish section under a
 * rendered video (accounts, copy from transcript and screen, schedule, approve),
 * and typed requests ("post to TikTok and X on Friday at 6") read as a small
 * form, never as a tool choice. Approval is always the user's button or words;
 * the card never auto-schedules unless the user picks Auto.
 */

import { getEditorHost } from "@/packages/editor-host";
import type { RenderedVideo } from "./background-jobs";
import type { PublishAccount, PublishCard, PublishCopy, PublishSchedule } from "./turn";
import { invokeDirectorServerTool, runDirectorMcpTool } from "./run-mcp-tool";
import { type StructuredCompleteFn, completeStructuredWith } from "./structured";

/** Platform words → the ratio a plan should carry. Exact ratios pass through. */
export const PLATFORM_RATIO: Record<string, string> = {
	tiktok: "9:16",
	reels: "9:16",
	reel: "9:16",
	shorts: "9:16",
	stories: "9:16",
	story: "9:16",
	snapchat: "9:16",
	instagram: "4:5",
	facebook: "1:1",
	x: "1:1",
	twitter: "1:1",
	linkedin: "1:1",
	youtube: "16:9",
	pinterest: "4:5",
	vimeo: "16:9",
};

/** Ratios named by platforms in a request ("for TikTok and YouTube" → 9:16, 16:9), or none. */
export function platformRatios(text: string): string[] {
	const t = text.toLowerCase();
	const out: string[] = [];
	for (const m of t.matchAll(/\b(tiktok|reels?|shorts|stories|story|snapchat|instagram|facebook|twitter|linkedin|youtube|pinterest|vimeo)\b|(?:^|\s)x(?=\s|,|$)/g)) {
		const word = (m[1] ?? "x").trim();
		const ratio = PLATFORM_RATIO[word];
		if (ratio && !out.includes(ratio)) out.push(ratio);
	}
	return out;
}

/** Accounts the request names: platforms, or "all". */
export function platformsNamed(text: string): string[] {
	const t = text.toLowerCase();
	const out = new Set<string>();
	for (const m of t.matchAll(/\b(tiktok|reels?|instagram|insta|ig|facebook|fb|twitter|linkedin|youtube|yt|shorts|pinterest|google business|gmb)\b|(?:^|\s)x(?=\s|,|$)/g)) {
		const w = (m[1] ?? "x").trim();
		out.add(
			w === "reel" || w === "reels" || w === "insta" || w === "ig"
				? "instagram"
				: w === "fb"
					? "facebook"
					: w === "x" || w === "twitter"
						? "twitter"
						: w === "yt" || w === "shorts"
							? "youtube"
							: w === "gmb" || w === "google business"
								? "google_business"
								: w,
		);
	}
	return [...out];
}

export type PublishOp =
	| { op: "select_accounts"; platforms: string[] }
	| { op: "set_schedule"; auto?: boolean; at?: string }
	| { op: "approve" }
	| { op: "post_now" }
	| { op: "reject" }
	| { op: "regenerate_copy"; platforms?: string[] };

export const PUBLISH_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		ops: {
			type: "array",
			maxItems: 4,
			items: {
				type: "object",
				properties: {
					op: { type: "string", enum: ["select_accounts", "set_schedule", "approve", "post_now", "reject", "regenerate_copy"] },
					platforms: { type: "array", items: { type: "string" }, maxItems: 6 },
					auto: { type: "boolean" },
					at: { type: "string", description: "ISO 8601 with timezone, future" },
				},
				required: ["op"],
			},
		},
	},
	required: ["ops"],
};

export const PUBLISH_SYSTEM =
	"You read a request about publishing a finished video and fill a form. Reply with JSON only: {\"ops\":[...]}. Ops: select_accounts {platforms}, set_schedule {auto} or {at: ISO 8601 with timezone}, approve, post_now, reject, regenerate_copy {platforms?}. Never approve or schedule unless the words clearly ask for it.";

export function validatePublishOps(value: unknown): PublishOp[] {
	const rec = value && typeof value === "object" ? (value as { ops?: unknown }) : {};
	if (!Array.isArray(rec.ops) || !rec.ops.length) throw new Error("ops must be a non-empty array");
	const out: PublishOp[] = [];
	for (const raw of rec.ops.slice(0, 4)) {
		const row = raw as Record<string, unknown>;
		const platforms = Array.isArray(row.platforms) ? row.platforms.map(String).map((p) => p.toLowerCase()) : [];
		switch (row.op) {
			case "select_accounts":
				if (!platforms.length) throw new Error("select_accounts needs platforms");
				out.push({ op: "select_accounts", platforms });
				break;
			case "set_schedule": {
				const at = typeof row.at === "string" && !Number.isNaN(Date.parse(row.at)) ? new Date(row.at).toISOString() : undefined;
				if (!at && row.auto !== true) throw new Error("set_schedule needs auto or at");
				out.push({ op: "set_schedule", ...(at ? { at } : { auto: true }) });
				break;
			}
			case "approve":
			case "post_now":
			case "reject":
				out.push({ op: row.op });
				break;
			case "regenerate_copy":
				out.push({ op: "regenerate_copy", ...(platforms.length ? { platforms } : {}) });
				break;
			default:
				throw new Error(`unknown op ${String(row.op)}`);
		}
	}
	return out;
}

const DAY: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

/**
 * "Friday at 6", "tomorrow at 6:30pm", "at 18:00", "on the 15th at 9am" → the
 * next such local time as ISO (with the browser's zone), or null.
 */
export function scheduleTimeFromText(text: string, now = new Date()): string | null {
	const t = text.toLowerCase();
	const time = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?!\s*(?:s|sec|seconds|min|minutes|%|:\d))/.exec(t.replace(/\b(\d{1,2}):(\d{2})\b/g, (m) => m));
	const hasTimeWord = /\b(at|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|noon|midnight)\b/.test(t);
	if (!hasTimeWord) return null;
	const when = new Date(now);
	when.setSeconds(0, 0);
	let hour: number | null = null;
	let minute = 0;
	if (/\bnoon\b/.test(t)) hour = 12;
	else if (/\bmidnight\b/.test(t)) hour = 0;
	else if (time && /\bat\s+\d/.test(t)) {
		hour = Number(time[1]);
		minute = Number(time[2] ?? 0);
		const ampm = time[3];
		if (ampm === "pm" && hour < 12) hour += 12;
		if (ampm === "am" && hour === 12) hour = 0;
		if (!ampm && hour < 8) hour += 12; // "at 6" means evening for a post
	}
	if (hour === null) return null;
	const day = Object.keys(DAY).find((d) => new RegExp(`\\b${d}\\b`).test(t));
	if (/\btomorrow\b/.test(t)) when.setDate(when.getDate() + 1);
	else if (day) {
		const delta = (DAY[day] - when.getDay() + 7) % 7;
		when.setDate(when.getDate() + (delta === 0 && (hour < when.getHours() || (hour === when.getHours() && minute <= when.getMinutes())) ? 7 : delta));
	}
	when.setHours(hour, minute, 0, 0);
	if (when.getTime() <= now.getTime() + 5 * 60_000) {
		if (!day && !/\btomorrow\b/.test(t)) when.setDate(when.getDate() + 1);
		else return null;
	}
	return when.toISOString();
}

/** Regex-first read of a publish request. Null when it is not one. */
export function publishAnswer(text: string, now = new Date()): PublishOp[] | null {
	const t = text.trim().toLowerCase();
	if (/^(approve( it)?|approved|looks good,? approve|yes,? approve)\W*$/.test(t)) return [{ op: "approve" }];
	if (/^(reject( it)?( again)?|rejected|throw it away|don'?t post( it)?)\W*$/.test(t)) return [{ op: "reject" }];
	if (/\b(post|publish)\b.*\b(now|right away|immediately)\b|^post it\W*$/.test(t)) {
		const platforms = platformsNamed(t);
		return [...(platforms.length ? [{ op: "select_accounts", platforms } as PublishOp] : []), { op: "post_now" }];
	}
	if (/\b(auto|automatic(ally)?)\b.*\b(schedule|slot)\b|\bschedule\b.*\b(auto|automatic(ally)?|next slot|by the rules)\b/.test(t)) {
		return [{ op: "set_schedule", auto: true }];
	}
	if (/\b(rewrite|regenerate|redo|new)\b.*\b(caption|copy|title|hashtags?|description)\b/.test(t)) {
		const platforms = platformsNamed(t);
		return [{ op: "regenerate_copy", ...(platforms.length ? { platforms } : {}) }];
	}
	const mentionsPublishing = /\b(post|publish|schedule|share)\b/.test(t);
	if (!mentionsPublishing) return null;
	const platforms = platformsNamed(t);
	const at = scheduleTimeFromText(t, now);
	const ops: PublishOp[] = [];
	if (platforms.length) ops.push({ op: "select_accounts", platforms });
	if (at) ops.push({ op: "set_schedule", at });
	return ops.length ? ops : null;
}

/** The model fills the same form when the regexes miss but the words are about publishing. */
export async function publishOpsFromModel(text: string, complete: StructuredCompleteFn): Promise<PublishOp[] | null> {
	if (!/\b(post|publish|schedule|approve|reject|caption|hashtags?)\b/i.test(text)) return null;
	try {
		return await completeStructuredWith(complete, {
			prompt: `Request: ${text.slice(0, 400)}\nToday: ${new Date().toISOString()}`,
			systemPrompt: PUBLISH_SYSTEM,
			maxTokens: 160,
			temperature: 0,
			schema: PUBLISH_SCHEMA,
			validate: validatePublishOps,
		});
	} catch {
		return null;
	}
}

function result<T>(run: { ok: boolean; result?: unknown }): T | null {
	return run.ok && run.result && typeof run.result === "object" ? (run.result as T) : null;
}

/** Connected accounts, with the pipeline's auto-post profiles selected. */
export async function loadPublishAccounts(pipelineId: string | null): Promise<{ accounts: PublishAccount[]; connectUrl?: string }> {
	const run = await invokeDirectorServerTool("social_accounts_list", pipelineId ? { pipelineId } : {});
	const body = result<{ accounts?: Array<{ id: string; platform: string; display_name?: string | null; can_schedule?: boolean }>; connectUrl?: string }>(run);
	const rows = Array.isArray(body?.accounts) ? body.accounts : [];
	const preferred = new Set<string>();
	if (pipelineId) {
		const settings = await invokeDirectorServerTool("pipeline_get_settings", { pipelineId });
		const gs = result<{ generationSettings?: { publishingProfiles?: unknown }; generation_settings?: { publishingProfiles?: unknown }; publishingProfiles?: unknown }>(settings);
		const profiles = gs?.publishingProfiles ?? gs?.generationSettings?.publishingProfiles ?? gs?.generation_settings?.publishingProfiles;
		if (Array.isArray(profiles)) {
			for (const p of profiles as Array<{ scope?: string; accountId?: string; post?: boolean }>) {
				if (p?.scope === "account" && p.post === true && typeof p.accountId === "string") preferred.add(p.accountId);
			}
		}
	}
	const accounts = rows.map((r) => ({
		id: r.id,
		platform: String(r.platform ?? "").toLowerCase(),
		name: r.display_name?.trim() || String(r.platform ?? ""),
		selected: preferred.size ? preferred.has(r.id) : rows.length <= 3,
		...(r.can_schedule === false ? { canSchedule: false } : {}),
	}));
	return { accounts, ...(body?.connectUrl ? { connectUrl: body.connectUrl } : {}) };
}

function copyFromMeta(meta: unknown): PublishCopy[] {
	const rows = (meta as { platforms?: unknown } | null)?.platforms;
	if (!Array.isArray(rows)) return [];
	return rows
		.map((row) => row as Record<string, unknown>)
		.filter((row) => typeof row.platform === "string")
		.map((row) => ({
			platform: String(row.platform).toLowerCase(),
			title: typeof row.title === "string" ? row.title : typeof row.youtube_title === "string" ? row.youtube_title : "",
			description: typeof row.description === "string" ? row.description : typeof row.youtube_description === "string" ? row.youtube_description : "",
			tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
			callToAction: typeof row.call_to_action === "string" ? row.call_to_action : "",
		}));
}

/** Where the copy goes when no account says: the short-form homes. */
export const DEFAULT_COPY_PLATFORMS = ["youtube", "tiktok", "instagram"];

/**
 * The platforms a card writes for: the selected accounts, else every
 * connected account, else the short-form defaults. The title, description
 * and hashtags exist before anyone presses Approve.
 */
export function copyPlatforms(card: Pick<PublishCard, "accounts">): string[] {
	const selected = [...new Set(card.accounts.filter((a) => a.selected).map((a) => a.platform))];
	if (selected.length) return selected;
	const connected = [...new Set(card.accounts.map((a) => a.platform))];
	return connected.length ? connected : DEFAULT_COPY_PLATFORMS;
}

/** The platforms in `wanted` that `have` has no copy for. */
export function missingCopyPlatforms(
	have: ReadonlyArray<Pick<PublishCopy, "platform">>,
	wanted: ReadonlyArray<string>,
): string[] {
	const got = new Set(have.map((c) => c.platform.toLowerCase()));
	return [...new Set(wanted.map((p) => p.toLowerCase()))].filter((p) => !got.has(p));
}

function mergeCopy(base: ReadonlyArray<PublishCopy>, fresh: ReadonlyArray<PublishCopy>): PublishCopy[] {
	const byPlatform = new Map(base.map((c) => [c.platform, c]));
	for (const c of fresh) byPlatform.set(c.platform, c);
	return [...byPlatform.values()];
}

/** The copy already on the queue item, written when the render finished. */
async function savedCopy(queueItemId: string): Promise<PublishCopy[]> {
	const saved = await invokeDirectorServerTool("queue_get_social_meta", { id: queueItemId });
	const body = result<{ item?: { social_meta?: unknown }; social_meta?: unknown }>(saved);
	return copyFromMeta(body?.item?.social_meta ?? body?.social_meta ?? null);
}

/**
 * Write the copy for the selected platforms. The render's own pass (QC, then
 * social meta on the language box) usually wrote it before the card opened,
 * so that is read first and only the platforms still missing are written
 * here; `rewrite` writes them all again regardless.
 */
export async function writePublishCopy(
	card: PublishCard,
	opts: {
		platforms?: string[];
		rewrite?: boolean;
		onStatus?: (text: string) => void;
	},
): Promise<PublishCopy[]> {
	const platforms = opts.platforms?.length ? opts.platforms : copyPlatforms(card);
	let have: PublishCopy[] = card.copy;
	let wanted = platforms;
	if (!opts.rewrite) {
		have = mergeCopy(have, await savedCopy(card.queueItemId));
		wanted = missingCopyPlatforms(have, platforms);
		if (!wanted.length) return have;
	}
	opts.onStatus?.("Writing the title, description and hashtags from what was said and shown…");
	const run = await runDirectorMcpTool("generate_social_meta", {
		queueItemId: card.queueItemId,
		platforms: wanted,
	});
	if (!run.ok) return have;
	const json = /\{[\s\S]*\}$/.exec(run.detail.replace(/…$/, ""))?.[0];
	let fresh: PublishCopy[] = [];
	try {
		fresh = copyFromMeta((json ? JSON.parse(json) : null)?.socialMeta ?? null);
	} catch {
		fresh = [];
	}
	if (!fresh.length) fresh = await savedCopy(card.queueItemId);
	return mergeCopy(have, fresh);
}

/** Open the Publish section for a rendered review item. */
export async function openPublishCard(
	queueItemId: string,
	opts: {
		pipelineId?: string | null;
		qcPassed: boolean;
		videos?: RenderedVideo[];
		onStatus?: (text: string) => void;
	},
): Promise<PublishCard> {
	opts.onStatus?.("Looking up your connected accounts…");
	const { accounts, connectUrl } = await loadPublishAccounts(opts.pipelineId ?? null);
	const card: PublishCard = {
		queueItemId,
		pipelineId: opts.pipelineId ?? null,
		qcPassed: opts.qcPassed,
		accounts,
		...(connectUrl ? { connectUrl } : {}),
		copy: [],
		schedule: { mode: "review" },
		status: "review",
		notes: [],
		...(opts.videos?.length ? { videos: opts.videos } : {}),
	};
	// The copy is written as soon as the card opens, so the user reads the
	// title, description and hashtags next to the video before publishing.
	card.copy = await writePublishCopy(card, { onStatus: opts.onStatus });
	return card;
}

/** Save one platform's copy. */
export async function savePublishCopy(card: PublishCard, copy: PublishCopy): Promise<string> {
	const run = await invokeDirectorServerTool("queue_set_social_meta", {
		id: card.queueItemId,
		platform: copy.platform,
		title: copy.title,
		description: copy.description,
		tags: copy.tags,
	});
	return run.ok ? `${copy.platform} copy saved.` : `Couldn't save the ${copy.platform} copy: ${run.error ?? "unknown error"}`;
}

/** Per-platform publish options (privacy, post type, first comment). */
export async function savePlatformSettings(card: PublishCard, platform: string, settings: Record<string, unknown>): Promise<string> {
	const run = await invokeDirectorServerTool("queue_set_platform_settings", { id: card.queueItemId, platform, settings });
	return run.ok ? `${platform} options saved.` : `Couldn't save the ${platform} options: ${run.error ?? "unknown error"}`;
}

/**
 * Apply ops to the card: selection and schedule are local until a button or
 * the words commit them. approve / post_now / reject / auto / at call tools.
 */
export async function applyPublishOps(card: PublishCard, ops: PublishOp[], opts: { onStatus?: (text: string) => void }): Promise<PublishCard> {
	let next: PublishCard = { ...card, notes: [] };
	for (const op of ops) {
		switch (op.op) {
			case "select_accounts": {
				const wanted = new Set(op.platforms);
				const matched = next.accounts.filter((a) => wanted.has(a.platform));
				if (!matched.length) {
					next.notes.push(`No connected account for ${op.platforms.join(", ")}. Connect one under Social, then ask again.`);
					break;
				}
				next.accounts = next.accounts.map((a) => ({ ...a, selected: wanted.has(a.platform) }));
				const missing = matched.map((a) => a.platform).filter((p) => !next.copy.some((c) => c.platform === p));
				if (missing.length) next.copy = await writePublishCopy(next, { platforms: [...new Set(missing)], onStatus: opts.onStatus });
				break;
			}
			case "regenerate_copy":
				next.copy = await writePublishCopy(next, { platforms: op.platforms, rewrite: true, onStatus: opts.onStatus });
				next.notes.push("Fresh copy written.");
				break;
			case "set_schedule":
				next = await scheduleCard(next, op.at ? { mode: "at", at: op.at } : { mode: "auto" }, opts.onStatus);
				break;
			case "approve":
				next = await approveCard(next, opts.onStatus);
				break;
			case "post_now":
				next = await postNowCard(next, opts.onStatus);
				break;
			case "reject": {
				const { card: rejected, did } = await rejectCard(next);
				next = { ...rejected, notes: next.notes };
				if (did.ok) next.notes.push(did.postLeft ? "The clip is deleted here. Its post may still go out at its time." : "Rejected. Nothing will post.");
				else if (did.held) {
					next.notes.push(`The post could not be taken back from ${did.held.service || "the posting service"}, so it may still go out at its time. Delete it there first.`);
					if (did.held.takenBack) next.notes.push("The clip's other posts were taken back.");
					next.notes.push("To delete the clip here all the same, say reject again.");
				} else next.notes.push(`Couldn't reject: ${did.error || "unknown error"}`);
				break;
			}
		}
	}
	return next;
}

/** What a Reject came to. `held`: the clip was kept, because this service did not take its post back. */
export type RejectOutcome =
	| { ok: true; postLeft: boolean }
	| { ok: false; error?: string; held?: { service: string; takenBack: number } };

/** Reject the card's clip. Where its post could not be taken back it is kept, and rejecting once more deletes it here all the same. */
export async function rejectCard(card: PublishCard): Promise<{ card: PublishCard; did: RejectOutcome }> {
	const again = card.rejectHeld === true;
	let run: { ok: boolean; error?: string; heldBy?: string; takenBack?: number };
	if (getEditorHost().director.accountTools) {
		const { rejectPost } = await import("../clip/review-actions");
		run = await rejectPost(card.queueItemId, again);
	} else {
		run = await invokeDirectorServerTool("queue_reject", { id: card.queueItemId });
	}
	if (run.ok) return { card: { ...card, status: "rejected", rejectHeld: undefined }, did: { ok: true, postLeft: again } };
	if (run.heldBy === undefined) return { card, did: { ok: false, error: run.error } };
	return { card: { ...card, rejectHeld: true }, did: { ok: false, held: { service: run.heldBy, takenBack: run.takenBack ?? 0 } } };
}

function selectedIds(card: PublishCard): string[] {
	return card.accounts.filter((a) => a.selected).map((a) => a.id);
}

export async function approveCard(card: PublishCard, onStatus?: (text: string) => void): Promise<PublishCard> {
	if (!card.qcPassed) return { ...card, notes: ["The render has to pass its checks before it can be approved."] };
	const ids = selectedIds(card);
	if (!ids.length) return { ...card, notes: ["Pick at least one account first."] };
	onStatus?.("Approving…");
	// The person pressed the card's button: their own yes (lib/mcp/approval.ts).
	const run = await invokeDirectorServerTool("queue_approve", { id: card.queueItemId, accountIds: ids, userApproved: true });
	if (!run.ok) return { ...card, notes: [`Couldn't approve: ${run.error ?? "unknown error"}`] };
	const item = result<{ item?: { status?: string; scheduled_for?: string | null } }>(run)?.item;
	// Auto post gave it a time before this card was used.
	if (item?.status === "scheduled") {
		return { ...card, status: "scheduled", notes: [item.scheduled_for ? `Already scheduled for ${new Date(item.scheduled_for).toLocaleString()}.` : "Already scheduled."] };
	}
	return { ...card, status: "approved", notes: [`Approved for ${ids.length} ${ids.length === 1 ? "account" : "accounts"}. It stays in review until you schedule or post it.`] };
}

export async function postNowCard(card: PublishCard, onStatus?: (text: string) => void): Promise<PublishCard> {
	let next = card;
	if (next.status !== "approved" && next.status !== "scheduled") {
		next = await approveCard(next, onStatus);
		if (next.status !== "approved" && next.status !== "scheduled") return next;
	}
	onStatus?.("Posting…");
	const run = await invokeDirectorServerTool("queue_post_now", { id: next.queueItemId });
	const body = result<{ status?: string; results?: Array<{ ok: boolean; error?: string }> }>(run);
	const failed = (body?.results ?? []).filter((r) => !r.ok);
	if (!run.ok) return { ...next, notes: [`Couldn't post: ${run.error ?? "unknown error"}`] };
	return {
		...next,
		status: body?.status === "posted" ? "posted" : next.status,
		notes: [body?.status === "posted" ? "Posted." : `Posting ${failed.length ? `failed on ${failed.length}: ${failed.map((f) => f.error ?? "unknown").join("; ")}` : "did not finish"}.`],
	};
}

export async function scheduleCard(card: PublishCard, schedule: PublishSchedule, onStatus?: (text: string) => void): Promise<PublishCard> {
	if (schedule.mode === "review") return { ...card, schedule, notes: ["Left in review."] };
	let next = card;
	if (next.status === "review") {
		next = await approveCard(next, onStatus);
		if (next.status !== "approved" && (next.status !== "scheduled" || schedule.mode === "auto")) return next;
	}
	if (schedule.mode === "auto") {
		onStatus?.("Finding the next slot from your posting rules…");
		const run = await invokeDirectorServerTool("queue_auto_schedule", { ...(next.pipelineId ? { pipelineId: next.pipelineId } : {}), limit: 1 });
		const body = result<{ scheduled?: Array<{ id: string; scheduled_for?: string }> }>(run);
		const mine = body?.scheduled?.find((s) => s.id === next.queueItemId) ?? body?.scheduled?.[0];
		if (!run.ok) return { ...next, notes: [`Couldn't auto-schedule: ${run.error ?? "unknown error"}`] };
		return { ...next, schedule, status: mine ? "scheduled" : next.status, notes: [mine?.scheduled_for ? `Scheduled for ${new Date(mine.scheduled_for).toLocaleString()}.` : "No open slot in your posting rules; it stays approved."] };
	}
	onStatus?.("Scheduling…");
	const run = await invokeDirectorServerTool("queue_schedule", { id: next.queueItemId, scheduledFor: schedule.at, accountIds: selectedIds(next) });
	if (!run.ok) return { ...next, notes: [`Couldn't schedule: ${run.error ?? "unknown error"}`] };
	return { ...next, schedule, status: "scheduled", notes: [`Scheduled for ${new Date(schedule.at).toLocaleString()}.`] };
}

/** One sentence for the reply under the publish card. */
export function describePublishCard(card: PublishCard): string {
	const selected = card.accounts.filter((a) => a.selected);
	const copy = card.copy.length ? ` The title, description and hashtags are written for ${card.copy.map((c) => c.platform).join(", ")}; edit any line.` : "";
	const watch = card.videos?.length ? " Watch it on the card." : "";
	if (!card.accounts.length) return `${watch.trim()}${copy} No social account is connected yet; connect one under Social and I'll post it for you.`.trim();
	const who = selected.length ? `${selected.map((a) => a.name).join(", ")}` : "no account picked yet";
	return `Ready to publish to ${who}.${watch}${copy} Pick Approve, Post now, or a schedule. It stays in review until you do.`;
}
