/**
 * Pages made of blocks. A page is an ordered
 * list of blocks; each block type is one module in lib/pages/blocks/, listed in
 * lib/pages/blocks/index.ts, with its view in components/pages/block-views.tsx. Shared by the server (checking what is saved,
 * rendering) and the browser (the editor in /admin → Pages, its preview), so
 * nothing here reaches the database or Node.
 */

import type { ReactNode } from "react";
import type { PlanPackage, PlanResearch } from "@/lib/business/client-plan";
import type { IdeaVideos } from "@/lib/business/idea-video-store";
import type { PlanWeek } from "@/lib/business/plan-week";
import type { Goal } from "@/lib/onboarding/goals";
import type { PlanSums } from "./estimate";
import type { Answer, Approvers, PlanLink, PlanPipeline } from "./plan-items";

/** A value a block's props can hold: plain JSON, so a page passes through a server function's loader data as it is. */
export type PageJson = string | number | boolean | null | PageJson[] | { [key: string]: PageJson };

export type PageProps = { [key: string]: PageJson };

/** A block's id. */
export const BLOCK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** One block in a page, as stored in `pages.blocks`. */
export interface PageBlock {
	/** Unique within its page ({@link BLOCK_ID}). */
	id: string;
	type: string;
	props: PageProps;
	/** Kept in the page but not shown. */
	hidden?: boolean;
	/**
	 * Only in a kind's layout (lib/pages/kind-settings.ts): drawn on every page
	 * of the kind, above or below the page's own blocks, and changed only by
	 * the site's owner. Never stored in a page.
	 */
	locked?: "top" | "bottom";
}

/** A value someone sent that a page cannot hold; its message is shown to them as it is. */
export class PageInputError extends Error {}

/** One field of a block's editor form. The editor (components/pages/page-editor.tsx) draws it. */
export type BlockField =
	| { key: string; label: string; kind: "text"; max: number; help?: string }
	| { key: string; label: string; kind: "textarea"; max: number; help?: string }
	| { key: string; label: string; kind: "select"; options: readonly { value: string; label: string }[]; help?: string }
	/** A link: a path on this site ("/privacy"), an https address, or mailto:. */
	| { key: string; label: string; kind: "link"; help?: string }
	/** A picture: a file on this site ("/landing/og.jpg") or an https address. */
	| { key: string; label: string; kind: "image"; help?: string; /** Any file, not only a picture (a PDF to download). */ anyFile?: boolean }
	/** A video: a video file on this site or an https one, or a YouTube, Vimeo or Loom link (lib/pages/embeds.ts). */
	| { key: string; label: string; kind: "video"; help?: string }
	/** An email address, without mailto:. */
	| { key: string; label: string; kind: "email"; help?: string }
	/** A phone number as written for people: digits, spaces, + ( ) - . and an extension. */
	| { key: string; label: string; kind: "phone"; help?: string }
	/** A link to one of the services an embed block takes (lib/pages/embeds.ts). */
	| { key: string; label: string; kind: "embed"; help?: string }
	/** A number within limits (a calculator's starting values). */
	| { key: string; label: string; kind: "number"; min: number; max: number; step?: number; help?: string }
	/** A list of short lines (a feature's points). */
	| { key: string; label: string; kind: "lines"; max: number; maxItems: number; help?: string }
	/** A list of items, each with its own fields (FAQ questions, cards). */
	| {
			key: string;
			label: string;
			kind: "items";
			fields: readonly BlockField[];
			maxItems: number;
			itemLabel: string;
			help?: string;
			/** Each item is a file, so several can be added at once: the fields that take its name, a picture's address, and any other file's. */
			fromFiles?: { name: string; image: string; other: string };
	  }
	/**
	 * Things of the page's own member, chosen from the app (stage 4): ids,
	 * at most `max`. Checked as ids here; that they are the member's is
	 * checked on save (lib/pages/app-blocks.ts), and again when drawn.
	 */
	| { key: string; label: string; kind: "pick"; source: AppSource; max: number; help?: string };

/** Where a pick field's choices come from: the member's library files, finished exports, editor templates or storylines. */
export type AppSource = "library" | "renders" | "templates" | "storylines";

/** One media file an app block shows, through a short-lived address (lib/pages/app-blocks.ts). */
export interface AppMedia {
	id: string;
	name: string;
	kind: "video" | "image" | "audio";
	/** null: the file can't be shown ("This clip isn't available"). */
	src: string | null;
	poster: string | null;
}

/** What an app block shows, loaded on the server for the page being drawn. */
export type AppBlockData =
	| { type: "media"; items: AppMedia[] }
	/** `video`: the template's latest finished export, played in place of its picture (the block's `preview` choice). */
	| { type: "template"; name: string; thumb: string | null; video: AppMedia | null; available: boolean }
	| {
			type: "storyline";
			name: string;
			video: AppMedia | null;
			scenes: { id: string; script: string; frame: string | null }[];
			available: boolean;
	  };

