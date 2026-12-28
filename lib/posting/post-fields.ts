/** Reading a post's fields from a service's answer. Pure and browser-safe. */

/** A count, or null for a missing one. Instagram says -1 for likes the owner hides. */
export const count = (...values: unknown[]): number | null => {
	const n = values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
	return n === undefined ? null : Math.round(n);
};
export const words = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 300) : "");
export const webAddress = (v: unknown): string => (typeof v === "string" && /^https:\/\//.test(v) && v.length <= 500 ? v : "");
export const moment = (v: unknown): string | null => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
export const idText = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).slice(0, 200) : "");
