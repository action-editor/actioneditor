"use client";

/**
 * Whom a plan page is for and what it offers (lib/pages/plan-stage.ts), for its own people and the site's
 * owner: somebody new or somebody the site works with, the offers it leaves out, and what was bought from it.
 * The site's owner also marks what was paid for elsewhere. In the editor's colours, as plan-link-settings.tsx is.
 */

import { useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { changePlan, type PlanChange } from "@/lib/pages/plan-browser";
import { type HeldProduct, PLAN_STAGES, type PlanDeal } from "@/lib/pages/plan-stage";
import type { PageBlock } from "@/lib/pages/types";

const SELECT = "rounded-md border border-border bg-background px-2 py-1.5 text-2 text-text-primary";
const HELP = "text-1 text-text-secondary";

export function PlanDealSettings({
	plan,
	deal,
	offers,
	onChanged,
}: {
	plan: string;
	deal: PlanDeal;
	/** The offers in its layout. */
	offers: PageBlock[];
	/** The server lays the page out anew. */
	onChanged: () => void;
}) {
	const t = useTranslations("publicPages.planClient.deal");
	const access = useTranslations("access.buy");
	const format = useFormatter();
	const id = useId();
	const [state, setState] = useState<"idle" | "busy" | "saved" | "failed">("idle");
	const busy = state === "busy";
	const { stage, paid, hide } = deal.terms;
	const now = stage ?? deal.usual;
	const price = (p: HeldProduct) => `${p.name}, ${format.number(Number(p.amount), { style: "currency", currency: p.currency })}${p.monthly ? ` ${access("perMonth")}` : ""}`;

	function send(change: PlanChange) {
		setState("busy");
		void changePlan(plan, change).then(
			() => {
				setState("saved");
				onChanged();
			},
			() => setState("failed"),
		);
	}

	return (
		<div className="flex flex-col gap-4 text-2 text-text-primary" data-plan-deal>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${id}-stage`}>{t("for")}</label>
				<select id={`${id}-stage`} aria-describedby={`${id}-stage-about`} className={SELECT} value={stage ?? ""} disabled={busy} onChange={(e) => send({ stage: PLAN_STAGES.find((s) => s === e.target.value) ?? null })}>
					<option value="">{t("auto")}</option>
					<option value="new">{t("new")}</option>
					<option value="client">{t("client")}</option>
				</select>
				<p id={`${id}-stage-about`} className={HELP}>
					{stage ? null : `${t(now === "client" ? "autoClient" : "autoNew")} `}
					{t(now === "client" ? "aboutClient" : "aboutNew")}
				</p>
			</div>
			{deal.products?.length ? (
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-paid`}>{t("paid")}</label>
					<select id={`${id}-paid`} aria-describedby={`${id}-paid-about`} className={SELECT} value={paid?.product ?? ""} disabled={busy} onChange={(e) => send({ paid: e.target.value || null })}>
						<option value="">{t("paidNone")}</option>
						{deal.products.map((p) => (
							<option key={p.id} value={p.id}>
								{price(p)}
							</option>
						))}
					</select>
					<p id={`${id}-paid-about`} className={HELP}>
						{t("paidAbout")}
					</p>
				</div>
			) : null}
			{offers.length ? (
				<fieldset className="flex flex-col gap-1">
					<legend className="mb-1">{t("offers")}</legend>
					{offers.map((b) => (
						<label key={b.id} className="flex items-start gap-2">
							<input type="checkbox" className="mt-1 accent-primary" checked={!hide.includes(b.id)} disabled={busy} onChange={(e) => send({ hide: e.target.checked ? hide.filter((h) => h !== b.id) : [...hide, b.id] })} />
							{String(b.props.title ?? "").trim() || t("untitled")}
						</label>
					))}
				</fieldset>
			) : null}
			{deal.facts.length ? (
				<ul className="flex flex-col gap-1">
					{deal.facts.map((f) => (
						<li key={`${f.what}${f.name}${f.at}`}>{t(`facts.${f.what}`, { name: f.name, date: format.dateTime(new Date(f.at), { dateStyle: "medium" }) })}</li>
					))}
				</ul>
			) : null}
			<p role="status" className="empty:hidden">
				{state === "saved" ? t("saved") : ""}
			</p>
			{state === "failed" ? (
				<p role="alert" className="text-red-11">
					{t("failed")}
				</p>
			) : null}
		</div>
	);
}
