"use client";

/** The traffic estimator (lib/pages/blocks/estimator.ts, sums in lib/pages/estimate.ts): now against a plan, changed by whoever reads the page. What is typed goes nowhere, unless one of a plan's people keeps it for the plan. */

import { type ReactNode, useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { adViews, type Estimate, estimateMonth, type NowFrom, type PlanSums, planSums, postSum, RATES, type Rates, together, WAY_RATES, WAYS, type Way } from "@/lib/pages/estimate";

export interface EstimatorChoice {
	name: string;
	posts: number;
	accounts: number;
	pages: number;
	ads: number;
}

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
	/** What a plan's post on those accounts starts from instead, where theirs get more than is safe to count on. */
	planned: number | null;
	/** The average order came from the client's own website. */
	priced: boolean;
}

const SLIDERS = [
	["posts", 21, 1],
	["accounts", 10, 1],
	["pages", 50, 1],
	["ads", 10_000, 100],
] as const;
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

/** A number of the result. A long one is set smaller on a phone, so it stays on one line in a wide font too. */
const Figure = ({ text }: { text: string }) => <strong className={text.length > 8 ? "ael-es-long" : undefined}>{text}</strong>;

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

/** What was typed that is not what the calculator starts from by itself. */
function changed(start: EstimatorStart, typed: { now: EstimatorStart["now"]; rates: Rates; planned: number | null; ways: Way[] }): PlanSums | null {
	const { now, rates, planned, ways } = typed;
	return planSums({
		rates: Object.fromEntries(Object.entries(rates).filter(([key, n]) => n !== start.rates[key as keyof Rates])),
		planned: planned === start.planned ? undefined : planned,
		now: now.posts === start.now.posts && now.accounts === start.now.accounts ? undefined : now,
		ways: ways.join() === start.ways.join() ? undefined : ways,
	});
}

/** `kept`: what this plan starts from in place of `start`. `keep`: for the plan's own people, keeps that; null: the usual numbers again. */
export function Estimator({ start, kept = null, keep }: { start: EstimatorStart; kept?: PlanSums | null; keep?: (sums: PlanSums | null) => Promise<unknown> }) {
	const t = useTranslations("clientPlans.estimate");
	const format = useFormatter();
	const base = useId();
	const [now, setNow] = useState(kept?.now ?? start.now);
	const [rates, setRates] = useState<Rates>({ ...start.rates, ...kept?.rates });
	const [planned, setPlanned] = useState(start.planned === null ? null : (kept?.planned ?? start.planned));
	const [ways, setWays] = useState(kept?.ways ?? start.ways);
	const [saving, setSaving] = useState<"idle" | "busy" | "saved" | "failed">("idle");
	const [own, setOwn] = useState(kept !== null);
	const [picked, setPicked] = useState(0);
	const [plan, setPlan] = useState<Omit<EstimatorChoice, "name">>(start.choices[0] ?? { posts: 5, accounts: 3, pages: 0, ads: 0 });
	const money = (n: number) => format.number(n, { style: "currency", currency: start.currency, maximumFractionDigits: n > 0 && n < 10 ? 2 : 0 });
	const count = (n: number) => format.number(n, { maximumFractionDigits: n > 0 && n < 10 ? 1 : 0 });
	const before = estimateMonth({ ...rates, ...now, newPlaces: 0, ads: 0 });
	// A plan adds its posts to theirs: whoever posts a lot already would else be shown fewer with it.
	const added = { ...rates, views: planned ?? rates.views, posts: plan.posts, ads: plan.ads, accounts: Math.min(plan.accounts, now.accounts), newPlaces: Math.max(0, plan.accounts - now.accounts) + plan.pages };
	const after = together(before, estimateMonth(added));
	const [sum, fromAds] = [postSum(added), adViews(added)];
	const bold = (words: ReactNode) => <strong>{words}</strong>;
	const show = (key: (typeof SLIDERS)[number][0]) => (key !== "ads" && key !== "pages") || start.choices.length === 0 || start.choices.some((c) => c[key] > 0);
	const used = new Set<string>(ways.flatMap((way) => WAY_RATES[way].rates));
	const paid = ways.filter((way) => rates[WAY_RATES[way].price] > 0);
	const all = (e: Estimate) => paid.reduce((sum, way) => sum + e.income[way], 0);
	function save(sums: PlanSums | null) {
		if (!keep || saving === "busy") return;
		setSaving("busy");
		keep(sums).then(
			() => {
				setSaving("saved");
				setOwn(sums !== null);
				if (sums) return;
				setNow(start.now);
				setRates(start.rates);
				setPlanned(start.planned);
				setWays(start.ways);
			},
			() => setSaving("failed"),
		);
	}
	const entry = (key: keyof Rates) => (
		<Entry key={key} label={t(`rates.${key}`, { currency: start.currency })} value={rates[key]} max={RATES[key][0]} step={RATES[key][1]} onChange={(n) => setRates({ ...rates, [key]: n })} />
	);
	const cell = (e: Estimate, step: (typeof STEPS)[number][0]) => {
		const most = Math.max(before[step], after[step]);
		return (
			<td>
				<Figure text={count(e[step])} />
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
					{start.from && !kept?.now ? <p className="ael-cp-small ael-es-wide">{t(start.from)}</p> : null}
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
						{start.priced && kept?.rates.order === undefined && used.has("order") ? <p className="ael-cp-small ael-es-wide">{t("priced")}</p> : null}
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
									<Figure text={money(before.income[way])} />
								</td>
								<td>
									<Figure text={money(after.income[way])} />
								</td>
							</tr>
						))}
						{paid.length > 1 ? (
							<tr className="ael-es-all">
								<th scope="row">{t("income.all")}</th>
								<td>
									<Figure text={money(all(before))} />
								</td>
								<td>
									<Figure text={money(all(after))} />
								</td>
							</tr>
						) : null}
					</tbody>
				</table>
				<details>
					<summary>{t("assumptions")}</summary>
					{start.known && kept?.rates.views === undefined ? (
						<p className="ael-cp-small">
							{t("known")} {planned !== null ? t("planned", { views: planned }) : null}
						</p>
					) : null}
					<div className="ael-es-rates">
						{REACH.filter((key) => key !== "cpm" || show("ads")).map(entry)}
						{planned !== null ? <Entry label={t("rates.planned")} value={planned} max={RATES.views[0]} step={RATES.views[1]} onChange={setPlanned} /> : null}
					</div>
				</details>
				<p className="ael-cp-small">{t("note")}</p>
				{keep ? (
					<div className="ael-es-keep">
						<p className="ael-cp-small">{t("keep.about")}</p>
						<button type="button" className="ael-btn ael-btn-primary ael-btn-sm" disabled={saving === "busy"} onClick={() => save(changed(start, { now, rates, planned, ways }))}>
							{t("keep.save")}
						</button>
						{own ? (
							<button type="button" className="ael-btn ael-btn-ghost ael-btn-sm" disabled={saving === "busy"} onClick={() => save(null)}>
								{t("keep.usual")}
							</button>
						) : null}
						<p role="status" className="ael-cp-small">
							{saving === "saved" || saving === "failed" ? t(`keep.${saving}`) : ""}
						</p>
					</div>
				) : null}
			</div>
		</div>
	);
}
