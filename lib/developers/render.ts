/**
 * A developer page's Markdown as HTML (docs/developers/*.md, shown at
 * /developers): the site's own small renderer (lib/mcp/render-markdown.ts)
 * with two things added.
 *
 * - The HighLevel sign-up link. A page writes it as a Markdown link to
 *   `highlevel-signup:` and never as an address, so the address is the one
 *   this install shows everywhere (lib/developers/page.ts) and the anchor is
 *   marked as what it is: `rel="sponsored noopener"`, as lib/ghl/referral.ts
 *   asks of an affiliate link (components/linked-text.tsx does the same).
 * - The "on this page" list: the page's `##` headings with the ids the
 *   renderer gave them.
 *
 * Pure: no imports but the renderer, safe in a test.
 */
import { renderMarkdownToHtml } from "@/lib/mcp/render-markdown";

/** What a page writes in place of the HighLevel sign-up address. */
export const HIGHLEVEL_SIGNUP_LINK_TOKEN = "highlevel-signup:";
/** How the sign-up link is marked. `sponsored` says it is a paid (affiliate) link. */
export const AFFILIATE_LINK_REL = "sponsored noopener";

export interface DeveloperDocHeading {
	id: string;
	text: string;
}

export interface RenderedDeveloperDoc {
	html: string;
	/** The page's `##` headings, in order. */
	headings: DeveloperDocHeading[];
}

function escapeAttribute(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function unescapeText(html: string): string {
	return html
		.replace(/<[^>]+>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");
}

/** An https address, or null: the sign-up link is never anything else. */
export function httpsUrlOrNull(value: string | null | undefined): string | null {
	if (!value) return null;
	try {
		const url = new URL(value.trim());
		return url.protocol === "https:" ? url.toString() : null;
	} catch {
		return null;
	}
}

/**
 * The renderer draws a numbered list as bullets and drops the numbers. These
 * pages are steps to follow in order, so each number is kept as the start of
 * its item ("1. Do this" becomes the item "**1.** Do this"). Code blocks are
 * left as written.
 */
function numberedSteps(markdown: string): string {
	let inCode = false;
	return markdown
		.split("\n")
		.map((line) => {
			if (line.startsWith("```")) {
				inCode = !inCode;
				return line;
			}
			return inCode ? line : line.replace(/^(\d+)\.\s+/, "- **$1.** ");
		})
		.join("\n");
}

export function renderDeveloperDoc(markdown: string, links: { highLevelSignupUrl: string }): RenderedDeveloperDoc {
	const signup = httpsUrlOrNull(links.highLevelSignupUrl);
	let html = renderMarkdownToHtml(numberedSteps(markdown));
	if (html.includes(`href="${HIGHLEVEL_SIGNUP_LINK_TOKEN}"`)) {
		if (!signup) throw new Error("The HighLevel sign-up link must be an https address.");
		html = html
			.split(`<a href="${HIGHLEVEL_SIGNUP_LINK_TOKEN}">`)
			.join(`<a href="${escapeAttribute(signup)}" rel="${AFFILIATE_LINK_REL}" target="_blank" data-affiliate-link>`);
	}
	const headings: DeveloperDocHeading[] = [];
	for (const match of html.matchAll(/<h2 id="([^"]*)">([\s\S]*?)<\/h2>/g)) {
		headings.push({ id: unescapeText(match[1]), text: unescapeText(match[2]) });
	}
	return { html, headings };
}
