/**
 * One search parameter as text. The router reads `?id=123` as the number 123
 * and `?on=true` as a boolean; the pages here want what was written in the
 * address.
 */
export function searchText(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return undefined;
}
