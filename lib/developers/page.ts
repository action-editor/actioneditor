/**
 * What a page of /developers shows (src/routes/developers/{-$slug}.tsx): the
 * page's Markdown rendered, its headings and the sidebar's list.
 *
 * The Markdown is read through lib/build/repo-files.ts, so docs/developers is
 * listed in `RUNTIME_FILES` (vite.config.mts) and the pages are in the built
 * server too.
 *
 * Server only: it imports the HighLevel plugin for this install's sign-up link.
 */
import { PROJECT_HOME } from "../site/project-home";
import { highLevelPublisher } from "@/integrations/highlevel";
import { readRepoFile, repoFileExists } from "@/lib/build/repo-files";
import { HIGHLEVEL_REFERRAL_URL } from "@/lib/ghl/referral";
import { DEVELOPER_DOCS, type DeveloperDocGroup, developerDocFile, developerDocPath, getDeveloperDoc } from "./docs";
import { type DeveloperDocHeading, httpsUrlOrNull, renderDeveloperDoc } from "./render";

export const DEVELOPER_DOCS_URL = `${PROJECT_HOME}/developers`;

/**
 * Where "sign up for HighLevel" goes on this install: the address Settings
 * shows for the HighLevel publisher (`HIGHLEVEL_SIGNUP_URL` when the install
 * sets its own, integrations/highlevel/publisher.ts), else Action Editor's
 * referral link. Either way it is shown as an affiliate link.
 */
export function highLevelSignupUrl(env: Record<string, string | undefined> = process.env): string {
	return httpsUrlOrNull(highLevelPublisher.signupUrl(env)) ?? HIGHLEVEL_REFERRAL_URL;
}

export interface DeveloperDocNavItem {
	slug: string;
	title: string;
	group: DeveloperDocGroup;
	path: string;
}

export interface DeveloperDocPage {
	slug: string;
	title: string;
	description: string;
	group: DeveloperDocGroup;
	html: string;
	headings: DeveloperDocHeading[];
	nav: DeveloperDocNavItem[];
}

export function developerDocNav(): DeveloperDocNavItem[] {
	return DEVELOPER_DOCS.map((doc) => ({ slug: doc.slug, title: doc.title, group: doc.group, path: developerDocPath(doc.slug) }));
}

export function readDeveloperDocMarkdown(slug: string): string {
	const file = developerDocFile(slug);
	if (!getDeveloperDoc(slug) || !repoFileExists(file)) throw new Error(`Developer page missing: ${file}`);
	return readRepoFile(file);
}

/** The page for a slug, or null when there is no such page. */
export function loadDeveloperDocPage(slug: string, env: Record<string, string | undefined> = process.env): DeveloperDocPage | null {
	const doc = getDeveloperDoc(slug);
	if (!doc) return null;
	const { html, headings } = renderDeveloperDoc(readDeveloperDocMarkdown(slug), { highLevelSignupUrl: highLevelSignupUrl(env) });
	return { slug: doc.slug, title: doc.title, description: doc.description, group: doc.group, html, headings, nav: developerDocNav() };
}
