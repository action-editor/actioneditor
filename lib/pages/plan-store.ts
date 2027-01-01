/**
 * Where promotion and UGC plans are kept:
 * a plan is a `pages` row of its kind
 * whose slug is the plan's name and whose own fields are in `pages.data`; a
 * promotion plan's platforms, posts and ads, and comments are `page_entries`
 * rows (entry_type platform / content / comment) under their parent. The
 * rows read and written here keep the shapes the old tables had
 * (lib/social/promotion-plan.ts, lib/social/ugc-plan.ts), so the plan pages
 * and their API answer as before. Server only.
 *
 * Plans older than this store were copied from their own tables, keeping
 * every id.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	defaultComparison,
	type PromotionPlanCommentRow,
	type PromotionPlanContentRow,
	type PromotionPlanPlatformRow,
	type PromotionPlanRow,
	sanitiseComparison,
} from "@/lib/social/promotion-plan";
import { sanitiseUgcData, type UgcPlanData, type UgcPlanRow } from "@/lib/social/ugc-plan";
import { tableMissing } from "@/lib/training/types";
import { PROMOTION_KIND, sanitizePageBlocks, UGC_KIND } from "./kinds";
import { APPROVERS, type Approvers } from "./plan-items";
import { type PlanSums, planSums } from "./estimate";
import { type PlanTerms, planTerms } from "./plan-stage";
import type { PlanVisitorSwitches } from "./sections";
import type { PageBlock } from "./types";

export type { PlanVisitorSwitches };

const LANGUAGE = "en";

/** What a promotion plan keeps in `pages.data`. */
const PLAN_FIELDS = [
	"title",
	"intro",
	"objective",
	"objective_description",
	"budget_type",
	"daily_budget",
	"end_date",
	"estimates",
	"comparison",
	"shotstack_template_id",
	"visitors",
] as const;

export type PlanFields = Partial<Omit<PromotionPlanRow, "id" | "admin_user_id" | "created_at" | "updated_at">> & {
	visitors?: PlanVisitorSwitches;
};

/**
 * A plan's own narrowing of what visitors may add (stage 5's per-plan
 * switch, sections.ts PlanVisitorSwitches): false turns a kind of
 * contribution off on this plan; it can never turn on what the site's owner
 * has off for every plan.
 */
export function sanitizePlanVisitors(raw: unknown): PlanVisitorSwitches {
	const given = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const out: PlanVisitorSwitches = {};
	for (const key of ["comments", "contentRows", "blocks"] as const) {
		if (typeof given[key] === "boolean") out[key] = given[key] as boolean;
	}
	return out;
}

interface PageRow {
	id: string;
	slug: string;
	blocks: unknown;
	data: Record<string, unknown> | null;
	status: string;
	created_by: string | null;
	pipeline_id: string | null;
	created_at: string;
	updated_at: string;
}

const PAGE_COLUMNS = "id, slug, blocks, data, status, created_by, pipeline_id, created_at, updated_at";

/** A plan's page by its name; a promotion plan's by one it had before too, so a link that was given out goes on working. */
async function planPage(db: SupabaseClient, kind: string, slug: string): Promise<PageRow | null> {
	const plans = () => db.from("pages").select(PAGE_COLUMNS).eq("kind", kind);
	const { data, error } = await plans().eq("slug", slug).eq("language", LANGUAGE).maybeSingle<PageRow>();
	if (error) throw new Error(error.message);
	if (data || kind !== PROMOTION_KIND.id) return data;
	const old = await db.from("plan_old_names").select("page_id").eq("name", slug).maybeSingle<{ page_id: string }>();
	// A database that is not updated yet has no old names.
	if (old.error && !tableMissing(old.error)) throw new Error(old.error.message);
	if (!old.data) return null;
	const { data: renamed, error: failed } = await plans().eq("id", old.data.page_id).maybeSingle<PageRow>();
	if (failed) throw new Error(failed.message);
	return renamed;
}

/** Gives a plan's page another name; those it had go on leading to it. False when another page has the name, or had it. */
export async function renamePlan(db: SupabaseClient, pageId: string, name: string): Promise<boolean> {
	const { data, error } = await db.rpc("rename_plan", { p_page: pageId, p_name: name });
	if (error) throw new Error(error.message);
	return data === true;
}

