"use client";

/**
 * The weekly readings of a plan's numbers (lib/business/plan-week.ts), for the plan's own people: turned on
 * with a limit on what they may use of the person's Apify credit, and done now by a button. Under a plan's
 * analysis and in Research → Email updates, in the editor's colours.
 */

import { Button, Input } from "@actioneditor/ui";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { loadWeekly, ResearchRefused, runResearchStep, switchWeekly } from "@/lib/business/client";
import { MOST_USD, monthlyUsd, type WeeklyState } from "@/lib/business/plan-week";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";

export function PlanWeekly({ plan, keys, onRead, onSwitch }: { plan: string; /** A link to Settings → Keys. */ keys: (words: ReactNode) => ReactNode; onRead?: () => void; onSwitch?: () => void }) {
	const t = useTranslations("clientPlans.weekly");
	const all = useTranslations("clientPlans");
	const format = useFormatter();
	const locale = useLocale();
	const id = useId();
	const [state, setState] = useState<WeeklyState | null>(null);
	const [limit, setLimit] = useState("");
	/** What is being done, in words. */
	const [doing, setDoing] = useState<string | null>(null);
	const [note, setNote] = useState("");
	const [problem, setProblem] = useState("");
	const show = (got: WeeklyState) => {
		setState(got);
		setLimit(String(got.usd ?? monthlyUsd(got.reads)));
	};
	useEffect(() => void loadWeekly(plan).then(show, () => setProblem("load")), [plan]);

	const alert = problem ? (
		<p role="alert" className="break-words text-red-11">
			{problem === "load" ? all("loadFailed") : problem}
		</p>
	) : null;
	if (!state) return alert ?? <p role="status">{all("loading")}</p>;

	const { reads, usd, by, offered, hasApify } = state;
	const money = (n: number) => format.number(n, { style: "currency", currency: "USD" });
	// The first of January 2024 was a Monday.
	const dayName = (weekday: number) => format.dateTime(new Date(Date.UTC(2024, 0, weekday)), { weekday: "long", timeZone: "UTC" });
	const typed = Number(limit);
	const month = monthlyUsd(reads);

	/** Does what a button asks for; what stopped it is said in words. */
	async function run(words: string, work: () => Promise<string>) {
		setDoing(words);
		setProblem("");
		setNote("");
		try {
			setNote(await work());
		} catch (err) {
			const refused = err instanceof ResearchRefused ? err : null;
			setProblem(refused?.key ? all("keyProblem", { problem: refused.problem }) : refused?.problem === "usd" ? t("amount", { max: MOST_USD }) : all("failed"));
		} finally {
			setDoing(null);
		}
	}
	const turn = (to: number | null) =>
		run(all("saving"), async () => {
			show(await switchWeekly(plan, to));
			onSwitch?.();
			return t(to === null ? "turnedOff" : "turnedOn");
		});
	const read = () =>
		run(t("reading"), async () => {
			const own = await runResearchStep(plan, "posts", locale);
			// The numbers are of the plan's own accounts: without the posts of others they are as new.
			const market = await runResearchStep(plan, "market", locale).catch(() => null);
			show(await loadWeekly(plan));
			onRead?.();
			const failed = [...own.failed, ...(market?.failed ?? [])];
			const credit = (market ?? own).credit;
			return [t("done"), failed.length ? all("notRead", { names: failed.join(", ") }) : "", market ? "" : all("skipped.market"), credit?.over ? all("creditUsed", { date: format.dateTime(new Date(credit.until), { dateStyle: "medium" }) }) : ""].filter(Boolean).join(" ");
		});

	const busy = doing !== null;
	const button = (words: string, act: () => void, more: { outline?: boolean; disabled?: boolean } = {}) => (
		<Button type="button" size="sm" variant={more.outline ? "outline" : undefined} disabled={busy || more.disabled} onClick={act}>
			{words}
		</Button>
	);
	const amount = (
		<label htmlFor={`${id}-limit`} className="flex flex-col gap-1">
			{t("limit")}
			<Input id={`${id}-limit`} className="w-32" type="number" inputMode="numeric" min={1} max={MOST_USD} value={limit} disabled={busy} aria-describedby={typed < month ? `${id}-short` : undefined} onChange={(e) => setLimit(e.target.value)} />
			{typed < month ? (
				<span id={`${id}-short`} className="text-1 text-text-secondary">
					{t("short", { usd: money(month) })}
				</span>
			) : null}
		</label>
	);

	return (
		<div data-plan-weekly className="flex flex-col gap-3 text-2 text-text-primary">
			<p>{t(offered ? "about" : "aboutByHand")}</p>
			{reads.length ? (
				<ul className="flex flex-col gap-1">
					{reads.map((r) => (
						<li key={r.platform}>
							{offered ? t("day", { place: profilePlatformLabel(r.platform), day: dayName(r.weekday) }) : profilePlatformLabel(r.platform)}{" "}
							<span className="text-text-secondary">({r.readAt ? t("lastRead", { date: format.dateTime(new Date(r.readAt), { dateStyle: "medium" }) }) : t("never")})</span>
						</li>
					))}
				</ul>
			) : (
				<p className="text-text-secondary">{t("none")}</p>
			)}
			{offered && usd !== null ? <p>{t(by === "me" ? "isOn" : "isOnOther", { spent: money(state.spent), limit: money(usd) })}</p> : null}
			{offered && usd === null && reads.length ? <p>{t("cost", { usd: money(reads.reduce((n, r) => n + r.usd, 0)) })}</p> : null}
			{!hasApify && reads.length && by !== "other" ? <p>{t.rich("needKey", { keys })}</p> : null}
			{offered && hasApify && by !== "other" && (reads.length || usd !== null) ? amount : null}
			<div className="flex flex-wrap gap-2 empty:hidden">
				{offered && usd === null && hasApify && reads.length ? button(t("turnOn"), () => void turn(typed)) : null}
				{offered && usd !== null && by === "me" ? button(t("change"), () => void turn(typed), { disabled: !typed || typed === usd }) : null}
				{offered && usd !== null ? button(t("turnOff"), () => void turn(null), { outline: true }) : null}
				{hasApify && reads.length ? button(t("readNow"), () => void read(), { outline: true }) : null}
			</div>
			<p role="status" className="empty:hidden">
				{doing ?? note}
			</p>
			{alert}
		</div>
	);
}
