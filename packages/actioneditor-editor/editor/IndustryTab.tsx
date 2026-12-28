"use client";

import { Button } from "@actioneditor/ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { findAccounts, loadAccounts } from "@/lib/business/client";
import { areasOf, type BusinessState, type IndustryAccount, mainArea, WORLD } from "@/lib/business/profile";
import { BusinessProfileForm } from "./BusinessProfile";
import { IndustryAccountRow } from "./IndustryAccountRow";
import { WebsiteField, type WebsiteFieldHandle } from "./WebsiteField";

const SELECT = "h-9 min-w-0 max-w-full rounded-md border border-border bg-background px-2 text-2 text-text-primary";

/**
 * Research → My industry: what the person does and where, and the public accounts worth watching in
 * it. An account found for one person is there for everyone in that industry (lib/business/lookup.ts).
 */
export function IndustryTab({ onFollow }: { onFollow: (account: IndustryAccount) => Promise<void> }) {
	const t = useTranslations("business");
	const id = useId();
	const website = useRef<WebsiteFieldHandle>(null);
	const [state, setState] = useState<BusinessState | null>(null);
	const [form, setForm] = useState(0);
	const [industry, setIndustry] = useState("");
	const [area, setArea] = useState("");
	const [found, setFound] = useState<{ accounts: IndustryAccount[]; searched: boolean } | null>(null);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	/** A search for more ended with what was there before. */
	const [noMore, setNoMore] = useState(false);

	const onState = useCallback((next: BusinessState) => {
		setState(next);
		const areas = areasOf(next.profile.places);
		setIndustry((now) => (next.profile.industries.includes(now) ? now : (next.profile.industries[0] ?? "")));
		setArea((now) => (areas.some((a) => a.id === now) ? now : mainArea(next.profile)));
	}, []);

	useEffect(() => {
		if (!industry || !area) return;
		let stale = false;
		setFound(null);
		setFailed(false);
		setNoMore(false);
		loadAccounts(industry, area)
			.then((next) => !stale && setFound(next))
			.catch(() => !stale && setFailed(true));
		return () => {
			stale = true;
		};
	}, [industry, area]);

	/** Nothing is kept here yet, or a search came back empty; otherwise a search adds to the list. */
	const more = Boolean(found && (found.accounts.length > 0 || found.searched));
	const find = async () => {
		setBusy(true);
		setFailed(false);
		setNoMore(false);
		try {
			const next = await findAccounts(industry, area, more);
			setNoMore(more && next.accounts.length <= (found?.accounts.length ?? 0));
			setFound(next);
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div data-industry-tab className="flex-1 space-y-6 overflow-y-auto px-5 py-4">
			<section className="flex flex-col gap-4">
				<form
					className="flex flex-col gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						// The form below reads the profile again, and can then offer the lookup.
						void website.current?.save().then((ok) => ok && setForm((n) => n + 1));
					}}
				>
					<WebsiteField ref={website} />
					<Button type="submit" size="sm" variant="outline" className="self-start">
						{t("website.save")}
					</Button>
				</form>
				<BusinessProfileForm key={form} onState={onState} />
			</section>
			{state && industry ? (
				<section className="flex flex-col gap-3 border-t border-border pt-4">
					<h3 className="text-3 font-semibold text-text-primary">{t("accounts.title")}</h3>
					<p className="text-2 text-text-secondary">{t("accounts.body")}</p>
					<div className="flex flex-wrap gap-2">
						<select id={`${id}-industry`} aria-label={t("industries")} className={SELECT} value={industry} disabled={busy} onChange={(e) => setIndustry(e.target.value)}>
							{state.profile.industries.map((i) => (
								<option key={i} value={i}>
									{state.industries.find((o) => o.id === i)?.label ?? i}
								</option>
							))}
						</select>
						<select id={`${id}-area`} aria-label={t("accounts.area")} className={SELECT} value={area} disabled={busy} onChange={(e) => setArea(e.target.value)}>
							{areasOf(state.profile.places).map((a) => (
								<option key={a.id} value={a.id}>
									{a.id === WORLD ? t("accounts.world") : a.label}
								</option>
							))}
						</select>
					</div>
					{found && found.accounts.length > 0 ? (
						<ul className="flex flex-col gap-2">
							{found.accounts.map((a) => (
								<IndustryAccountRow key={a.id} account={a} onFollow={onFollow} />
							))}
						</ul>
					) : null}
					{busy ? (
						<p role="status" className="text-2 text-text-primary">
							{t("accounts.finding")}
						</p>
					) : failed ? (
						<p role="alert" className="text-2 text-red-11">
							{t("accounts.failed")}
						</p>
					) : found && found.accounts.length === 0 ? (
						<p role="status" className="text-2 text-text-secondary">
							{found.searched ? t("accounts.noneFound") : t("accounts.none")}
						</p>
					) : noMore ? (
						<p role="status" className="text-2 text-text-secondary">
							{t("accounts.noMore")}
						</p>
					) : null}
					{found && state.canFindAccounts ? (
						<Button size="sm" className="self-start" disabled={busy} onClick={() => void find()}>
							{more ? t("accounts.findMore") : t("accounts.find")}
						</Button>
					) : null}
				</section>
			) : null}
		</div>
	);
}