function num(v: unknown, fallback = 0): number {
	const n = Number(v);
	return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, fallback = ""): string {
	return typeof v === "string" ? v : fallback;
}

function toPlanRow(page: PageRow): PromotionPlanRow & { visitors: PlanVisitorSwitches } {
	const d = page.data ?? {};
	return {
		id: page.slug,
		// Plans are public: who made one stays on the server (plan-access.ts).
		admin_user_id: null,
		title: str(d.title),
		intro: str(d.intro),
		objective: str(d.objective, "Leads"),
		objective_description: str(d.objective_description),
		budget_type: d.budget_type === "fixed" ? "fixed" : "monthly",
		daily_budget: num(d.daily_budget),
		end_date: typeof d.end_date === "string" ? d.end_date : null,
		estimates: d.estimates && typeof d.estimates === "object" && !Array.isArray(d.estimates) ? (d.estimates as Record<string, number>) : {},
		comparison: sanitiseComparison(d.comparison),
		shotstack_template_id: typeof d.shotstack_template_id === "string" ? d.shotstack_template_id : null,
		visitors: sanitizePlanVisitors(d.visitors),
		created_at: page.created_at,
		updated_at: page.updated_at,
	};
}

// --- Promotion plans -------------------------------------------------------

/** `id` of what these answer is the plan's name now, whichever of its names was asked for. */
export async function getPromotionPlan(db: SupabaseClient, id: string): Promise<(PromotionPlanRow & { visitors: PlanVisitorSwitches }) | null> {
	const page = await planPage(db, PROMOTION_KIND.id, id);
	return page ? toPlanRow(page) : null;
}

/** The page a plan is, beside the plan's own fields. */
export interface PlanPage {
	id: string;
	createdBy: string | null;
	/** Only its maker edits it. */
	locked: boolean;
	/** Made for a client, from a pipeline: drawn as a page of the site, with its header and footer, and not as a planning sheet. */
	client: boolean;
	/** The pipeline whose page it is (plan-access.ts). */
	pipelineId: string | null;
	/** Its link opens for others than its own people. */
	on: boolean;
	/** What is kept of its password (plan-passes.ts); it stays on the server. */
	password: string | null;
	approvers: Approvers;
	/** Whom it is for and what it offers, as far as its people set it by hand. */
	terms: PlanTerms;
	/** What its calculator starts from in place of the usual. */
	sums: PlanSums | null;
	/** Its own blocks; null: drawn with the site's layout. */
	blocks: PageBlock[] | null;
}

const approversOf = (kept: unknown): Approvers => APPROVERS.find((a) => a === kept) ?? "link";

export async function promotionPage(db: SupabaseClient, id: string): Promise<{ plan: ReturnType<typeof toPlanRow>; page: PlanPage } | null> {
	const row = await planPage(db, PROMOTION_KIND.id, id);
	if (!row) return null;
	const { locked, client, password, approvers } = row.data ?? {};
	return {
		plan: toPlanRow(row),
		page: {
			id: row.id,
			createdBy: row.created_by,
			locked: locked === true,
			client: client === true,
			pipelineId: row.pipeline_id,
			on: row.status !== "hidden",
			password: typeof password === "string" ? password : null,
			approvers: approversOf(approvers),
			terms: planTerms(row.data),
			sums: planSums(row.data?.sums),
			blocks: storedBlocks(row.blocks),
		},
	};
}

/** Blocks read back: one that no longer passes is left out, never failing the page. */
function storedBlocks(raw: unknown): PageBlock[] | null {
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const kept = raw.flatMap((b) => {
		try {
			return sanitizePageBlocks(PROMOTION_KIND, [b]);
		} catch {
			return [];
		}
	});
	return kept.length ? kept : null;
}

/** `blocks` null: the site's layout again. `password`: hashed (plan-passes.ts); null takes it off. */
export interface PlanPageChange extends Partial<PlanTerms> {
	blocks?: PageBlock[] | null;
	locked?: boolean;
	on?: boolean;
	password?: string | null;
	approvers?: Approvers;
	sums?: PlanSums | null;
	title?: string;
	pipelineId?: string | null;
	createdBy?: string;
}

