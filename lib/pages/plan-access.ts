/**
 * Who may do what on a plan at /plan/<name>. Every route that reads or changes one asks here.
 *
 * - An open plan: anyone with its link edits it, signed in or not (D1).
 * - A plan its maker keeps to themselves (`pages.data.locked`): only they edit it.
 * - A pipeline's plan (`pages.pipeline_id`): the pipeline's owner and editors edit it, whoever made it.
 *   Everyone else with the link of these two reads it and comments.
 * - What is on a plan is approved or rejected by whoever can open it, or by the people its pipeline is
 *   shared with, or by its owner alone (`pages.data.approvers`, plan-items.ts), who alone says which.
 * - The site's owner edits any plan they can open, to take down what was reported.
 * - A plan whose link is off exists for its own people alone, and one with a password shows nothing to
 *   anybody else who has not given it.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isSiteOwner } from "@/lib/business/client-plan-store";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getPipelineMembership, roleSatisfies } from "@/lib/pipeline/access";
import { parsePlanId, type PromotionPlanRow } from "@/lib/social/promotion-plan";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { AppRequest } from "@/src/web/http";
import { type Cookies, passCookie, passOpens } from "./plan-passes";
import { type PlanPage, promotionPage } from "./plan-store";
import type { PlanVisitorSwitches } from "./sections";

export interface PlanAccess {
	plan: PromotionPlanRow & { visitors: PlanVisitorSwitches };
	page: PlanPage;
	/** May change anything on it. */
	edit: boolean;
	/** The viewer's own: they made it or, of a pipeline's plan, own or edit the pipeline. Its link, its password and its end are theirs. */
	mine: boolean;
	/** The pipeline's owner or, without a pipeline, the plan's maker. */
	owner: boolean;
	/** May approve what is on it, or ask for changes. */
	approve: boolean;
	/** A password stands before it: nothing of it may be shown. */
	asks: boolean;
}

/** Null when there is no such plan for this viewer. `cookies`: with the one that says they gave its password (plan-passes.ts). */
export async function planAccess(db: SupabaseClient, name: string, viewer: string | null, cookies?: Cookies): Promise<PlanAccess | null> {
	const found = await promotionPage(db, name);
	if (!found) return null;
	const { page } = found;
	const member = page.pipelineId && viewer ? await getPipelineMembership(db, page.pipelineId, viewer) : null;
	const mine = page.pipelineId ? member !== null && roleSatisfies(member.role, "editor") : viewer !== null && page.createdBy === viewer;
	const owner = page.pipelineId ? member?.role === "owner" : mine;
	const inside = mine || member !== null;
	if (!page.on && !inside) return null;
	const asks = page.password !== null && !inside && !passOpens(cookies?.get(passCookie(page.id))?.value, page);
	const edit = !asks && (mine || (!page.pipelineId && !page.locked) || (viewer !== null && (await isSiteOwner(db, viewer))));
	const approve = !asks && (page.approvers === "link" || owner || (page.approvers === "pipeline" && member !== null));
	return { ...found, edit, mine, owner, approve, asks };
}

/** Whether a plan is one of the site owner's: their pipeline's, or one they made. */
export async function isOwners(db: SupabaseClient, page: Pick<PlanPage, "pipelineId" | "createdBy">): Promise<boolean> {
	const owner = page.pipelineId ? (await db.from("pipeline_configs").select("user_id").eq("id", page.pipelineId).maybeSingle<{ user_id: string }>()).data?.user_id : page.createdBy;
	return owner ? isSiteOwner(db, owner) : false;
}

/** What someone who may not edit a plan can still change on a post or ad: their answer to it. */
export const REVIEW_FIELDS: readonly string[] = ["post_status", "ad_status"];

export const NOT_YOURS = "Only whoever made this plan can change it.";
export const NOT_AN_APPROVER = "Only the people this plan's owner chose can approve here.";

export interface OpenPlan extends PlanAccess {
	db: SupabaseClient;
	/** The plan's name now, which is another than the one asked for when it was renamed. */
	id: string;
	viewer: string | null;
}

/** The plan a request names, for someone who may do that much with it; otherwise the answer to send. */
export async function openPlan(request: AppRequest, name: string, need: "see" | "edit" | "own" = "see"): Promise<OpenPlan | Response> {
	const parsed = parsePlanId(name);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	const db = getServiceSupabase();
	const viewer = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) ?? null;
	const access = await planAccess(db, parsed.id, viewer, request.cookies);
	if (!access) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (access.asks) return Response.json({ error: "This page needs its password.", password: true }, { status: 401 });
	if (need !== "see" && !(need === "own" ? access.mine : access.edit)) return Response.json({ error: NOT_YOURS }, { status: 403 });
	return { ...access, db, id: access.plan.id, viewer };
}

/** What a comment or an answer is signed with: the name typed with it or, signed in, the account's own; never part of its email address, which everyone with the link would see. */
export async function commentAuthor({ db, viewer }: Pick<OpenPlan, "db" | "viewer">, typed: unknown): Promise<string> {
	const name = typeof typed === "string" ? typed.trim().slice(0, 80) : "";
	if (name || !viewer) return name || "Guest";
	const { data } = await db.from("users").select("name").eq("id", viewer).maybeSingle<{ name: string | null }>();
	return data?.name?.trim().slice(0, 80) || "Guest";
}
