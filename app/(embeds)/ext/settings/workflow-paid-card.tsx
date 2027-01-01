"use client";

import { type FormEvent, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useSiteTexts } from "@/lib/i18n/use-site-texts";
import { MICROS_PER_USD, type WorkflowPrices } from "@/lib/site/workflow-paid";
import { type AiSteps, pricedSteps, priceName, type WorkflowPriceLine, workflowPriceLines } from "@/lib/site/workflow-price-table";
import { openExternalUrl } from "@/packages/actioneditor-editor/editor/open-external-url";
import { box, button, input, link, muted, row, type Sent } from "./workflow-backends-card";

/** Paid runs at this location, as integrations/highlevel-workflows/settings.ts answers them. */
export interface PaidView {
	/** Whether a step at this location may choose a paid run now. */
	on: boolean;
	/** The agency's switch for all its locations. */
	agencyOn: boolean;
	/** This location's own switch; null: it follows the agency. */
	here: boolean | null;
	/** The public price page. */
	pricesUrl: string;
	/** What the site has to offer now, the kinds of work it covers, the actions that take its AI only together with its machines, and those that need no AI key there. */
	offers: { machine: boolean; ai: boolean; kinds: string[]; both?: string[]; own?: string[] };
	/** For the agency's admins only, in millionths of a US dollar. */
	money?: {
		/** The most all the agency's locations together may spend in a calendar month (UTC); null: none is saved, so nothing is on. */
		capMicros: number | null;
		spentMicros: number;
		/** Charges that have not gone through, of whatever month. */
		owedMicros: number;
		prices: WorkflowPrices;
		/** The steps that an AI account of the site's writes. */
		aiSteps: AiSteps;
	};
}

/**
 * What a save sends to the settings route. `choice`: "on", "off", or "" for a location that follows the
 * agency. `cap`: the agency's limit as typed; emptied, it is taken away. Null is left out and stays as it is
 * saved, so that a page opened earlier does not undo what another admin changed since.
 */
export function paidBody(scope: "company" | "location", choice: string | null, cap: string | null = null): Record<string, unknown> {
	return { scope, paid: { ...(choice === null ? {} : { on: choice === "" ? null : choice === "on" }), ...(cap === null ? {} : { capUsd: cap.trim() || null }) } };
}

/** Writes millionths of a US dollar in the reader's language. */
export function useUsd(): (micros: number) => string {
	const format = useFormatter();
	return (micros) => format.number(micros / MICROS_PER_USD, { style: "currency", currency: "USD", maximumFractionDigits: 6 });
}

const form: React.CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8, alignItems: "flex-end" };
const field: React.CSSProperties = { display: "grid", gap: 4, fontSize: 13 };

/**
 * "Paid runs": steps on this site's own machines and AI, for a price a run. Everyone sees whether a
 * step here may choose one; the agency's admins turn it on, for all their locations or for this one, and
 * see the amounts. Each switch has a Save button: it allows charges, so passing over a choice with the
 * keyboard must not change it. Nothing is shown on a site that offers no paid runs.
 */