/** Changes a plan's page: how it is laid out, whose it is and who opens it. False when another page took the pipeline first. */
export async function updatePlanPage(db: SupabaseClient, id: string, change: PlanPageChange): Promise<boolean> {
	const row = await planPage(db, PROMOTION_KIND.id, id);
	if (!row) return false;
	const { blocks, on, pipelineId, createdBy, ...fields } = change;
	const { error } = await db
		.from("pages")
		.update({
			...(blocks === undefined ? {} : { blocks: blocks ?? [] }),
			...(on === undefined ? {} : { status: on ? "published" : "hidden" }),
			...(pipelineId === undefined ? {} : { pipeline_id: pipelineId }),
			...(createdBy === undefined ? {} : { created_by: createdBy }),
			...(Object.keys(fields).length ? { data: { ...(row.data ?? {}), ...fields } } : {}),
			updated_at: new Date().toISOString(),
		})
		.eq("id", row.id);
	if (error?.code === "23505") return false;
	if (error) throw new Error(error.message);
	return true;
}

/** A plan as its own people list it. */
export interface PlanListed {
	/** Its name: the page is at /plan/<id>. */
	id: string;
	/** Its `pages` id. */
	pageId: string;
	title: string;
	pipelineId: string | null;
	on: boolean;
	approvers: Approvers;
	terms: PlanTerms;
	createdAt: string;
	updatedAt: string;
}

const LIST_COLUMNS = "id, slug, data, status, pipeline_id, created_at, updated_at";
const toListed = (r: Omit<PageRow, "blocks" | "created_by">): PlanListed => ({ id: r.slug, pageId: r.id, title: str(r.data?.title), pipelineId: r.pipeline_id, on: r.status !== "hidden", approvers: approversOf(r.data?.approvers), terms: planTerms(r.data), createdAt: r.created_at, updatedAt: r.updated_at });

