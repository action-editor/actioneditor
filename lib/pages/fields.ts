/**
 * Checking a block's props against its fields (lib/pages/types.ts BlockField):
 * the one place saved page text, links and pictures are checked. A block's
 * sanitize is usually just `sanitizeFields(fields, props)`.
 */

import { EMBED_SERVICES, embedFor, videoFor } from "./embeds";
import { BLOCK_ID, type BlockField, PageInputError, type PageJson, type PageProps } from "./types";

const MAX_LINK = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A link a page may hold: this site's own path, https, or mailto. Never javascript:, data: or "//host". */
export function safeHref(value: string): boolean {
	if (value.length > MAX_LINK) return false;
	if (/^\/(?!\/|\\)/.test(value)) return !/[\s<>"]/.test(value);
	if (/^mailto:[^\s<>"]+@[^\s<>"]+$/i.test(value)) return true;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** Pure: what a link to a block of its own page names ("#packages" → "packages", see links.ts linkedBlocks); null for any other link. */
export function blockLinked(href: string): string | null {
	const word = href.startsWith("#") ? href.slice(1) : "";
	return BLOCK_ID.test(word) ? word : null;
}

/** An email address a page may link to: one address, nothing that would add to the mailto: link. */
export function safeEmail(value: string): boolean {
	return value.length <= 200 && /^[^\s<>"'@?&,;:/\\]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value);
}

/** A phone number written for people, or null: its tel: link, digits only, with an extension when it has one. */
export function phoneHref(value: string): string | null {
	const m = /^(\+?)([\d\s().-]+?)(?:\s*(?:x|ext\.?)\s*(\d{1,8}))?$/i.exec(value.trim());
	const digits = m?.[2].replace(/\D/g, "") ?? "";
	if (!m || digits.length < 3 || digits.length > 15) return null;
	return `tel:${m[1]}${digits}${m[3] ? `;ext=${m[3]}` : ""}`;
}

/** A picture a page may show: this site's own file or an https address. */
export function safeImageSrc(value: string): boolean {
	return !value.startsWith("mailto:") && safeHref(value);
}

function asText(value: unknown, label: string, max: number, multiline: boolean): string {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") throw new PageInputError(`${label} must be text.`);
	// Line breaks only where the field takes them; other control characters never.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
	let text = value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
	text = multiline ? text.trim() : text.replace(/\s+/g, " ").trim();
	if (text.length > max) throw new PageInputError(`${label} is longer than ${max} characters.`);
	return text;
}

function sanitizeField(field: BlockField, value: unknown): PageJson {
	switch (field.kind) {
		case "text":
			return asText(value, field.label, field.max, false);
		case "textarea":
			return asText(value, field.label, field.max, true);
		case "select": {
			const options = field.options.map((o) => o.value);
			if (value === undefined || value === null || value === "") return options[0];
			if (typeof value !== "string" || !options.includes(value)) throw new PageInputError(`${field.label}: not one of the choices.`);
			return value;
		}
		case "link":
		case "image": {
			const text = asText(value, field.label, MAX_LINK, false);
			if (!text) return "";
			const ok = field.kind === "link" ? safeHref(text) || blockLinked(text) !== null : safeImageSrc(text);
			if (!ok) {
				throw new PageInputError(
					field.kind === "link"
						? `${field.label}: use a path on this site (/privacy), an https:// address, mailto: or a block of this page (#packages).`
						: `${field.label}: use a file on this site (/landing/…) or an https:// address.`,
				);
			}
			return text;
		}
		case "email": {
			const text = asText(value, field.label, 200, false);
			if (text && !safeEmail(text)) throw new PageInputError(`${field.label}: use one email address, such as press@example.com.`);
			return text;
		}
		case "phone": {
			const text = asText(value, field.label, 60, false);
			if (text && !phoneHref(text)) throw new PageInputError(`${field.label}: use a phone number, such as +1 555 010 0199.`);
			return text;
		}
		case "video": {
			const text = asText(value, field.label, MAX_LINK, false);
			if (text && !videoFor(text)) {
				throw new PageInputError(`${field.label}: use a video file (.mp4, .webm) on this site or an https:// address, or a YouTube, Vimeo or Loom link.`);
			}
			return text;
		}
		case "embed": {
			const text = asText(value, field.label, MAX_LINK, false);
			if (text && !embedFor(text)) throw new PageInputError(`${field.label}: use a link from ${EMBED_SERVICES.join(", ")}.`);
			return text;
		}
		case "number": {
			const n = typeof value === "string" && value.trim() ? Number(value) : (value ?? field.min);
			if (n === "") return field.min;
			if (typeof n !== "number" || !Number.isFinite(n) || n < field.min || n > field.max) throw new PageInputError(`${field.label}: a number from ${field.min} to ${field.max}.`);
			return n;
		}
		case "lines": {
			if (value === undefined || value === null) return [];
			if (!Array.isArray(value)) throw new PageInputError(`${field.label} must be a list.`);
			const lines = value.map((line) => asText(line, field.label, field.max, false)).filter(Boolean);
			if (lines.length > field.maxItems) throw new PageInputError(`${field.label}: at most ${field.maxItems}.`);
			return lines;
		}
		case "pick": {
			if (value === undefined || value === null) return [];
			if (!Array.isArray(value)) throw new PageInputError(`${field.label} must be a list.`);
			const ids = [...new Set(value.filter((v): v is string => typeof v === "string" && UUID.test(v)).map((v) => v.toLowerCase()))];
			if (ids.length !== value.length && value.some((v) => typeof v !== "string" || !UUID.test(v))) {
				throw new PageInputError(`${field.label}: choose from your own.`);
			}
			if (ids.length > field.max) throw new PageInputError(`${field.label}: at most ${field.max}.`);
			return ids;
		}
		case "items": {
			if (value === undefined || value === null) return [];
			if (!Array.isArray(value)) throw new PageInputError(`${field.label} must be a list.`);
			if (value.length > field.maxItems) throw new PageInputError(`${field.label}: at most ${field.maxItems}.`);
			return value.map((item) => {
				if (!item || typeof item !== "object" || Array.isArray(item)) throw new PageInputError(`${field.label}: each ${field.itemLabel} must be an object.`);
				return sanitizeFields(field.fields, item as Record<string, unknown>);
			});
		}
	}
}

/**
 * The props, keeping only the fields' keys, each checked. Throws PageInputError. `start`: what a new block
 * begins with. A number left out, as on a page saved before its field was there, is that one and not the
 * least it may be.
 */
export function sanitizeFields(fields: readonly BlockField[], props: Record<string, unknown>, start: PageProps = {}): PageProps {
	const out: PageProps = {};
	for (const field of fields) out[field.key] = sanitizeField(field, props[field.key] ?? (field.kind === "number" ? start[field.key] : undefined));
	return out;
}

/** A prop read back as text, for views ("" when missing). */
export function str(props: Record<string, unknown>, key: string): string {
	const value = props[key];
	return typeof value === "string" ? value : "";
}

/** A prop read back as a number (0 when missing). */
export function num(props: Record<string, unknown>, key: string): number {
	const value = props[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A prop read back as a list of lines. */
export function lines(props: Record<string, unknown>, key: string): string[] {
	const value = props[key];
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** A prop read back as a list of chosen ids (a pick field). */
export function ids(props: Record<string, unknown>, key: string): string[] {
	const value = props[key];
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** A prop read back as a list of items. */
export function items(props: Record<string, unknown>, key: string): Record<string, unknown>[] {
	const value = props[key];
	return Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v)) : [];
}