export function WorkflowPaidCard({
	paid,
	runMicros = null,
	unread = false,
	canEditCompany,
	send,
	reread,
}: {
	paid: PaidView | null | undefined;
	/** What a workflow run itself costs here, beside its paid steps. */
	runMicros?: number | null;
	/** The site offers paid runs, but they could not be read the last time: `paid` is from before, or null. */
	unread?: boolean;
	canEditCompany: boolean;
	/** PUTs the body to the settings route. */
	send: (body: Record<string, unknown>) => Promise<Sent>;
	/** Reads the page again and shows it: another tab or another admin may have changed something since. Null when paid runs could not be read. */
	reread: () => Promise<PaidView | null>;
}) {
	const t = useSiteTexts(useTranslations("highLevelWorkflows"));
	const format = useFormatter();
	const usd = useUsd();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	/** What was changed here and not saved yet; null: as saved. */
	const [agencyDraft, setAgencyDraft] = useState<string | null>(null);
	const [capDraft, setCapDraft] = useState<string | null>(null);
	const [hereDraft, setHereDraft] = useState<string | null>(null);

	if (!paid) return unread ? <p style={muted}>{t("paidUnread")}</p> : null;

	const { offers, money } = paid;
	const agency = agencyDraft ?? (paid.agencyOn ? "on" : "off");
	const cap = capDraft ?? (money?.capMicros ? String(money.capMicros / MICROS_PER_USD) : "");
	const here = hereDraft ?? (paid.here === null ? "" : paid.here ? "on" : "off");
	const named = (actions: string[] = []) => pricedSteps(actions).map((step) => t(`paidPrice_${step}`));
	const both = named(offers.both);
	const own = named(offers.own);
	const prices = workflowPriceLines(money?.prices ?? null, money?.aiSteps ?? []);
	const costs = ({ machine, ai }: WorkflowPriceLine) => {
		if (machine !== null && typeof machine !== "number") return t("paidPriceMinute", { price: usd(machine.minute), least: usd(machine.least), most: usd(machine.most) });
		return machine !== null && ai !== null ? t("paidPricePlusAi", { machine: usd(machine), ai: usd(ai) }) : usd(machine ?? ai ?? 0);
	};

	const save = async (event: FormEvent, body: Record<string, unknown>, forgetDraft: () => void) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		setNotice(null);
		const { error: err, unread: old } = await send(body);
		if (err) {
			setError(err);
			// What was refused may have been chosen beside a setting that is no longer so.
			await reread();
			setBusy(false);
			return;
		}
		setBusy(false);
		// Until the page is read again, the fields show what was just saved.
		if (!old) forgetDraft();
		setNotice(t("saved"));
	};

	const saveAgency = (event: FormEvent) =>
		save(event, paidBody("company", agencyDraft, capDraft), () => {
			setAgencyDraft(null);
			setCapDraft(null);
		});
	const saveHere = async (event: FormEvent) => {
		event.preventDefault();
		if (here === "on" && money?.capMicros === null) {
			setBusy(true);
			setError(null);
			setNotice(null);
			// The limit may have been saved elsewhere since. Where that cannot be read, the server decides.
			const now = await reread();
			setBusy(false);
			if (now?.money?.capMicros === null) {
				setError(t("paidCapFirst"));
				return;
			}
		}
		await save(event, paidBody("location", here), () => setHereDraft(null));
	};

	return (
		<div style={box}>
			<h3 style={{ fontSize: 14, margin: 0 }}>{t("paidHeading")}</h3>
			<p style={muted}>{t("paidIntro")}</p>
			<p style={muted}>
				{offers.machine && offers.ai ? t("paidChoose") : offers.machine ? t("paidChooseMachine") : offers.ai ? t("paidChooseAi") : t("paidNothingNow")}
			</p>
			{both.length > 0 && <p style={muted}>{t("paidBoth", { steps: format.list(both) })}</p>}
			{own.length > 0 && <p style={muted}>{t("paidOwn", { steps: format.list(own) })}</p>}
			<p style={muted}>
				<a
					style={link}
					href={paid.pricesUrl}
					target="_blank"
					rel="noreferrer"
					onClick={(event) => {
						// HighLevel's frame traps target=_blank.
						event.preventDefault();
						openExternalUrl(paid.pricesUrl);
					}}
				>
					{t("paidPricesLink")}
				</a>
			</p>
			<p style={{ fontSize: 14, fontWeight: 600 }}>{unread ? t("paidUnread") : paid.on ? t("paidOnHere") : t("paidOffHere")}</p>
			{canEditCompany ? (
				<>
					<form style={form} aria-label={t("payerAllLabel")} onSubmit={(event) => void saveAgency(event)}>
						<label style={field}>
							{t("payerAllLabel")}
							<select style={input} value={agency} disabled={busy} onChange={(e) => setAgencyDraft(e.target.value)}>
								<option value="on">{t("paidOptOn")}</option>
								<option value="off">{t("paidOptOff")}</option>
							</select>
						</label>
						<label style={field}>
							{t("paidCap")}
							<input style={input} type="number" min="0.01" step="0.01" required={agency === "on"} value={cap} disabled={busy} onChange={(e) => setCapDraft(e.target.value)} />
						</label>
						<button type="submit" style={button} disabled={busy}>
							{t("poolSave")}
						</button>
					</form>
					<form style={form} aria-label={t("locationTotal")} onSubmit={(event) => void saveHere(event)}>
						<label style={field}>
							{t("locationTotal")}
							<select style={input} value={here} disabled={busy} onChange={(e) => setHereDraft(e.target.value)}>
								<option value="">{t("payerOptFollow")}</option>
								<option value="on">{t("paidOptOn")}</option>
								<option value="off">{t("paidOptOff")}</option>
							</select>
						</label>
						<button type="submit" style={button} disabled={busy}>
							{t("poolSave")}
						</button>
					</form>
					{busy && (
						<p style={muted} role="status">
							{t("saving")}
						</p>
					)}
					{notice && (
						<p style={{ ...muted, color: "#166534" }} role="status">
							{notice}
						</p>
					)}
					{error && (
						<p style={{ ...muted, color: "#b91c1c" }} role="alert">
							{error}
						</p>
					)}
					<p style={muted}>{t("paidCapNote")}</p>
					{runMicros !== null && <p style={muted}>{t("paidCapRun", { price: usd(runMicros) })}</p>}
					{money && (
						<>
							<p style={{ fontSize: 14 }}>{t("paidSpent", { amount: usd(money.spentMicros) })}</p>
							{money.owedMicros > 0 && <p style={{ ...muted, color: "#92400e" }}>{t("paidOwed", { amount: usd(money.owedMicros) })}</p>}
							{prices.length > 0 && (
								<>
									<h4 style={{ fontSize: 13, margin: "12px 0 0" }}>{t("paidPricesHeading")}</h4>
									{prices.map((line) => (
										<div key={line.step} style={row}>
											<span>{t(priceName(line))}</span>
											<span>{costs(line)}</span>
										</div>
									))}
									{prices.some((line) => line.machine !== null && typeof line.machine !== "number") && <p style={muted}>{t("paidMinuteNote")}</p>}
								</>
							)}
							<p style={muted}>{t("paidBeforeMarkup")}</p>
						</>
					)}
				</>
			) : (
				<p style={muted}>{t("payerAdminOnly")}</p>
			)}
			{(paid.on || canEditCompany) && (
				<>
					<p style={muted}>{t("paidWaiting")}</p>
					<p style={muted}>{t("paidReinstall")}</p>
				</>
			)}
		</div>
	);
}
