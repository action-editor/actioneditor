import { useFormatter, useTranslations } from "use-intl";

/** What is said of the last day to film an idea, YYYY-MM-DD; nothing of one that can be filmed any day. */
export function useFilmBy(): (day: string | undefined) => string {
	const t = useTranslations("business.plan");
	const format = useFormatter();
	return (day) => (day ? t("filmBy", { date: format.dateTime(new Date(day), { dateStyle: "medium", timeZone: "UTC" }) }) : "");
}
