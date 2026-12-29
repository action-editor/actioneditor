/**
 * What people with a plan's link say of its pipeline's videos and clip ideas, and the addresses they
 * leave there, in `page_entries`: an 'item' holds the last answer to one thing (`item_key`), its comments
 * hang off it as a post's do, and a 'link' is an address. The pipeline's people read it and decide:
 * nothing here posts, schedules or deletes. Who may see or say anything is asked first, by the plan's
 * routes (plan-access.ts). Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { PROMOTION_KIND } from "./kinds";
import { type Answer, ANSWERS, NOTHING_SAID, type PlanLink, type Said, VIDEO } from "./plan-items";

const TABLE = "page_entries";
export const COMMENT_MAX = 2000;
const LINKS_MAX = 100;

export interface Author {
	userId: string | null;
	name: string;
}

/** The plan something is said on: its `pages` id and its name. */
export interface OnPlan {
	pageId: string;
	name: string;
}

interface Entry {
	id: string;
	item_key: string | null;
	parent_id: string | null;
	block: Record<string, unknown> | null;
	author_user_id: string | null;
	author_name: string;
	created_at: string;
}

const COLUMNS = "id, item_key, parent_id, block, author_user_id, author_name, created_at";
const text = (v: unknown): string => (typeof v === "string" ? v : "");

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

/** An answer with the name of what it is about, which may be gone from the pipeline since. */
export type SaidOf = Said & { title: string };

/** Everything said on a plan's pipeline items, by item key. */
export async function saidOnPlan(db: SupabaseClient, pageId: string): Promise<Map<string, SaidOf>> {
	// Newest first, so a page past what one read gives drops its oldest.
	const rows = rowsOf<Entry>(await db.from(TABLE).select(COLUMNS).eq("page_id", pageId).in("entry_type", ["item", "comment"]).order("created_at", { ascending: false })).reverse();
	const comments = rows.filter((r) => r.block?.kind === "item");
	return new Map(
		rows.flatMap((r) => {
			if (!r.item_key) return [];
			const status = ANSWERS.find((a) => a === r.block?.status);
			return [
				[
					r.item_key,
					{
						title: text(r.block?.title),
						answer: status ? { status, by: text(r.block?.by), at: text(r.block?.at) } : null,
						comments: comments.filter((c) => c.parent_id === r.id).map((c) => ({ id: c.id, by: c.author_name, text: text(c.block?.body), at: c.created_at })),
					},
				] as const,
			];
		}),
	);
}

const entry = (plan: OnPlan, author: Author) => ({ page_kind: PROMOTION_KIND.id, page_key: plan.name, page_id: plan.pageId, author_user_id: author.userId, author_name: author.name.slice(0, 80) });

/** Keeps an answer ("" takes it back), a comment, or both, on something the pipeline has. Answers all that is said of it now. */
export async function sayOfItem(db: SupabaseClient, plan: OnPlan, item: { key: string; title: string }, said: { status?: Answer | ""; comment?: string }, author: Author): Promise<Said> {
	rowsOf(await db.from(TABLE).upsert({ ...entry(plan, author), entry_type: "item", item_key: item.key, block: { title: item.title } }, { onConflict: "page_id,item_key", ignoreDuplicates: true }));
	const [row] = rowsOf<{ id: string }>(await db.from(TABLE).select("id").eq("page_id", plan.pageId).eq("item_key", item.key));
	if (!row) throw new Error("The answer was not kept.");
	if (said.status !== undefined) {
		const now = new Date().toISOString();
		rowsOf(await db.from(TABLE).update({ block: { title: item.title, status: said.status, by: author.name, at: now }, author_user_id: author.userId, author_name: author.name, updated_at: now }).eq("id", row.id));
	}
	if (said.comment) rowsOf(await db.from(TABLE).insert({ ...entry(plan, author), entry_type: "comment", parent_id: row.id, block: { kind: "item", body: said.comment } }));
	const { answer, comments } = (await saidOnPlan(db, plan.pageId)).get(item.key) ?? NOTHING_SAID;
	return { answer, comments };
}

/** What was said of a queue's videos on the plan pages of their pipelines, by queue id. A database from before plans had pipelines has none. */
export async function saidOfVideos(db: SupabaseClient, pipelineIds: readonly string[]): Promise<Map<string, Said>> {
	const ids = [...new Set(pipelineIds)];
	const { data } = ids.length ? await db.from("pages").select("id").eq("kind", PROMOTION_KIND.id).in("pipeline_id", ids) : { data: [] };
	const plans = await Promise.all(((data ?? []) as { id: string }[]).map((p) => saidOnPlan(db, p.id)));
	return new Map(plans.flatMap((plan) => [...plan].flatMap(([key, { answer, comments }]) => (key.startsWith(VIDEO) ? [[key.slice(VIDEO.length), { answer, comments }] as const] : []))));
}

// ── The addresses people leave ───────────────────────────────────────────────

const toLink = (r: Entry, viewer: string | null): PlanLink => ({ id: r.id, url: text(r.block?.url), note: text(r.block?.note), by: r.author_name, at: r.created_at, mine: viewer !== null && r.author_user_id === viewer });

export async function planLinks(db: SupabaseClient, pageId: string, viewer: string | null): Promise<PlanLink[]> {
	return rowsOf<Entry>(await db.from(TABLE).select(COLUMNS).eq("page_id", pageId).eq("entry_type", "link").order("created_at", { ascending: true })).map((r) => toLink(r, viewer));
}

/** A web address as it was typed, with https:// when that was left out; null when it is none. */
export function readLink(typed: unknown): string | null {
	const url = typeof typed === "string" ? typed.trim() : "";
	if (!url || url.length > 2000 || /\s/.test(url)) return null;
	try {
		const parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
		return /^https?:$/.test(parsed.protocol) && parsed.hostname.includes(".") && !parsed.username ? parsed.href : null;
	} catch {
		return null;
	}
}

/** Null when the plan holds as many as it takes. */
export async function addPlanLink(db: SupabaseClient, plan: OnPlan, link: { url: string; note: string }, author: Author): Promise<PlanLink | null> {
	if ((await planLinks(db, plan.pageId, null)).length >= LINKS_MAX) return null;
	const [row] = rowsOf<Entry>(await db.from(TABLE).insert({ ...entry(plan, author), entry_type: "link", block: link }).select(COLUMNS));
	return toLink(row, author.userId);
}

/** `by`: only one this account added; null: any. False when there was none. */
export async function removePlanLink(db: SupabaseClient, pageId: string, id: string, by: string | null): Promise<boolean> {
	let q = db.from(TABLE).delete().eq("page_id", pageId).eq("entry_type", "link").eq("id", id);
	if (by) q = q.eq("author_user_id", by);
	return rowsOf(await q.select("id")).length > 0;
}
