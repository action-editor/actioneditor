import { useTranslations } from "use-intl";
import { searchText } from "@/src/search";

/**
 * What the HighLevel pages (/ext/…) share: the location and company
 * HighLevel puts in the address, under either spelling, and the line shown
 * while a page's data loads.
 */

export function ghlSearch(search: Record<string, unknown>): {
	location_id?: string;
	locationId?: string;
	company_id?: string;
	companyId?: string;
	inspiration?: string;
} {
	return {
		location_id: searchText(search.location_id),
		locationId: searchText(search.locationId),
		company_id: searchText(search.company_id),
		companyId: searchText(search.companyId),
		inspiration: searchText(search.inspiration),
	};
}

export type GhlSearch = ReturnType<typeof ghlSearch>;

/** The location and company a page's server function checks the session against. */
export function ghlContext(search: GhlSearch) {
	return {
		locationId: search.location_id || search.locationId || "",
		companyId: search.company_id || search.companyId || "",
	};
}

/** Shown in the HighLevel layout's scrolling column while a page loads. */
export function GhlLoading() {
	const t = useTranslations("appPages.common");
	return <div style={{ padding: 24, fontFamily: "var(--font-ui)" }}>{t("loading")}</div>;
}
