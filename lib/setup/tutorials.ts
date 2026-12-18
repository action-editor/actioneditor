/**
 * The walkthrough tutorials on /admin (src/screens/admin-tutorials.tsx): which steps each has,
 * which tab a step opens, what it points at, and what can be checked. The words are in
 * lib/i18n/messages/<locale>/installSetup.json under `tutorials.<id>.steps.<step>`: `title` and
 * `do` (the things to do, numbered "1", "2", …; `actions` here says how many).
 *
 * They are code, not courses of Training: a new install has no database yet when it needs them.
 *
 * The setup tutorial starts before the reader has a site. Its `beforeSite` steps are read on
 * someone else's site (actioneditor.com/admin, which needs no sign-in to read it), and its "open"
 * step leads to the same tutorial on the reader's own.
 *
 * Pure and browser-safe.
 */

/** What the panel can ask the site about a step. */
export type TutorialCheck = "signedIn" | "owner" | "database" | "files" | "keys";

/** A tool the panel draws under a step's text. */
export type TutorialTool = "secrets" | "installCommands" | "updateCommands" | "siteAddress" | "appSignIn";

export interface TutorialStep {
	id: string;
	/** How many numbered things to do it has in the messages. */
	actions: number;
	/** The /admin tab the step is about: opened with the step. */
	tab?: "keys" | "database" | "files" | "site" | "access" | "payments";
	/** What is outlined on that tab while the step is open: the section of the heading with this id, or every section marked `data-tutorial` with it. */
	target?: string;
	check?: TutorialCheck;
	tool?: TutorialTool;
	/** Done before the reader has a site of their own. */
	beforeSite?: boolean;
}

export interface Tutorial {
	id: "setup" | "update" | "payments";
	steps: readonly TutorialStep[];
}

export const TUTORIALS: readonly Tutorial[] = [
	{
		id: "setup",
		steps: [
			{ id: "project", actions: 2, beforeSite: true },
			{ id: "cloud", actions: 2, beforeSite: true },
			{ id: "secrets", actions: 3, beforeSite: true, tool: "secrets" },
			{ id: "app", actions: 3, beforeSite: true, tool: "installCommands" },
			{ id: "open", actions: 1, beforeSite: true, tool: "siteAddress" },
			{ id: "signin", actions: 2, target: "admin-sign-in", check: "signedIn" },
			{ id: "database", actions: 3, tab: "database", target: "setup-db-title", check: "database" },
			{ id: "files", actions: 2, tab: "files", target: "setup-files-title", check: "files" },
			{ id: "owner", actions: 3, check: "owner", tool: "appSignIn" },
			{ id: "keys", actions: 2, tab: "keys", target: "setup-keys-title", check: "keys" },
			{ id: "site", actions: 2, tab: "site", target: "site-access" },
			{ id: "publish", actions: 3 },
		],
	},
	{
		id: "update",
		steps: [
			{ id: "push", actions: 2, tool: "updateCommands" },
			{ id: "publish", actions: 2 },
			{ id: "database", actions: 2, tab: "database", target: "setup-db-title", check: "database" },
			{ id: "files", actions: 2, tab: "files", target: "setup-files-title", check: "files" },
		],
	},
	{
		id: "payments",
		steps: [
			{ id: "keys", actions: 2, tab: "payments", target: "setup-storage" },
			{ id: "provider", actions: 3, tab: "payments", target: "setup-payment" },
			{ id: "email", actions: 3, tab: "payments", target: "setup-email" },
			{ id: "sell", actions: 2, tab: "access", target: "admin-access" },
		],
	},
];

export type TutorialId = Tutorial["id"];

export function tutorialById(id: unknown): Tutorial | null {
	return TUTORIALS.find((t) => t.id === id) ?? null;
}

/** The step named in the address, else the first one not done, else the last. */
export function currentStep(tutorial: Tutorial, step: unknown, done: ReadonlySet<string>): TutorialStep {
	return (
		tutorial.steps.find((s) => s.id === step) ??
		tutorial.steps.find((s) => !done.has(s.id)) ??
		(tutorial.steps[tutorial.steps.length - 1] as TutorialStep)
	);
}

/**
 * The steps behind the reader: those they marked, those the site itself shows are done, and, on a
 * site of their own, everything it took to get one.
 */
export function doneSteps(tutorial: Tutorial, marked: readonly string[], site: { own: boolean; signedIn: boolean; owner: boolean }): Set<string> {
	const done = new Set(marked.filter((id) => tutorial.steps.some((s) => s.id === id)));
	for (const s of tutorial.steps) {
		if (s.beforeSite && site.own) done.add(s.id);
		if (s.check === "signedIn" && site.signedIn) done.add(s.id);
		if (s.check === "owner" && site.signedIn && site.owner) done.add(s.id);
	}
	return done;
}

/** The secrets a site needs that are just long random values, made in the browser for the reader to copy. */
export const RANDOM_SECRETS = ["SETUP_TOKEN", "GHL_SHARED_SECRET", "WORKER_TOKEN_SECRET", "CREDENTIALS_KEY"] as const;

/** Run on the reader's own computer (docs/self-host-ai-studio.md, step 3). The two addresses are theirs to fill in. */
export const INSTALL_COMMANDS = `git clone APP_REPOSITORY action-editor
git clone YOUR_PROJECT_REPOSITORY my-install
cd action-editor && pnpm install
node scripts/tanstack/ai-studio-export.mjs ../my-install
cd ../my-install
git add -A && git commit -m "Action Editor" && git push`;

export const UPDATE_COMMANDS = `cd my-install && git pull
cd ../action-editor && git pull && pnpm install
node scripts/tanstack/ai-studio-export.mjs ../my-install
cd ../my-install
git add -A && git commit -m "Update Action Editor" && git push`;

/** The site's origin from what someone typed (`name.vibepreview.app`, or a whole address). Null when it is not a public site. */
export function siteOriginFrom(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
		if (url.protocol !== "https:" || url.username || url.password || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(url.hostname)) return null;
		return url.origin;
	} catch {
		return null;
	}
}
