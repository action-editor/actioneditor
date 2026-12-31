/** Reading a post's fields from a service's answer. Pure and browser-safe. */
import { cutText } from "@/lib/util/cut-text";

/** A count, or null for a missing one. Instagram says -1 for likes the owner hides. */
export const count = (...values: unknown[]): number | null => {
	const n = values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
	return n === undefined ? null : Math.round(n);
};
export const words = (v: unknown): string => (typeof v === "string" ? cutText(v.replace(/\s+/g, " ").trim(), 300) : "");
export const webAddress = (v: unknown): string => (typeof v === "string" && /^https:\/\//.test(v) && v.length <= 500 ? v : "");
export const moment = (v: unknown): string | null => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
export const idText = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? cutText(String(v), 200) : "");
/** How long a video is: a number of seconds, or a time such as "1:02:03" or "4:05"; nothing for anything else. */
export function lasting(v: unknown): number | undefined {
	if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
	if (typeof v !== "string" || !/^\d{1,3}(:\d{1,2}){1,2}$/.test(v.trim())) return undefined;
	return v.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0) || undefined;
}