/** The plans this person made, newest change first: those of no pipeline, and those of `pipelines`. */
export async function listPlans(db: SupabaseClient, userId: string, pipelines: readonly string[]): Promise<PlanListed[]> {
	const plans = () => db.from("pages").select(LIST_COLUMNS).eq("kind", PROMOTION_KIND.id).order("updated_at", { ascending: false }).limit(200);
	const [own, theirs] = await Promise.all([plans().eq("created_by", userId).is("pipeline_id", null), pipelines.length ? plans().in("pipeline_id", [...pipelines]) : { data: [], error: null }]);
	const error = own.error ?? theirs.error;
	if (error) throw new Error(error.message);
	return ([...(own.data ?? []), ...(theirs.data ?? [])] as PageRow[]).map(toListed).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

/** The plan of a pipeline, by name; null when it has none. */
export async function planOfPipeline(db: SupabaseClient, pipelineId: string): Promise<string | null> {
	const { data, error } = await db.from("pages").select("slug").eq("kind", PROMOTION_KIND.id).eq("pipeline_id", pipelineId).maybeSingle<{ slug: string }>();
	if (error) throw new Error(error.message);
	return data?.slug ?? null;
}

/** Takes a plan away with everything on it. */
export async function deletePlan(db: SupabaseClient, pageId: string): Promise<void> {
	const { error } = await db.from("pages").delete().eq("kind", PROMOTION_KIND.id).eq("id", pageId);
	if (error) throw new Error(error.message);
}

/** The plan's `pages` id, or null when there is no such plan. */
export async function promotionPageId(db: SupabaseClient, id: string): Promise<string | null> {
	return (await planPage(db, PROMOTION_KIND.id, id))?.id ?? null;
}

/** Makes the plan with these fields and answers its `pages` id; null when it was already there, or its pipeline has one. */
export async function createPromotionPlan(db: SupabaseClient, id: string, fields: PlanFields, createdBy: string | null = null, pipelineId: string | null = null): Promise<string | null> {
	// A pipeline's plan is still only its maker's when the pipeline is gone.
	const data: Record<string, unknown> = { comparison: defaultComparison(), ...(pipelineId ? { client: true, locked: true } : {}) };
	for (const k of PLAN_FIELDS) if (fields[k] !== undefined) data[k] = fields[k];
	const { data: row, error } = await db
		.from("pages")
		.insert({ kind: PROMOTION_KIND.id, slug: id, language: LANGUAGE, blocks: [], status: "published", data, created_by: createdBy, pipeline_id: pipelineId })
		.select("id")
		.single<{ id: string }>();
	if (error) {
		if (/duplicate key|unique/i.test(error.message)) return null;
		throw new Error(error.message);
	}
	return row.id;
}

/** Changes the plan's own fields (only those given). False when there is no such plan. */
export async function updatePromotionPlan(db: SupabaseClient, id: string, fields: PlanFields): Promise<boolean> {
	const page = await planPage(db, PROMOTION_KIND.id, id);
	if (!page) return false;
	const data: Record<string, unknown> = { ...(page.data ?? {}) };
	for (const k of PLAN_FIELDS) if (fields[k] !== undefined) data[k] = fields[k];
	const { error } = await db.from("pages").update({ data, updated_at: new Date().toISOString() }).eq("id", page.id);
	if (error) throw new Error(error.message);
	return true;
}

interface EntryRow {
	id: string;
	page_key: string;
	parent_id: string | null;
	position: number;
	block: Record<string, unknown> | null;
	author_user_id: string | null;
	author_name: string;
	created_at: string;
}

const ENTRY_COLUMNS = "id, page_key, parent_id, position, block, author_user_id, author_name, created_at";

function toPlatform(r: EntryRow): PromotionPlanPlatformRow {
	const b = r.block ?? {};
	return { id: r.id, plan_id: r.page_key, name: str(b.name), followers: num(b.followers), position: num(r.position), created_at: r.created_at };
}

const CONTENT_FIELDS = [
	"is_post",
	"is_ad",
	"post_status",
	"ad_status",
	"ad_budget_mode",
	"ad_budget_amount",
	"targeting",
	"title",
	"body",
	"media_kind",
	"media_url",
	"cta_label",
	"cta_url",
] as const;

export type ContentFields = Partial<Pick<PromotionPlanContentRow, (typeof CONTENT_FIELDS)[number]>>;

function toContent(r: EntryRow): PromotionPlanContentRow {
	const b = r.block ?? {};
	return {
		id: r.id,
		plan_id: r.page_key,
		platform_id: r.parent_id ?? "",
		is_post: b.is_post !== false,
		is_ad: b.is_ad === true,
		post_status: (str(b.post_status, "pending") as PromotionPlanContentRow["post_status"]) ?? "pending",
		ad_status: (str(b.ad_status, "pending") as PromotionPlanContentRow["ad_status"]) ?? "pending",
		ad_budget_mode: b.ad_budget_mode === "fixed" ? "fixed" : "dynamic",
		ad_budget_amount: num(b.ad_budget_amount),
		targeting: b.targeting && typeof b.targeting === "object" && !Array.isArray(b.targeting) ? (b.targeting as Record<string, string>) : {},
		title: str(b.title),
		body: str(b.body),
		media_kind: (str(b.media_kind, "none") as PromotionPlanContentRow["media_kind"]) ?? "none",
		media_url: str(b.media_url),
		cta_label: str(b.cta_label),
		cta_url: str(b.cta_url),
		position: num(r.position),
		created_at: r.created_at,
	} as PromotionPlanContentRow;
}

function toComment(r: EntryRow): PromotionPlanCommentRow {
	const b = r.block ?? {};
	const kind = b.kind === "post" || b.kind === "ad" ? b.kind : "plan";
	return {
		id: r.id,
		plan_id: r.page_key,
		content_id: r.parent_id,
		kind,
		author_name: r.author_name || "Guest",
		author_user_id: r.author_user_id,
		body: str(b.body),
		created_at: r.created_at,
	} as PromotionPlanCommentRow;
}

async function entries(db: SupabaseClient, pageId: string, type: "platform" | "content" | "comment"): Promise<EntryRow[]> {
	const { data, error } = await db
		.from("page_entries")
		.select(ENTRY_COLUMNS)
		.eq("page_id", pageId)
		.eq("entry_type", type)
		.order("position", { ascending: true })
		.order("created_at", { ascending: true });
	if (error) throw new Error(error.message);
	return (data ?? []) as EntryRow[];
}

/** A plan's platforms, posts and ads, and comments, in their order. */
export async function promotionPlanEntries(
	db: SupabaseClient,
	pageId: string,
): Promise<{ platforms: PromotionPlanPlatformRow[]; content: PromotionPlanContentRow[]; comments: PromotionPlanCommentRow[] }> {
	const [p, c, m] = await Promise.all([entries(db, pageId, "platform"), entries(db, pageId, "content"), entries(db, pageId, "comment")]);
	// Those on the pipeline's videos and clip ideas are shown with them (plan-answers.ts).
	return { platforms: p.map(toPlatform), content: c.map(toContent), comments: m.filter((r) => r.block?.kind !== "item").map(toComment) };
}

/** A plan's posts and ads alone. */
export const planPosts = async (db: SupabaseClient, pageId: string): Promise<PromotionPlanContentRow[]> => (await entries(db, pageId, "content")).map(toContent);

async function oneEntry(db: SupabaseClient, pageId: string, type: string, id: string): Promise<EntryRow | null> {
	const { data, error } = await db.from("page_entries").select(ENTRY_COLUMNS).eq("id", id).eq("page_id", pageId).eq("entry_type", type).maybeSingle();
	if (error) throw new Error(error.message);
	return (data as EntryRow | null) ?? null;
}

async function countEntries(db: SupabaseClient, pageId: string, type: string, parentId?: string): Promise<number> {
	let q = db.from("page_entries").select("id", { count: "exact", head: true }).eq("page_id", pageId).eq("entry_type", type);
	if (parentId) q = q.eq("parent_id", parentId);
	const { count, error } = await q;
	if (error) throw new Error(error.message);
	return count ?? 0;
}

async function insertEntry(
	db: SupabaseClient,
	planId: string,
	pageId: string,
	row: { entry_type: string; parent_id?: string | null; position?: number; block: Record<string, unknown>; author_user_id: string | null; author_name?: string },
): Promise<EntryRow> {
	const { data, error } = await db
		.from("page_entries")
		.insert({ page_kind: PROMOTION_KIND.id, page_key: planId, page_id: pageId, ...row })
		.select(ENTRY_COLUMNS)
		.single();
	if (error || !data) throw new Error(error?.message ?? "Insert failed");
	return data as EntryRow;
}

async function patchEntry(db: SupabaseClient, pageId: string, type: string, id: string, blockChanges: Record<string, unknown>, position?: number): Promise<EntryRow | null> {
	const before = await oneEntry(db, pageId, type, id);
	if (!before) return null;
	const update: Record<string, unknown> = { block: { ...(before.block ?? {}), ...blockChanges }, updated_at: new Date().toISOString() };
	if (position !== undefined) update.position = position;
	const { data, error } = await db.from("page_entries").update(update).eq("id", id).eq("page_id", pageId).select(ENTRY_COLUMNS).single();
	if (error || !data) throw new Error(error?.message ?? "Update failed");
	return data as EntryRow;
}

async function deleteEntry(db: SupabaseClient, pageId: string, type: string, id: string): Promise<void> {
	const { error } = await db.from("page_entries").delete().eq("id", id).eq("page_id", pageId).eq("entry_type", type);
	if (error) throw new Error(error.message);
}

export async function addPlatform(db: SupabaseClient, planId: string, pageId: string, p: { name: string; followers: number; userId: string | null }): Promise<PromotionPlanPlatformRow> {
	const position = await countEntries(db, pageId, "platform");
	return toPlatform(await insertEntry(db, planId, pageId, { entry_type: "platform", position, block: { name: p.name, followers: p.followers }, author_user_id: p.userId }));
}

export async function platformExists(db: SupabaseClient, pageId: string, id: string): Promise<boolean> {
	return (await oneEntry(db, pageId, "platform", id)) !== null;
}

export async function updatePlatform(db: SupabaseClient, pageId: string, id: string, changes: { name?: string; followers?: number; position?: number }): Promise<PromotionPlanPlatformRow | null> {
	const { position, ...block } = changes;
	const row = await patchEntry(db, pageId, "platform", id, block, position);
	return row ? toPlatform(row) : null;
}

/** Deletes a platform; its posts and ads, and their comments, go with it. */
export async function deletePlatform(db: SupabaseClient, pageId: string, id: string): Promise<void> {
	await deleteEntry(db, pageId, "platform", id);
}

export async function addContent(
	db: SupabaseClient,
	planId: string,
	pageId: string,
	platformId: string,
	fields: ContentFields,
	userId: string | null,
): Promise<PromotionPlanContentRow> {
	const position = await countEntries(db, pageId, "content", platformId);
	const block: Record<string, unknown> = {
		is_post: true,
		is_ad: false,
		post_status: "pending",
		ad_status: "pending",
		ad_budget_mode: "dynamic",
		ad_budget_amount: 0,
		targeting: {},
		title: "",
		body: "",
		media_kind: "none",
		media_url: "",
		cta_label: "",
		cta_url: "",
	};
	for (const k of CONTENT_FIELDS) if (fields[k] !== undefined) block[k] = fields[k];
	return toContent(await insertEntry(db, planId, pageId, { entry_type: "content", parent_id: platformId, position, block, author_user_id: userId }));
}

export async function contentExists(db: SupabaseClient, pageId: string, id: string): Promise<boolean> {
	return (await oneEntry(db, pageId, "content", id)) !== null;
}

export async function updateContent(db: SupabaseClient, pageId: string, id: string, fields: ContentFields & { position?: number }): Promise<PromotionPlanContentRow | null> {
	const { position, ...rest } = fields;
	const block: Record<string, unknown> = {};
	for (const k of CONTENT_FIELDS) if (rest[k] !== undefined) block[k] = rest[k];
	const row = await patchEntry(db, pageId, "content", id, block, position);
	return row ? toContent(row) : null;
}

/** Deletes a post or ad; its comments go with it. */
export async function deleteContent(db: SupabaseClient, pageId: string, id: string): Promise<void> {
	await deleteEntry(db, pageId, "content", id);
}

export async function addComment(
	db: SupabaseClient,
	planId: string,
	pageId: string,
	c: { contentId: string | null; kind: "plan" | "post" | "ad"; body: string; authorName: string; userId: string | null },
): Promise<PromotionPlanCommentRow> {
	return toComment(
		await insertEntry(db, planId, pageId, {
			entry_type: "comment",
			parent_id: c.contentId,
			block: { kind: c.kind, body: c.body },
			author_user_id: c.userId,
			author_name: c.authorName,
		}),
	);
}

// --- UGC plans -------------------------------------------------------------

function toUgcRow(page: PageRow): UgcPlanRow {
	const d = page.data ?? {};
	return { id: page.slug, title: str(d.title), data: sanitiseUgcData(d.data), created_at: page.created_at, updated_at: page.updated_at };
}

export async function getUgcPlanRow(db: SupabaseClient, id: string): Promise<(UgcPlanRow & { createdBy: string | null }) | null> {
	const page = await planPage(db, UGC_KIND.id, id);
	return page ? { ...toUgcRow(page), createdBy: page.created_by } : null;
}

/** Makes the UGC plan; false when it was already there. */
export async function createUgcPlan(db: SupabaseClient, id: string, data: UgcPlanData, createdBy: string): Promise<boolean> {
	const { error } = await db
		.from("pages")
		.insert({ kind: UGC_KIND.id, slug: id, language: LANGUAGE, blocks: [], status: "published", data: { title: "", data }, created_by: createdBy });
	if (error) {
		if (/duplicate key|unique/i.test(error.message)) return false;
		throw new Error(error.message);
	}
	return true;
}

/** Changes the UGC plan's title and/or data. Only when its creator is still `createdBy` (null: a plan from before creators were kept). */
export async function updateUgcPlan(db: SupabaseClient, id: string, createdBy: string | null, changes: { title?: string; data?: UgcPlanData }): Promise<void> {
	const page = await planPage(db, UGC_KIND.id, id);
	if (!page) return;
	const data = { ...(page.data ?? {}) } as Record<string, unknown>;
	if (changes.title !== undefined) data.title = changes.title;
	if (changes.data !== undefined) data.data = changes.data;
	let write = db.from("pages").update({ data, updated_at: new Date().toISOString() }).eq("id", page.id);
	write = createdBy ? write.eq("created_by", createdBy) : write.is("created_by", null);
	const { error } = await write;
	if (error) throw new Error(error.message);
}
