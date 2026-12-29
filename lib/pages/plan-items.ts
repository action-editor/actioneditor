/**
 * What a plan page (/plan/<name>) shows of the pipeline it belongs to, and what people with its link
 * say to it: the shapes, for the server that reads them (plan-pipeline.ts, plan-answers.ts) and the
 * blocks that draw them (components/pages/plan-pipeline-parts.tsx). Browser-safe.
 */
import type { PostToApprove } from "@/lib/business/client-plan";
import type { PageBlock } from "./types";

/** "rejected" is read as "needs changes". */
export const ANSWERS = ["approved", "rejected"] as const;
export type Answer = (typeof ANSWERS)[number];

/** Who may give one on a plan: whoever can open it; the people its pipeline is shared with; or its pipeline's owner alone and, without a pipeline, its maker. */
export const APPROVERS = ["link", "pipeline", "owner"] as const;
export type Approvers = (typeof APPROVERS)[number];

export interface PlanComment {
	id: string;
	by: string;
	text: string;
	at: string;
}

/** What was said of one video or clip idea: the last answer, and every comment, oldest first. */
export interface Said {
	answer: { status: Answer; by: string; at: string } | null;
	comments: PlanComment[];
}

export const NOTHING_SAID: Said = { answer: null, comments: [] };

/** A video, picture or text waiting, approved or scheduled in the pipeline, or a clip idea no video was made of yet. */
export interface PlanItem extends Said {
	/** `page_entries.item_key`: "video:<pipeline_queue id>" or "clip:<a mark of the idea's id>". */
	key: string;
	kind: "video" | "image" | "text" | "clip";
	title: string;
	/** What a post says, or what is said in a clip idea. */
	text: string;
	/** Where it plays; null when there is nothing to play. */
	src: string | null;
	/** A still of it, shown before it plays. */
	poster: string | null;
	seconds: number | null;
	/** The recording a clip idea is from. */
	source: string;
	/** Where it goes, with its text there when that is another. */
	posts: Array<{ platform: string; account: string; text: string }>;
	/** When it is scheduled for. */
	at: string | null;
}

/** Something on the calendar. */
export interface PlanDate {
	id: string;
	title: string;
	at: string;
	posted: boolean;
	/** `url`: the post itself, once its network gave its address. */
	places: Array<{ platform: string; account: string; url: string }>;
}

/** What a plan page may show of its pipeline. */
export interface PlanPipeline {
	items: PlanItem[];
	dates: PlanDate[];
	accounts: Array<{ platform: string; name: string; avatarUrl: string; profileUrl: string }>;
	sources: Array<{ name: string; seconds: number | null }>;
	/** The logo in its brand guide; empty: none. */
	logo: string;
}

/** An address someone left on the plan. */
export interface PlanLink {
	id: string;
	url: string;
	note: string;
	by: string;
	at: string;
	/** Added by the viewer's own account, who may take it away. */
	mine: boolean;
}

/** A pipeline's plan page as the pipeline's own people see it, in its Plan link box. */
export interface PipelinePlan {
	/** Null: it has none. `name`: the page is at /plan/<name>. `owner`: the pipeline is the viewer's own. */
	plan: { name: string; title: string; on: boolean; hasPassword: boolean; approvers: Approvers; owner: boolean; steerId: string } | null;
	/** What there is on it to film: its posts to approve and its research's ideas, the approved first and the rejected last. */
	ideas: PostToApprove[];
	/** What was said of its videos and clip ideas, the last said first. */
	said: Array<Said & { key: string; title: string }>;
	links: PlanLink[];
	/** While it has none: the viewer's own plans that no pipeline has. */
	free: Array<{ id: string; title: string }>;
}

/** Why a plan cannot be put on a pipeline: no name for a page, someone else's plan, another pipeline's, or the pipeline has one. */
export type PlanLinkProblem = "name" | "taken" | "elsewhere" | "pipeline";

export const VIDEO = "video:";
export const CLIP = "clip:";

/** The blocks that show a pipeline's things. A layout without any gets the first two (withPipelineBlocks). */
export const PIPELINE_BLOCKS: readonly string[] = ["plan-videos", "plan-calendar", "plan-accounts", "plan-sources"];

/** Blocks with `added` before the first of `types`, or last. */
export function addBefore(blocks: readonly PageBlock[], types: readonly string[], added: readonly PageBlock[]): PageBlock[] {
	const at = blocks.findIndex((b) => types.includes(b.type));
	return at < 0 ? [...blocks, ...added] : [...blocks.slice(0, at), ...added, ...blocks.slice(at)];
}

/**
 * A layout with `added` in it, unless it already shows something of a pipeline's: before the first part
 * about the market, the posts or the price, so whoever comes back has something to approve.
 */
export const withPipelineBlocks = (blocks: readonly PageBlock[], added: readonly PageBlock[]): PageBlock[] => (blocks.some((b) => PIPELINE_BLOCKS.includes(b.type)) ? [...blocks] : addBefore(blocks, ["client-plan", "plan-platforms", "packages", "estimator"], added));

/**
 * What of its pipeline, its links and its weekly numbers a page shows, for the server to load no more than
 * that for people who only have the link. `blocks` null: the usual layout.
 */
export function pipelineParts(blocks: readonly PageBlock[] | null): { videos: boolean; ideas: boolean; dates: boolean; accounts: boolean; sources: boolean; logo: boolean; links: boolean; numbers: boolean } {
	const shown = blocks?.filter((b) => !b.hidden);
	const has = (type: string) => shown?.some((b) => b.type === type) ?? false;
	const clips = shown?.filter((b) => b.type === "plan-videos").map((b) => b.props.show);
	return {
		videos: clips?.some((show) => show !== "ideas") ?? true,
		ideas: clips?.some((show) => show !== "videos") ?? true,
		dates: shown ? has("plan-calendar") : true,
		accounts: has("plan-accounts"),
		sources: has("plan-sources"),
		logo: shown?.some((b) => b.type === "plan-letter" && b.props.logo === "pipeline") ?? false,
		links: shown ? has("plan-links") : true,
		numbers: shown ? has("plan-numbers") : true,
	};
}

/** For whoever edits a page: a block they add has something in it at once. */
export const ALL_PARTS: ReturnType<typeof pipelineParts> = { videos: true, ideas: true, dates: true, accounts: true, sources: true, logo: true, links: true, numbers: true };
