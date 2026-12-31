"use client";

/**
 * A page's paid plans side by side (lib/pages/blocks/packages.ts). On a client's plan, one whose button
 * leads to a product takes that product's price, so the page and the checkout agree.
 */

import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { BUY_PATH, linkFromPlan } from "@/lib/access/types";
import type { PlanPackage } from "@/lib/business/client-plan";
import { productOf } from "@/lib/pages/plan-stage";
import type { PlanOnPage } from "@/lib/pages/types";

export interface PackageCard {
	name: string;
	badge: string;
	price: string;
	period: string;
	line: string;
	points: string[];
	note: string;
	button: string;
	link: string;
}

/** Pure: the cards to show: a page's own, or without any the products listed on client plans. `products`: what is offered on a client's plan; nothing else can be bought there. */
export function packageCards(cards: PackageCard[], products: readonly PlanPackage[] | undefined): PackageCard[] {
	if (!products) return cards;
	if (cards.length) return cards.filter((c) => !c.link.startsWith(`${BUY_PATH}/`) || productOf(c.link, products));
	return products.filter((p) => p.listed).map((p) => ({ name: p.name, badge: "", price: "", period: "", line: p.summary, points: [], note: "", button: "", link: p.path }));
}

/** For somebody who pays for a smaller plan each month: a second checkout would bill them for both, so the site's owner hears of it and changes it with them. */
function MoveUp({ to, best, move }: { to: PlanPackage; best: boolean; move: PlanOnPage["moveUp"] }) {
	const t = useTranslations("clientPlans.page.move");
	const [state, setState] = useState<"idle" | "busy" | "asked" | "failed">("idle");
	return (
		<>
			{state === "asked" ? null : (
				<button
					type="button"
					className={`ael-btn ael-btn-lg ${best ? "ael-btn-primary" : "ael-btn-ghost"}`}
					disabled={state === "busy"}
					aria-label={`${t("ask")}: ${to.name}`}
					onClick={() => {
						setState("busy");
						void move(to.id).then(
							() => setState("asked"),
							() => setState("failed"),
						);
					}}
				>
					{t("ask")}
				</button>
			)}
			<p role="status" className="ael-cp-small">
				{t(state === "asked" ? "asked" : state === "failed" ? "failed" : "about")}
			</p>
		</>
	);
}

/** `plan`: the plan it is on, which a purchase made from here is then known to be for (lib/pages/plan-sales.ts). */
export function Packages({ shown, products, plan }: { shown: PackageCard[]; products: readonly PlanPackage[]; plan?: PlanOnPage }) {
	const t = useTranslations("clientPlans.page");
	const buy = useTranslations("access.buy");
	const format = useFormatter();
	return (
		<ul className="ael-pk" data-count={shown.length}>
			{shown.map((c) => {
				const product = productOf(c.link, products);
				const money = (amount: number) => format.number(amount, { style: "currency", currency: product?.currency ?? "USD", maximumFractionDigits: amount % 1 ? 2 : 0 });
				const price = product ? money(Number(product.amount)) : c.price;
				const period = c.period || (product ? (product.monthly ? buy("perMonth") : buy("once")) : "");
				const button = c.button || t("choose");
				return (
					<li key={c.name + c.link} className={c.badge ? "ael-pk-card ael-pk-best" : "ael-pk-card"}>
						{c.badge ? <p className="ael-pk-badge">{c.badge}</p> : null}
						<h3>{c.name}</h3>
						{price ? (
							<p className="ael-pk-price">
								{price} <span>{period}</span>
							</p>
						) : null}
						{product?.setupFee ? (
							<p className="ael-pk-fee">
								{buy("setupFee", { fee: money(Number(product.setupFee)) })}
								<br />
								{buy("firstPayment", { first: money(Number(product.setupFee) + Number(product.amount)), price })}
							</p>
						) : null}
						{c.line ? <p className="ael-pk-line">{c.line}</p> : null}
						{c.points.length ? (
							<ul className="ael-pk-points">
								{c.points.map((point) => (
									<li key={point}>{point}</li>
								))}
							</ul>
						) : null}
						{c.note ? <p className="ael-cp-small">{c.note}</p> : null}
						{product?.move && plan ? (
							<MoveUp to={product} best={Boolean(c.badge)} move={plan.moveUp} />
						) : c.link ? (
							<a className={`ael-btn ael-btn-lg ${c.badge ? "ael-btn-primary" : "ael-btn-ghost"}`} href={linkFromPlan(c.link, plan?.name)} aria-label={`${button}: ${c.name}`}>
								{button}
							</a>
						) : null}
					</li>
				);
			})}
		</ul>
	);
}
