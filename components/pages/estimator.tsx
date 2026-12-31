"use client";

/** The traffic estimator (lib/pages/blocks/estimator.ts, sums in lib/pages/estimate.ts): now against a plan, changed by whoever reads the page. Nothing typed is sent or kept. */

import { type ReactNode, useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { adViews, type Estimate, type EstimateInput, estimateMonth, type NowFrom, postSum, together, WAY_RATES, WAYS, type Way, type WayRates } from "@/lib/pages/estimate";

export interface EstimatorChoice {
	name: string;
	posts: number;
	accounts: number;
	pages: number;
	ads: number;
}
type Rates = WayRates & Pick<EstimateInput, "views" | "newViews" | "cpm" | "click">;

export interface EstimatorStart {
	now: { posts: number; accounts: number };
	/** How that is known, on a client's plan. */
	from: NowFrom | null;
	choices: EstimatorChoice[];
	rates: Rates;
	/** The ways of earning that are ticked. */
	ways: Way[];
	currency: string;
	/** The views of an own account's post came from the client's own numbers. */
	known: boolean;
	/** The average order came from the client's own website. */
	priced: boolean;
}

const SLIDERS = [
	["posts", 21, 1],
	["accounts", 10, 1],
	["pages", 50, 1],
	["ads", 10_000, 100],
] as const;
/** The most each may be, and what an arrow key adds. */
const RATES = {
	views: [10_000_000, 10],
	newViews: [10_000_000, 10],
	cpm: [1000, 1],
	click: [100, 0.1],
	buy: [100, 0.1],
	order: [10_000_000, 1],
	lead: [100, 0.1],
	sale: [100, 0.1],
	value: [10_000_000, 1],
	perLead: [1_000_000, 1],
	perThousand: [10_000, 0.1],
	join: [100, 0.1],
	emails: [100, 1],
	perEmail: [1000, 0.01],
} as const satisfies Record<keyof Rates, readonly [max: number, step: number]>;
const REACH = ["views", "newViews", "cpm", "click"] as const;
/** The rows of the result, and the ways of earning that have each. */
const STEPS = [
	["views", WAYS],
	["visits", WAYS],
	["orders", ["products"]],
	["leads", ["services", "leads"]],
	["sales", ["services"]],
	["subscribers", ["newsletter"]],
] as const satisfies ReadonlyArray<readonly [Exclude<keyof Estimate, "posts" | "income">, readonly Way[]]>;

/** Said with "about" in front. */
const about = (n: number) => Number(n.toPrecision(3));

function Entry({ label, value, max, step, onChange }: { label: string; value: number; max: number; step: number; onChange: (n: number) => void }) {
	const id = useId();
	// What is being typed: an emptied box stays empty, and counts as 0.
	const [typed, setTyped] = useState<string | null>(null);
	return (
		<div className="ael-es-entry">
			<label htmlFor={id}>{label}</label>
			<input
				id={id}
				type="number"
				inputMode="decimal"
				min={0}
				max={max}
				step={step}
				value={typed ?? value}
				onChange={(e) => {
					setTyped(e.target.value);
					onChange(Math.min(max, Math.max(0, Number(e.target.value) || 0)));
				}}
				onBlur={() => setTyped(null)}
			/>
		</div>
	);
}

export function Estimator({ start }: { start: EstimatorStart }) {
	const t = useTranslations("clientPlans.estimate");
	const format = useFormatter();
	const base = useId();
	const [now, setNow] = useState(start.now);
	const [rates, setRates] = useState(start.rates);
	const [ways, setWays] = useState(start.ways);
	const [picked, setPicked] = useState(0);
	const [plan, setPlan] = useState<Omit<EstimatorChoice, "name">>(start.choices[0] ?? { posts: 5, accounts: 3, pages: 0, ads: 0 });
	const money = (n: number) => format.number(n, { style: "currency", currency: start.currency, maximumFractionDigits: n > 0 && n < 10 ? 2 : 0 });
	const count = (n: number) => format.number(n, { maximumFractionDigits: n > 0 && n < 10 ? 1 : 0 });
	const before = estimateMonth({ ...rates, ...now, newPlaces: 0, ads: 0 });
	// A plan adds its posts to theirs: whoever posts a lot already would else be shown fewer with it.
	const added = { ...rates, posts: plan.posts, ads: plan.ads, accounts: Math.min(plan.accounts, now.accounts), newPlaces: Math.max(0, plan.accounts - now.accounts) + plan.pages };
	const after = together(before, estimateMonth(added));
	const [sum, fromAds] = [postSum(added), adViews(added)];
	const bold = (words: ReactNode) => <strong>{words}</strong>;
	const show = (key: (typeof SLIDERS)[number][0]) => (key !== "ads" && key !== "pages") || start.choices.length === 0 || start.choices.some((c) => c[key] > 0);
	const used = new Set<string>(ways.flatMap((way) => WAY_RATES[way].rates));
	const paid = ways.filter((way) => rates[WAY_RATES[way].price] > 0);
	const all = (e: Estimate) => paid.reduce((sum, way) => sum + e.income[way], 0);
	const entry = (key: keyof Rates) => (
		<Entry key={key} label={t(`rates.${key}`, { currency: start.currency })} value={rates[key]} max={RATES[key][0]} step={RATES[key][1]} onChange={(n) => setRates({ ...rates, [key]: n })} />
	);
	const cell = (e: Estimate, step: (typeof STEPS)[number][0]) => {
		const most = Math.max(before[step], after[step]);
		return (
			<td>
				<strong>{count(e[step])}</strong>
				<span className="ael-es-bar" aria-hidden="true">
					<span style={{ width: `${most ? Math.max(1, (e[step] / most) * 100) : 0}%` }} />
				</span>
			</td>
		);
	};
	return (
		<div className="ael-es">
			<div className="ael-es-side">
				{start.choices.length > 1 ? (
					<fieldset className="ael-es-choices">
						<legend>{t("compare")}</legend>
						{start.choices.map((c, i) => (
							<label key={c.name}>
								<input
									type="radio"
									name={`${base}-plan`}
									checked={picked === i}
									onChange={() => {
										setPicked(i);
										setPlan(c);
									}}
								/>
								<span>{c.name}</span>
							</label>
						))}
					</fieldset>
				) : null}
				<fieldset>
					<legend>{t("withPlan")}</legend>
					<p className="ael-cp-small">{t("onTop")}</p>
					{SLIDERS.map(([key, max, step]) =>
						show(key) ? (
							<div key={key} className="ael-es-slide">
								<label htmlFor={`${base}-${key}`}>{t(key)}</label>
								<output htmlFor={`${base}-${key}`}>{key === "ads" ? money(plan.ads) : count(plan[key])}</output>
								<input id={`${base}-${key}`} type="range" min={0} max={max} step={step} value={plan[key]} onChange={(e) => setPlan({ ...plan, [key]: Number(e.target.value) })} />
							</div>
						) : null,
					)}
				</fieldset>
				<fieldset className="ael-es-pair">
					<legend>{t("now")}</legend>
					<Entry label={t("posts")} value={now.posts} max={21} step={0.5} onChange={(posts) => setNow({ ...now, posts })} />
					<Entry label={t("accounts")} value={now.accounts} max={10} step={1} onChange={(accounts) => setNow({ ...now, accounts })} />
					{start.from ? <p className="ael-cp-small ael-es-wide">{t(start.from)}</p> : null}
				</fieldset>
				<fieldset>
					<legend>{t("earn")}</legend>
					<div className="ael-es-ways">
						{WAYS.map((way) => (
							<label key={way}>
								<input type="checkbox" checked={ways.includes(way)} onChange={(e) => setWays(WAYS.filter((w) => (w === way ? e.target.checked : ways.includes(w))))} />
								{t(`ways.${way}`)}
							</label>
						))}
					</div>
					<div className="ael-es-pair">
						{(Object.keys(RATES) as (keyof Rates)[]).filter((key) => used.has(key)).map(entry)}
						{start.priced && used.has("order") ? <p className="ael-cp-small ael-es-wide">{t("priced")}</p> : null}
					</div>
				</fieldset>
			</div>
			<div className="ael-es-result">
				<div className="ael-es-sum" aria-live="polite">
					<p className="ael-es-posts">{t.rich("postsMonth", { before: count(Math.round(before.posts)), after: count(Math.round(after.posts)), b: bold })}</p>
					{sum || fromAds ? (
						<p>
							{sum ? t.rich("sum", { ...sum, each: about(sum.each), views: about(sum.views), b: bold }) : null} {fromAds ? t.rich("sumAds", { views: about(fromAds), b: bold }) : null}
						</p>
					) : null}
				</div>
				<table>
					<thead>
						<tr>
							<th scope="col">{t("month")}</th>
							<th scope="col">{t("now")}</th>
							<th scope="col">{t("withPlan")}</th>
						</tr>
					</thead>
					<tbody>
						{STEPS.filter(([, of]) => of === WAYS || of.some((way) => ways.includes(way))).map(([step]) => (
							<tr key={step}>
								<th scope="row">{t(`steps.${step}`)}</th>
								{cell(before, step)}
								{cell(after, step)}
							</tr>
						))}
						{paid.map((way) => (
							<tr key={way}>
								<th scope="row">{t(`income.${way}`)}</th>
								<td>
									<strong>{money(before.income[way])}</strong>
								</td>
								<td>
									<strong>{money(after.income[way])}</strong>
								</td>
							</tr>
						))}
						{paid.length > 1 ? (
							<tr className="ael-es-all">
								<th scope="row">{t("income.all")}</th>
								<td>
									<strong>{money(all(before))}</strong>
								</td>
								<td>
									<strong>{money(all(after))}</strong>
								</td>
							</tr>
						) : null}
					</tbody>
				</table>
				<details>
					<summary>{t("assumptions")}</summary>
					{start.known ? <p className="ael-cp-small">{t("known")}</p> : null}
					<div className="ael-es-rates">{REACH.filter((key) => key !== "cpm" || show("ads")).map(entry)}</div>
				</details>
				<p className="ael-cp-small">{t("note")}</p>
			</div>
		</div>
	);
}
