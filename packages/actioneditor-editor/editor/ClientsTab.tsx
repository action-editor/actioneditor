"use client";

import { Button, Input } from "@actioneditor/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { addClient, ClientRefused, changeClient, loadClients, removeClient, runClientStep, searchPlaces } from "@/lib/business/client";
import { CLIENT_NAME_MAX, CLIENT_STEPS, type ClientPlan, type ClientPlans, type ClientStep, MAX_CLIENT_ACCOUNTS } from "@/lib/business/client-plan";
import { type Option, searchKey, WORLD } from "@/lib/business/profile";
import { SearchPicker } from "./SearchPicker";

/** How often a page that did not start a plan asks whether it is there. */
const CHECK_MS = 10_000;
const PROBLEMS = ["name", "website", "accounts", "industry", "area", "pages", "full"] as const;
const LINK = "break-all text-2 text-(--brand-text) underline underline-offset-2";

function ClientForm({ client, industries, onSaved, onCancel }: { client: ClientPlan | null; industries: Option[]; onSaved: (next: ClientPlans) => void; onCancel: () => void }) {
	const t = useTranslations("clientPlans");
	const id = useId();
	const [name, setName] = useState(client?.name ?? "");
	const [website, setWebsite] = useState(client?.website ?? "");
	const [accounts, setAccounts] = useState(client?.accounts.map((a) => a.profileUrl).join("\n") ?? "");
	const [industry, setIndustry] = useState<Option[]>(industries.filter((i) => i.id === client?.industry));
	const [place, setPlace] = useState<Option[]>(client?.place ? [{ id: client.area, label: client.place }] : []);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");
	const search = useCallback(
		(text: string) => {
			const words = searchKey(text).split(" ").filter(Boolean);
			return industries.filter((i) => words.every((w) => searchKey(i.label).includes(w)));
		},
		[industries],
	);

	const save = async (e: FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setProblem("");
		const fields = { name, website, accounts: accounts.split(/[\n,]+/).map((a) => a.trim()).filter(Boolean), industry: industry[0]?.id ?? "", area: place[0]?.id ?? WORLD };
		try {
			onSaved(await (client ? changeClient(client.id, fields) : addClient(fields)));
		} catch (err) {
			const said = err instanceof ClientRefused ? PROBLEMS.find((p) => p === err.problem) : undefined;
			setProblem(t(said ? `problems.${said}` : "saveFailed"));
			setBusy(false);
		}
	};

	return (
		<form onSubmit={(e) => void save(e)} className="flex flex-col gap-3 rounded-lg border border-border p-3">
			<label htmlFor={`${id}-name`} className="flex flex-col gap-1 text-2 text-text-primary">
				{t("name")}
				<Input id={`${id}-name`} value={name} maxLength={CLIENT_NAME_MAX} required onChange={(e) => setName(e.target.value)} />
			</label>
			<label htmlFor={`${id}-website`} className="flex flex-col gap-1 text-2 text-text-primary">
				{t("website")}
				<Input id={`${id}-website`} value={website} inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="example.com" onChange={(e) => setWebsite(e.target.value)} />
			</label>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${id}-accounts`} className="text-2 text-text-primary">
					{t("accounts")}
				</label>
				<textarea id={`${id}-accounts`} aria-describedby={`${id}-accounts-about`} rows={4} spellCheck={false} value={accounts} onChange={(e) => setAccounts(e.target.value)} className="rounded-md border border-border bg-background p-2 text-2 text-text-primary" />
				<p id={`${id}-accounts-about`} className="text-1 text-text-secondary">
					{t("accountsAbout", { max: MAX_CLIENT_ACCOUNTS })}
				</p>
			</div>
			<SearchPicker label={t("industry")} placeholder={t("industryPlaceholder")} value={industry} onChange={setIndustry} search={search} max={1} disabled={busy} />
			<SearchPicker label={t("place")} placeholder={t("placePlaceholder")} value={place} onChange={setPlace} search={searchPlaces} max={1} disabled={busy} />
			{problem ? (
				<p role="alert" className="text-2 text-red-11">
					{problem}
				</p>
			) : null}
			<div className="flex gap-2">
				<Button type="submit" size="sm" disabled={busy || !name.trim()}>
					{t("save")}
				</Button>
				<Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
					{t("cancel")}
				</Button>
			</div>
		</form>
	);
}

function ClientCard({ client, state, onState, onEdit }: { client: ClientPlan; state: ClientPlans; onState: (next: ClientPlans) => void; onEdit: () => void }) {
	const t = useTranslations("clientPlans");
	const format = useFormatter();
	const locale = useLocale();
	const id = useId();
	const [step, setStep] = useState<ClientStep | null>(null);
	const [notes, setNotes] = useState<string[]>([]);
	const [problem, setProblem] = useState("");
	const [copied, setCopied] = useState(false);
	const [removing, setRemoving] = useState(false);
	/** A button's words with whose it is, for a screen reader going through the list. */
	const named = (action: "make" | "update" | "edit" | "remove") => `${t(action)}: ${client.name}`;
	const working = step !== null || client.running;
	const link = window.location.origin + client.path;

	const make = async () => {
		setProblem("");
		const said: string[] = [];
		for (const next of CLIENT_STEPS) {
			if (next === "posts" && !state.hasApify) continue;
			setStep(next);
			try {
				const got = await runClientStep(client.id, next, locale);
				if (got.failed.length) said.push(t("notRead", { names: got.failed.join(", ") }));
				onState(got);
			} catch (err) {
				const key = err instanceof ClientRefused && err.key;
				// Without the accounts or the posts a plan can still be made; without a working key nothing can.
				if (!key && next !== "plan") {
					said.push(t(`skipped.${next}`));
					continue;
				}
				setProblem(key ? t("keyProblem", { problem: err.problem }) : t("failed"));
				break;
			}
		}
		setNotes(said);
		setStep(null);
	};
	const change = async (doing: Promise<ClientPlans>) => {
		setProblem("");
		await doing.then(onState, () => setProblem(t("saveFailed")));
	};
	const copy = () =>
		void navigator.clipboard.writeText(link).then(
			() => setCopied(true),
			() => setCopied(false),
		);

	return (
		<li data-client className="flex flex-col gap-2 rounded-lg border border-border p-3">
			<h3 className="break-words text-3 font-semibold text-text-primary">{client.name}</h3>
			<p className="break-words text-1 text-text-secondary">
				{[state.industries.find((i) => i.id === client.industry)?.label, client.place || t("world"), client.madeAt ? t("madeOn", { date: format.dateTime(new Date(client.madeAt), { dateStyle: "medium" }) }) : t("notMade")].filter(Boolean).join(" · ")}
			</p>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" disabled={working || !state.hasClaude} aria-label={named(client.report ? "update" : "make")} onClick={() => void make()}>
					{t(client.report ? "update" : "make")}
				</Button>
				<Button size="sm" variant="outline" disabled={working} aria-label={named("edit")} onClick={onEdit}>
					{t("edit")}
				</Button>
				<Button size="sm" variant="outline" disabled={working} aria-expanded={removing} aria-label={named("remove")} onClick={() => setRemoving(!removing)}>
					{t("remove")}
				</Button>
			</div>
			{removing ? (
				<div className="flex flex-wrap items-center gap-2">
					<p className="text-2 text-text-primary">{t("removeSure")}</p>
					<Button size="sm" variant="outline" onClick={() => void change(removeClient(client.id))}>
						{t("removeYes")}
					</Button>
				</div>
			) : null}
			<p role="status" className="text-2 text-text-primary empty:hidden">
				{working ? t(`steps.${step ?? "plan"}`) : notes.join(" ")}
			</p>
			{problem ? (
				<p role="alert" className="break-words text-2 text-red-11">
					{problem}
				</p>
			) : null}
			{client.report ? (
				<div className="flex flex-col gap-2 border-t border-border pt-2">
					<a href={client.path} target="_blank" rel="noopener noreferrer" className={LINK}>
						{t("open")}
					</a>
					<label className="flex items-start gap-2 text-2 text-text-primary">
						<input type="checkbox" className="mt-1 accent-primary" checked={client.shared} onChange={(e) => void change(changeClient(client.id, { shared: e.target.checked }))} />
						{t("share")}
					</label>
					{client.shared ? (
						<div className="flex flex-wrap gap-2">
							<Input id={`${id}-link`} readOnly aria-label={t("link", { name: client.name })} value={link} className="min-w-0 flex-1 basis-48" onFocus={(e) => e.currentTarget.select()} />
							<Button size="sm" variant="outline" onClick={copy}>
								{t(copied ? "copied" : "copy")}
							</Button>
						</div>
					) : null}
				</div>
			) : null}
		</li>
	);
}

/**
 * Research → Clients: plans for other people's businesses, made on this person's own Claude and Apify
 * keys when they press the button, each with a page to share by its link (lib/business/client-plan.ts).
 */
export function ClientsTab() {
	const t = useTranslations("clientPlans");
	const [state, setState] = useState<ClientPlans | null>(null);
	const [failed, setFailed] = useState(false);
	/** The client whose details are open, or "new". */
	const [editing, setEditing] = useState<string | null>(null);
	const running = state?.clients.some((c) => c.running) ?? false;

	useEffect(() => void loadClients().then(setState, () => setFailed(true)), []);
	useEffect(() => {
		if (!running) return;
		const timer = setInterval(() => void loadClients().then(setState, () => undefined), CHECK_MS);
		return () => clearInterval(timer);
	}, [running]);

	const form = (client: ClientPlan | null) =>
		state ? (
			<ClientForm
				client={client}
				industries={state.industries}
				onCancel={() => setEditing(null)}
				onSaved={(next) => {
					setState(next);
					setEditing(null);
				}}
			/>
		) : null;

	return (
		<div data-clients className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
			<section className="flex flex-col gap-2">
				<h2 className="text-3 font-semibold text-text-primary">{t("title")}</h2>
				<p className="text-2 text-text-secondary">{t("about")}</p>
				{state ? (
					<>
						<p className="text-2 text-text-primary">{t(state.hasClaude ? (state.siteKey ? "costSite" : "cost") : "needClaude")}</p>
						{state.hasApify ? null : <p className="text-2 text-text-primary">{t("needApify")}</p>}
						{editing === "new" ? (
							form(null)
						) : (
							<Button size="sm" className="self-start" onClick={() => setEditing("new")}>
								{t("add")}
							</Button>
						)}
					</>
				) : (
					<p role={failed ? "alert" : "status"} className="text-2 text-text-primary">
						{t(failed ? "loadFailed" : "loading")}
					</p>
				)}
			</section>
			{state?.clients.length ? (
				<ul className="flex flex-col gap-3">
					{state.clients.map((c) => (editing === c.id ? <li key={c.id}>{form(c)}</li> : <ClientCard key={c.id} client={c} state={state} onState={setState} onEdit={() => setEditing(c.id)} />))}
				</ul>
			) : null}
			{state?.clients.some((c) => c.report) ? <p className="border-t border-border pt-4 text-1 text-text-secondary">{t("pipelines")}</p> : null}
		</div>
	);
}
