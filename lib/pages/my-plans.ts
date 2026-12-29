/**
 * The plan pages of one person, those they made and those of the pipelines they own or that are shared with
 * them, and which of them their email updates are about. Browser-safe: the shapes; read and kept by
 * my-plans-store.ts.
 */
import type { PlanListed } from "./plan-store";

/** As many plans as one email tells about. */
export const EMAILED_MAX = 5;

export interface MyPlan extends PlanListed {
	/** The name of its pipeline; empty without one. */
	pipeline: string;
	/** They made it, or own or edit its pipeline. Someone its pipeline is shared with to look at, such as the client, has it to read. */
	edit: boolean;
	/** They may approve what is on it. */
	approve: boolean;
	/** The numbers of its accounts are read each week (lib/business/plan-week.ts). */
	weekly: boolean;
}

export interface MyPlans {
	/** The last changed first. */
	plans: MyPlan[];
	/** The pipelines they may give a page to: those they own or edit, without one. */
	pipelines: Array<{ id: string; name: string }>;
	/** `pageId`s of the plans in their email updates, first to last. */
	emailed: string[];
	/** They said yes to the newsletter; without it no email goes out. */
	newsletter: boolean;
}

/** What is chosen of the plans they have now; until they choose, the one they had first, of their own if they have any. */
export function emailedOf(chosen: readonly string[], plans: readonly Pick<MyPlan, "pageId" | "createdAt" | "edit">[]): string[] {
	const kept = chosen.filter((id) => plans.some((p) => p.pageId === id)).slice(0, EMAILED_MAX);
	if (kept.length) return kept;
	const [first] = [...plans].sort((a, b) => Number(b.edit) - Number(a.edit) || (a.createdAt < b.createdAt ? -1 : 1));
	return first ? [first.pageId] : [];
}
