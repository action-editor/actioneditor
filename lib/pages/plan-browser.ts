/** The browser's side of /api/plan/<name>, /api/pipeline-plan and /api/plans. Each call throws when the answer is not a good one. */
import { guestSignInHref } from "@/lib/editor/session";
import type { PlanSums } from "./estimate";
import type { MyPlans } from "./my-plans";
import type { Answer, Approvers, PipelinePlan, PlanLink, PlanLinkProblem, Said } from "./plan-items";
import type { PlanStage } from "./plan-stage";
import type { PageBlock } from "./types";

/** What the server did not take of a plan: in its own words, and as a code where it has one for it. */
export class PlanRefused extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly problem?: PlanLinkProblem,
		/** Someone changed the page since it was opened. */
		readonly conflict = false,
	) {
		super(message);
	}
}

async function ask<T>(url: string, method = "GET", body?: unknown): Promise<T> {
	const res = await fetch(url, { method, credentials: "same-origin", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
	if (res.status === 204) return undefined as T;
	const got = (await res.json().catch(() => null)) as (T & { error?: string; problem?: PlanLinkProblem; conflict?: boolean }) | null;
	if (res.ok && got !== null) return got;
	throw new PlanRefused(res.status, got?.error ?? `${url} ${res.status}`, got?.problem, got?.conflict === true);
}

const planUrl = (name: string) => `/api/plan/${encodeURIComponent(name)}`;

/** See PUT /api/plan/<name>/page. */
export interface PlanChange {
	blocks?: PageBlock[] | null;
	/** The blocks the page had when the editor was opened. */
	before?: PageBlock[] | null;
	locked?: boolean;
	on?: boolean;
	password?: string;
	approvers?: Approvers;
	/** Whom it is for; null: worked out. */
	stage?: PlanStage | null;
	/** Ids of the offers it leaves out. */
	hide?: string[];
	/** What its calculator starts from in place of the usual; null: the usual again. */
	sums?: PlanSums | null;
	/** The product they paid for outside this site; null: none. */
	paid?: string | null;
	/** Where the page is from then on: /plan/<name>. */
	name?: string;
	claim?: string;
}
/** What the plan is kept as after a change; only what was changed. */
export interface PlanKept {
	blocks?: PageBlock[] | null;
	locked?: boolean;
	on?: boolean;
	hasPassword?: boolean;
	approvers?: Approvers;
	name?: string;
}
export const changePlan = (name: string, change: PlanChange) => ask<PlanKept>(`${planUrl(name)}/page`, "PUT", change);
export const removePlan = (name: string) => ask<void>(planUrl(name), "DELETE");
/** The right password opens the plan in this browser from then on. */
export const unlockPlan = (name: string, password: string) => ask<unknown>(`${planUrl(name)}/unlock`, "POST", { password });

/** Says something of a video or clip idea on a plan. `by`: who, for people without an account. */
export const sayOnPlan = (name: string, key: string, said: { status?: Answer | ""; comment?: string }, by: string) => ask<Said>(`${planUrl(name)}/items`, "POST", { key, ...said, name: by });
export const addPlanLink = (name: string, link: { url: string; note: string }, by: string) => ask<PlanLink>(`${planUrl(name)}/links`, "POST", { ...link, name: by });
/** Tells the plan that a product is bought from it or, with `move`, the site's owner that they want it in place of the smaller one they pay for. */
export const buyFromPlan = (name: string, product: string, move = false) => ask<void>(`${planUrl(name)}/buy`, "POST", { product, move });
export const removePlanLink = (name: string, id: string) => ask<void>(`${planUrl(name)}/links`, "DELETE", { id });

const PIPELINE = "/api/pipeline-plan";
export const loadPipelinePlan = (pipelineId: string) => ask<PipelinePlan>(`${PIPELINE}?${new URLSearchParams({ pipelineId })}`);
/** Makes the page /plan/<plan> for a pipeline, or puts a plan of the person's that has that name on it. */
export const connectPlan = (pipelineId: string, plan: string) => ask<PipelinePlan>(PIPELINE, "POST", { pipelineId, plan, claim: claimOf(plan) });
export const pipelineForPlan = (plan: string) => ask<{ pipelineId: string }>(PIPELINE, "POST", { newPipeline: true, plan, claim: claimOf(plan) });
export const disconnectPlan = (pipelineId: string) => ask<PipelinePlan>(PIPELINE, "DELETE", { pipelineId });

export const loadMyPlans = () => ask<MyPlans>("/api/plans");
/** The plans their email updates are about, first to last. */
export const saveEmailPlans = (emailed: string[]) => ask<MyPlans>("/api/plans", "PUT", { emailed });

/** What a plan started in this browser without an account answered (plan-passes.ts): with it its maker has the plan once they sign in. */
const claimKey = (name: string) => `ae-plan-claim:${name}`;
export function keepClaim(name: string, claim: string): void {
	try {
		localStorage.setItem(claimKey(name), claim);
	} catch {
		// Without it the plan stays an open one.
	}
}
export function claimOf(name: string): string | undefined {
	try {
		return localStorage.getItem(claimKey(name)) ?? undefined;
	} catch {
		return undefined;
	}
}

/** Signing up from a page about plans, with the newsletter offered: whoever does comes back to the page. */
export const planSignUpHref = (path: string): string => `${guestSignInHref({ next: path })}&updates=1`;

/** Where the editor opens a pipeline (EditorInterface.tsx), and its keys. */
export const pipelineHref = (pipelineId: string): string => `/app/media?${new URLSearchParams({ pipeline: pipelineId })}`;
/** The same, with the window that makes a video of one idea of its plan. */
export const ideaVideoHref = (pipelineId: string, plan: string, opening: string): string => `${pipelineHref(pipelineId)}&${new URLSearchParams({ plan, idea: opening })}`;
export const KEYS_HREF = "/app/media?settings=api-keys";

/** What was typed as a plan's name, as one. */
export const planName = (typed: string): string =>
	typed
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64)
		.replace(/-+$/, "");