/** The words app blocks show visitors, in the page's language. */
export interface AppViewLabels {
	unavailable: string;
	openCopy: string;
	signInToCopy: string;
	templateGone: string;
	storylineGone: string;
	scene: (n: number) => string;
}

/** On a plan page (/plan/<name>): what it has of its pipeline, the links left there, and what the viewer may do with them. */
export interface PlanOnPage {
	/** The page is at /plan/<name>; empty in the sample. */
	name: string;
	/** What it is for: the ways of earning its calculator opens with. */
	goals: Goal[];
	/** Null: the plan has no pipeline. */
	pipeline: PlanPipeline | null;
	links: PlanLink[];
	/** The numbers of its accounts, the newest week first. */
	weeks: PlanWeek[];
	/** May change the plan. */
	edit: boolean;
	/** Is told what an empty block waits for. */
	waits: boolean;
	comments: boolean;
	/** May leave links. */
	adding: boolean;
	/** What they write carries their account's name; anyone else is asked for one. */
	signedIn: boolean;
	/** May approve and ask for changes; `approvers`: who may. */
	approve: boolean;
	approvers: Approvers;
	/** Where someone without an account signs in and comes back. */
	signInHref: string;
	/** Each of these rejects when it was not kept. `status` "" takes an answer back. */
	say: (key: string, said: { status?: Answer | ""; comment?: string }, name: string) => Promise<void>;
	addLink: (link: { url: string; note: string }, name: string) => Promise<void>;
	removeLink: (id: string) => Promise<void>;
	/** Tells the site's owner that they want this product in place of the smaller one they pay for. */
	moveUp: (productId: string) => Promise<void>;
}

/** What a block's view is given besides its own props. */
export interface BlockViewContext {
	/** On a plan with research, and in the editor of the layout clients' plans have: what the client plan blocks show. Missing elsewhere: they show nothing. */
	clientPlan?: PlanResearch;
	/** On a plan the site's owner made: what they sell (/admin → Access, "Show on client plans"). */
	packages?: PlanPackage[];
	/** On a plan: what the blocks of its pipeline show. Missing elsewhere: they show nothing. */
	plan?: PlanOnPage;
	/** On a plan at /plan/<name>: its working parts, by block type (lib/pages/blocks/plan-sections.ts). */
	planSections?: Record<string, () => ReactNode>;
	/** On a plan the viewer may edit: puts an idea among the posts to approve. */
	addIdea?: (idea: { title: string; body: string; platform: string }) => Promise<boolean>;
	/** On a plan the viewer may edit: the scripts of its ideas, and where their videos are made. */
	ideaVideos?: IdeaVideos & { plan: string };
	/** On a plan: what its calculator starts from in place of the usual and, for its own people, a way to keep that (null: the usual again). */
	sums?: PlanSums | null;
	keepSums?: (sums: PlanSums | null) => Promise<unknown>;
	/** The blocks its buttons lead to, by the word each has after "#" (lib/pages/links.ts linkedBlocks). Missing in the editor: every button is drawn. */
	linked?: ReadonlyMap<string, string>;
	/** Where "Sign up" goes (lib/editor/session.ts guestSignInHref). */
	signUpHref: string;
	/** Where a feature card that shows the MCP address points AI clients. */
	mcpUrl: string;
	/**
	 * On a page without the live editor (the site owner's own pages, a
	 * homepage without its Live editor block): where "Open the editor" buttons
	 * lead. Missing on a homepage that runs the editor, whose buttons open it
	 * in place.
	 */
	openHref?: string;
	/** Where the header's logo leads (home, "/"); missing: the logo is no link (the homepage itself, with the editor). */
	homeHref?: string;
	/** The page's own address ("/press", "/" for the homepage), which a downloads block's links name. Missing in the editor's preview. */
	pagePath?: string;
	/**
	 * App blocks (stage 4) on a member's page: what each shows, by block id,
	 * and where "Open a copy" posts. Missing (the editor's preview, the
	 * homepage): app blocks show what was chosen without loading it.
	 */
	app?: { data: Record<string, AppBlockData>; labels: AppViewLabels; handle: string; signedIn: boolean };
}

export interface BlockDefinition {
	type: string;
	/** In the editor's "Add a block" list and on the block's row. */
	label: string;
	/** One line under the label in "Add a block". */
	summary: string;
	fields: readonly BlockField[];
	/** A new block's props. */
	empty: () => PageProps;
	/**
	 * Every saved block's props pass through here: unknown keys dropped, text
	 * trimmed and capped, links checked. Throws PageInputError for a value it
	 * cannot keep. Pages are public, so nothing unchecked is stored.
	 */
	sanitize: (props: Record<string, unknown>) => PageProps;
}

/**
 * A block's view is in components/pages/block-views.tsx (lib does not import
 * components, and views use the landing page's buttons and plan cards). It
 * renders on the server, where crawlers and link previews read it, and in the
 * editor's preview: no data loading, everything shown is in its props.
 */
