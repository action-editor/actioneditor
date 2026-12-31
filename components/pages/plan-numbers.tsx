"use client";

/**
 * The numbers of a plan's accounts by week (lib/business/plan-week.ts): a card for each network with its
 * last reading, and a column for each week that says how that compares. The table under the cards has every
 * number, so nothing is only in the columns.
 */

import { useFormatter, useTranslations } from "use-intl";
import { timesTold } from "@/lib/business/plan";
import { addDays, growth, type PlanWeek, reactions } from "@/lib/business/plan-week";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { Out } from "./client-plan-parts";

const NUMBERS = ["views", "likes", "comments", "shares"] as const;

/** `weeks`: one network's, the newest first. `slots`: the weeks every card shows, the oldest first. */
function Network({ weeks, slots }: { weeks: PlanWeek[]; slots: string[] }) {
	const t = useTranslations("clientPlans.page.numbers");
	const post = useTranslations("business.posts");
	const format = useFormatter();
	const day = (w: PlanWeek) => format.dateTime(new Date(w.readAt), { month: "short", day: "numeric" });
	// Some versions of the date rules set the dash in thin spaces and some do not: the server's and the browser's have to agree.
	const range = (from: PlanWeek, to: PlanWeek) => format.dateTimeRange(new Date(from.readAt), new Date(to.readAt), { month: "short", day: "numeric" }).replace(/\s/g, " ");
	const [last] = weeks;
	// Not every network says how often a post was seen.
	const by = weeks.some((w) => w.views !== null) ? "views" : "reactions";
	const of = (w: PlanWeek | undefined) => (w ? (by === "views" ? w.views : reactions(w)) : null) ?? 0;
	const most = Math.max(...weeks.map(of));
	const change = growth([last], weeks.filter((w) => w.week === addDays(last.week, -7)));
	const amount = (w: PlanWeek) => t.rich(by, { count: of(w), b: (n) => <strong>{n}</strong> });
	const { best } = last;
	return (
		<li className="ael-cp-card">
			<h3>{profilePlatformLabel(last.platform)}</h3>
			<p className="ael-cp-small">{t("until", { date: day(last) })}</p>
			{last.posts ? (
				<>
					{of(last) ? <p className="ael-cp-figure">{amount(last)}</p> : null}
					{change === null ? null : <p>{t("change", { change: format.number(change / 100, { style: "percent", signDisplay: "exceptZero" }) })}</p>}
					<p className="ael-cp-small">{[t("posts", { count: last.posts }), ...NUMBERS.slice(1).flatMap((n) => (last[n] === null ? [] : [post(n, { count: last[n] ?? 0 })]))].join(" · ")}</p>
				</>
			) : (
				<p>{t("nothing")}</p>
			)}
			{slots.length > 1 && most ? (
				<div className="ael-cp-weeks" aria-hidden="true">
					<ol>
						{slots.map((week) => {
							const w = weeks.find((one) => one.week === week);
							return (
								<li key={week} data-last={w === last || undefined}>
									{w ? (
										<>
											<span style={{ height: `${(of(w) / most) * 100}%` }} />
											<p>
												{amount(w)} <span>{t("until", { date: day(w) })}</span>
											</p>
										</>
									) : null}
								</li>
							);
						})}
					</ol>
					<p className="ael-cp-small">{t("byWeek", { dates: range(weeks[weeks.length - 1], last) })}</p>
				</div>
			) : null}
			{best ? (
				<p className="ael-cp-best">
					<span className="ael-cp-small">{t("best")}</span>
					{best.url ? <Out href={best.url}>{best.text || post("untitled")}</Out> : best.text}
					{best.times === null ? null : <span className="ael-cp-small">{post("times", { times: timesTold(best.times) })}</span>}
				</p>
			) : null}
		</li>
	);
}

export function PlanNumbers({ weeks: all, max }: { /** The newest first. */ weeks: PlanWeek[]; max: number }) {
	const t = useTranslations("clientPlans.page.numbers");
	const format = useFormatter();
	const since = addDays(all[0].week, -7 * (max - 1));
	const weeks = all.filter((w) => w.week >= since);
	const slots: string[] = [];
	for (let week = weeks[weeks.length - 1].week; week <= weeks[0].week; week = addDays(week, 7)) slots.push(week);
	const networks = [...new Set(weeks.map((w) => w.platform))];
	return (
		<>
			<ul className="ael-cp-pages">
				{networks.map((platform) => (
					<Network key={platform} weeks={weeks.filter((w) => w.platform === platform)} slots={slots} />
				))}
			</ul>
			<details className="ael-cp-table">
				<summary>{t("table")}</summary>
				{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls is scrolled with the keyboard too */}
				<div role="region" aria-label={t("table")} tabIndex={0}>
					<table>
						<thead>
							<tr>
								{(["read", "network", "posts", ...NUMBERS] as const).map((key) => (
									<th key={key} scope="col">
										{t(`columns.${key}`)}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{weeks.map((w) => (
								<tr key={w.week + w.platform}>
									<th scope="row">{format.dateTime(new Date(w.readAt), { dateStyle: "medium" })}</th>
									<td>{profilePlatformLabel(w.platform)}</td>
									{(["posts", ...NUMBERS] as const).map((key) => {
										const n = w[key];
										return <td key={key}>{n === null ? "–" : format.number(n)}</td>;
									})}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</details>
		</>
	);
}
