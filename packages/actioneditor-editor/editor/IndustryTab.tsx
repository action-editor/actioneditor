"use client";

import { Button } from "@actioneditor/ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { findAccounts, loadAccounts } from "@/lib/business/client";
import { areasOf, type BusinessState, type IndustryAccount, WORLD } from "@/lib/business/profile";
import { PROFILE_PLATFORMS } from "@/lib/social/typed-accounts";
import { BusinessProfileForm } from "./BusinessProfile";
import { WebsiteField, type WebsiteFieldHandle } from "./WebsiteField";

const platformLabel = (id: string) => PROFILE_PLATFORMS.find((p) => p.id === id)?.label ?? id;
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
	const [followed, setFollowed] = useState<ReadonlySet<string>>(new Set());

	const onState = useCallback((next: BusinessState) => {
		setState(next);
		const areas = areasOf(next.profile.places);
		setIndustry((now) => (next.profile.industries.includes(now) ? now : (next.profile.industries[0] ?? "")));
		setArea((now) => (areas.some((a) => a.id === now) ? now : next.profile.reach === "international" ? WORLD : areas[0].id));
	}, []);

	useEffect(() => {
		if (!industry || !area) return;
		let stale = false;
		setFound(null);
		setFailed(false);
		loadAccounts(industry, area)
			.then((next) => !stale && setFound(next))
			.catch(() => !stale && setFailed(true));
		return () => {
			stale = true;
		};
	}, [industry, area]);

	const find = async () => {
		setBusy(true);
		setFailed(false);
		try {
			setFound(await findAccounts(industry, area));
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
								<li key={a.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-3">
									<div className="min-w-0 flex-1 basis-48">
										<a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="break-words text-2 font-medium text-(--brand-text) underline underline-offset-2">
											{a.name}
										</a>
										<p className="break-words text-1 text-text-secondary">{[platformLabel(a.platform), a.area].filter(Boolean).join(" · ")}</p>
										{a.about ? <p className="break-words text-1 text-text-primary">{a.about}</p> : null}
										<a href={a.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-1 text-text-secondary underline underline-offset-2">
											{t("accounts.source")}
										</a>
									</div>
									<Button
										size="sm"
										variant="outline"
										disabled={followed.has(a.id)}
										aria-label={followed.has(a.id) ? undefined : t("accounts.followName", { name: a.name })}
										onClick={() => void onFollow(a).then(() => setFollowed((now) => new Set([...now, a.id])), () => undefined)}
									>
										{followed.has(a.id) ? t("accounts.followed") : t("accounts.follow")}
									</Button>
								</li>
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
					) : null}
					{found && found.accounts.length === 0 && !found.searched && state.canFindAccounts ? (
						<Button size="sm" className="self-start" disabled={busy} onClick={() => void find()}>
							{t("accounts.find")}
						</Button>
					) : null}
				</section>
			) : null}
		</div>
	);
}
