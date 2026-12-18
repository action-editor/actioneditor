/**
 * What a page has besides its blocks: its title, and what search results and
 * link previews show. A site page's (lib/pages/site.ts) and each language's
 * homepage (lib/pages/store.ts) are kept in their `pages` row's `data`.
 * Client-safe: /admin's forms read the same fields.
 */

import { sanitizeFields, str } from "./fields";
import type { BlockField } from "./types";

export const PAGE_DETAILS: readonly BlockField[] = [
	{ key: "title", label: "Title", kind: "text", max: 120 },
	{ key: "description", label: "Description", kind: "text", max: 300 },
	{ key: "image", label: "Share picture", kind: "image" },
];

export interface PageDetails {
	title: string;
	description: string;
	image: string;
}

export const NO_DETAILS: PageDetails = { title: "", description: "", image: "" };

/** Stored details read back: anything that is not text is empty. */
export function pageDetailsOf(raw: unknown): PageDetails {
	const data = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	return { title: str(data, "title"), description: str(data, "description"), image: str(data, "image") };
}

/** Details as sent, checked (lib/pages/fields.ts). Throws PageInputError. */
export function sanitizePageDetails(raw: Record<string, unknown>): PageDetails {
	return pageDetailsOf(sanitizeFields(PAGE_DETAILS, raw));
}
