"use client";

/** The traffic estimator (lib/pages/blocks/estimator.ts, sums in lib/pages/estimate.ts): now against a plan, changed by whoever reads the page. Nothing typed is sent or kept. */

import { useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { type Estimate, type EstimateInput, estimateMonth } from "@/lib/pages/estimate";

export interface EstimatorChoice {
	name: string;
	posts: number;
	accounts: number;
	pages: number;
	ads: number;
}
type Rates = Pick<EstimateInput, "views" | "newViews" | "cpm" | "click" | "lead" | "sale" | "value">;

export interface EstimatorStart {
	now: { posts: number; accounts: number };
	choices: EstimatorChoice[];
	rates: Rates;
	currency: string;
	/** The views of an own account's post came from the client's own numbers. */
	known: boolean;
}

const SLIDERS = [
	["posts", 21, 1],
	["accounts", 10, 1],
	["pages", 50, 1],
	["ads", 10_000, 100],
] as const;
const RATES = [
	["views", 10_000_000, 10],
	["newViews", 10_000_000, 10],
	["cpm", 1000, 1],
	["click", 100, 0.1],
	["lead", 100, 0.1],
	["sale", 100, 0.1],
	["value", 10_000_000, 1],
] as const;
const STEPS = ["views", "visits", "leads", "sales"] as const;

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
	const [picked, setPicked] = useState(0);
	const [plan, setPlan] = useState<Omit<EstimatorChoice, "name">>(start.choices[0] ?? { posts: 5, accounts: 3, pages: 0, ads: 0 });
	const money = (n: number) => format.number(n, { style: "currency", currency: start.currency, maximumFractionDigits: 0 });
	const count = (n: number) => format.number(n, { maximumFractionDigits: n > 0 && n < 10 ? 1 : 0 });
	const before = estimateMonth({ ...rates, ...now, newPlaces: 0, ads: 0 });
	const after = estimateMonth({ ...rates, posts: plan.posts, ads: plan.ads, accounts: Math.min(plan.accounts, now.accounts), newPlaces: Math.max(0, plan.accounts - now.accounts) + plan.pages });
	const show = (key: (typeof SLIDERS)[number][0]) => (key !== "ads" && key !== "pages") || start.choices.length === 0 || start.choices.some((c) => c[key] > 0);
	const showsAds = show("ads");
	const cell = (e: Estimate, step: (typeof STEPS)[number]) => {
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
					<Entry label={t("posts")} value={now.posts} max={21} step={1} onChange={(posts) => setNow({ ...now, posts })} />
					<Entry label={t("accounts")} value={now.accounts} max={10} step={1} onChange={(accounts) => setNow({ ...now, accounts })} />
				</fieldset>
			</div>
			<div className="ael-es-result">
				<p className="ael-es-posts" aria-live="polite">
					{t.rich("postsMonth", { before: count(Math.round(before.posts)), after: count(Math.round(after.posts)), b: (words) => <strong>{words}</strong> })}
				</p>
				<table>
					<thead>
						<tr>
							<th scope="col">{t("month")}</th>
							<th scope="col">{t("now")}</th>
							<th scope="col">{t("withPlan")}</th>
						</tr>
					</thead>
					<tbody>
						{STEPS.map((step) => (
							<tr key={step}>
								<th scope="row">{t(`steps.${step}`)}</th>
								{cell(before, step)}
								{cell(after, step)}
							</tr>
						))}
						{rates.value > 0 ? (
							<tr>
								<th scope="row">{t("steps.income")}</th>
								<td>
									<strong>{money(before.income)}</strong>
								</td>
								<td>
									<strong>{money(after.income)}</strong>
								</td>
							</tr>
						) : null}
					</tbody>
				</table>
				<details>
					<summary>{t("assumptions")}</summary>
					{start.known ? <p className="ael-cp-small">{t("known")}</p> : null}
					<div className="ael-es-rates">
						{RATES.map(([key, max, step]) =>
							key === "cpm" && !showsAds ? null : (
								<Entry key={key} label={t(`rates.${key}`, { currency: start.currency })} value={rates[key]} max={max} step={step} onChange={(n) => setRates({ ...rates, [key]: n })} />
							),
						)}
					</div>
				</details>
				<p className="ael-cp-small">{t("note")}</p>
			</div>
		</div>
	);
}
