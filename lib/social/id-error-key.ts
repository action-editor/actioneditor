/**
 * The English errors `parsePlanId`, `parseUgcId` and `parseSocialId` return,
 * keyed for translation at display (`appPages.idErrors.<key>`). The parsers
 * stay English: API routes return their text. Unknown text has no key.
 */
export function idErrorKey(
	message: string,
): { key: string; values?: Record<string, string | number> } | null {
	const kind = "(?:plan|ugc|social) id";
	if (new RegExp(`^${kind} is required$`).test(message)) return { key: "required" };
	let m = new RegExp(`^${kind} must be at least (\\d+) characters$`).exec(message);
	if (m) return { key: "tooShort", values: { min: Number(m[1]) } };
	m = new RegExp(`^${kind} must be at most (\\d+) characters$`).exec(message);
	if (m) return { key: "tooLong", values: { max: Number(m[1]) } };
	if (new RegExp(`^${kind} may only contain lowercase letters, digits, and dashes$`).test(message))
		return { key: "invalidChars" };
	m = new RegExp(`^"(.*)" is a reserved ${kind}$`).exec(message);
	if (m) return { key: "reserved", values: { id: m[1] } };
	return null;
}

/** Translates a known id error with `t` (scoped to `appPages.idErrors`). */
export function translateIdError(
	message: string,
	t: (key: never, values?: never) => string,
): string {
	const found = idErrorKey(message);
	return found ? t(found.key as never, found.values as never) : message;
}
