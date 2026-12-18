import {
	clampPrice,
	isAssetKind,
	isProductType,
	type ProductLabIntake,
	type ProductLabTemplateGroupLink,
} from "./types";
import { CALENDAR_MAX_DAYS, isIsoDate } from "./starter-outline";

function parseGroups(raw: unknown): ProductLabTemplateGroupLink[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: ProductLabTemplateGroupLink[] = [];
	const seen = new Set<string>();
	for (const row of raw) {
		if (!row || typeof row !== "object") continue;
		const r = row as Record<string, unknown>;
		const id = typeof r.id === "string" ? r.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push({ id, name: String(r.name ?? "").trim() || "Template group" });
	}
	return out.length ? out : undefined;
}

export function parseProductLabIntake(raw: unknown): ProductLabIntake | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const media = Array.isArray(r.media)
		? r.media.filter((x): x is NonNullable<ProductLabIntake["media"]>[number] => {
				return typeof x === "string" && isAssetKind(x) && x !== "file";
			})
		: undefined;
	const productType =
		r.productType === "auto" || (typeof r.productType === "string" && isProductType(r.productType))
			? (r.productType as ProductLabIntake["productType"])
			: "auto";
	const pipelineId = typeof r.pipelineId === "string" && r.pipelineId.trim() ? r.pipelineId.trim() : undefined;
	return {
		niche: String(r.niche ?? ""),
		problem: String(r.problem ?? ""),
		audience: String(r.audience ?? ""),
		priceUsd: clampPrice(r.priceUsd),
		productType,
		media: media?.length ? media : undefined,
		presenterId: typeof r.presenterId === "string" && r.presenterId.trim() ? r.presenterId.trim() : undefined,
		pipelineId,
		pipelineName:
			pipelineId && typeof r.pipelineName === "string" && r.pipelineName.trim() ? r.pipelineName.trim() : undefined,
		templateGroups: pipelineId ? parseGroups(r.templateGroups) : undefined,
		calendarMonth:
			typeof r.calendarMonth === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(r.calendarMonth.trim())
				? r.calendarMonth.trim()
				: undefined,
		...parseCalendarSpan(r),
	};
}

/** The "N days of …" part of an intake: days 1–60, a short theme, an optional real start date. */
function parseCalendarSpan(
	r: Record<string, unknown>,
): Pick<ProductLabIntake, "calendarDays" | "calendarTheme" | "calendarStart"> {
	const days = Math.round(Number(r.calendarDays));
	if (!Number.isFinite(days) || days < 1) return {};
	const theme = typeof r.calendarTheme === "string" ? r.calendarTheme.trim().slice(0, 40) : "";
	const start = typeof r.calendarStart === "string" ? r.calendarStart.trim() : "";
	return {
		calendarDays: Math.min(days, CALENDAR_MAX_DAYS),
		...(theme ? { calendarTheme: theme } : {}),
		...(isIsoDate(start) ? { calendarStart: start } : {}),
	};
}
