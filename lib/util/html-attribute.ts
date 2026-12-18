/**
 * One attribute of an HTML or XML tag, as the page means it: inside quotes an
 * `&` is written `&amp;`, so an address has to be decoded before it is
 * fetched or kept. Browser-safe.
 */

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Each entity once, in one pass: `&amp;lt;` is the text `&lt;`, not `<`. One that names no character stays as written. */
export function decodeAttribute(raw: string): string {
	return raw.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi, (whole, hex?: string, dec?: string, name?: string) => {
		if (name) return NAMED[name.toLowerCase()] ?? whole;
		const code = hex ? Number.parseInt(hex, 16) : Number(dec);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/** The decoded value of a quoted attribute, or null when the tag has none. */
export function tagAttribute(tag: string, name: string): string | null {
	const value = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(tag)?.[1];
	return value === undefined ? null : decodeAttribute(value);
}
