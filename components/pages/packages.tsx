"use client";

/**
 * A page's paid plans side by side (lib/pages/blocks/packages.ts). One whose button leads to a
 * product shown on client plans takes that product's price, so the page and the checkout agree.
 */

import { useFormatter, useTranslations } from "use-intl";
import type { PlanPackage } from "@/lib/business/client-plan";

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

export function Packages({ cards, products }: { cards: PackageCard[]; products: PlanPackage[] }) {
	const t = useTranslations("clientPlans.page");
	const buy = useTranslations("access.buy");
	const format = useFormatter();
	const shown = cards.length ? cards : products.map((p) => ({ name: p.name, badge: "", price: "", period: "", line: p.summary, points: [], note: "", button: "", link: p.path }));
	return (
		<ul className="ael-pk" data-count={shown.length}>
			{shown.map((c) => {
				const product = products.find((p) => p.path === c.link);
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
						{c.link ? (
							<a className={`ael-btn ael-btn-lg ${c.badge ? "ael-btn-primary" : "ael-btn-ghost"}`} href={c.link} aria-label={`${button}: ${c.name}`}>
								{button}
							</a>
						) : null}
					</li>
				);
			})}
		</ul>
	);
}
