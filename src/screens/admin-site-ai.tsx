/**
 * /admin → Site AI. In English, like Access: the site's own Claude key, what it may be used for, and
 * how much, and its Apify key, which reads new people's posts once (lib/site-ai). A key goes in and is
 * never shown again.
 */
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import type { SiteAiChange, SiteAiSettings } from "@/lib/site-ai";
import type { SiteApifyChange, SiteApifySettings } from "@/lib/site-ai/apify";
import { CampaignsCard } from "@/src/screens/admin-campaigns";
import { PickedAccountsCard } from "@/src/screens/admin-picked-accounts";
import { CARD, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

type Settings = SiteAiSettings & { apify: SiteApifySettings };
type Change = SiteAiChange | { apify: SiteApifyChange };

async function send(change?: Change): Promise<Settings> {
	const res = await fetch("/api/site/ai", {
		credentials: "same-origin",
		cache: "no-store",
		...(change ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) } : {}),
	});
	const data = (await res.json().catch(() => ({}))) as Settings & { error?: string };
	if (!res.ok) throw new Error(data.error ?? `The site answered ${res.status}.`);
	return data;
}

const USES = [
	{
		name: "profilesOn",
		label: "Work out a new person's industry and area",
		hint: "After they say yes to the newsletter and add a website or social accounts. Claude reads the website and public profiles once; the answer is kept and they can change it. At most 3 times for one account in 30 days.",
	},
	{
		name: "accountsOn",
		label: "Find top accounts in an industry",
		hint: "In Research → My industry, when someone presses the button and nothing is kept for that industry and area yet. What is found is shown to everyone in it, so each search is paid for once. Someone who reads posts with their own Apify key also has Claude search the industry for its most watched posts and see how the best videos are built, once a week for everyone in it. At most 20 questions for one account in 30 days.",
	},
	{
		name: "plansOn",
		label: "Write Content Ideas",
		hint: "In Research → Content Ideas, when someone who said yes to the newsletter presses the button. Claude reads their website, public profiles and best posts and suggests what to fix, who to watch and what to film. It is private to them. This is the longest question. At most 5 times for one account in 30 days, two questions each.",
	},
	{
		name: "freePlansOn",
		label: "Research one plan for free for everyone who signs up",
		hint: "At /plan and in a pipeline's Plan link: someone with an account who said yes to the newsletter gets one plan researched, once. Claude reads the website and public profiles, finds others in the industry and what people ask, and writes ten to fifteen ideas with their scripts. It takes about 8 questions of the monthly limit, 17 at most. After that they use their own Claude key.",
	},
] as const;

/** One of the site's keys. `save` answers whether it was taken. */
function KeyCard({ title, page, hint, canKeep, busy, save, children }: { title: string; page: string; hint: string | null; canKeep: boolean; busy: boolean; save: (key: string | null) => Promise<boolean>; children: ReactNode }) {
	const id = useId();
	const [key, setKey] = useState("");
	const has = hint !== null;
	return (
		<section className={`${CARD} flex flex-col gap-3`}>
			<h2 className="text-4 font-semibold">{title}</h2>
			<p className={MUTED}>
				{children} It is kept encrypted and never shown again.{" "}
				<a className={LINK} href={page} target="_blank" rel="noopener noreferrer">
					Make a key
				</a>
			</p>
			{has && <p className="text-2">A key ending in {hint} is saved.</p>}
			{canKeep ? (
				<form
					className="flex flex-col gap-2"
					onSubmit={async (e) => {
						e.preventDefault();
						if (await save(key)) setKey("");
					}}
				>
					<label htmlFor={id} className="text-2 font-medium">
						{has ? "Replace it with" : "Key"}
					</label>
					<input id={id} type="password" autoComplete="off" spellCheck={false} className={INPUT} value={key} disabled={busy} onChange={(e) => setKey(e.target.value)} />
					<div className="flex flex-wrap gap-2">
						<button type="submit" className={PRIMARY} disabled={busy || !key.trim()}>
							Check and save
						</button>
						{has && (
							<button type="button" className={SECONDARY} disabled={busy} onClick={() => void save(null)}>
								Remove the key
							</button>
						)}
					</div>
				</form>
			) : (
				<p className="text-2 text-red-11">Set CREDENTIALS_KEY in this site's environment first: it encrypts the key.</p>
			)}
		</section>
	);
}

function LimitForm({ label, value, busy, save }: { label: string; value: number; busy: boolean; save: (limit: number) => void }) {
	const id = useId();
	const [limit, setLimit] = useState(String(value));
	return (
		<form
			className="flex flex-wrap items-end gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				save(Number(limit));
			}}
		>
			<div className="flex flex-col gap-1">
				<label htmlFor={id} className="text-2 font-medium">
					{label}
				</label>
				<input id={id} type="number" min={0} max={100000} step={1} className={INPUT} value={limit} disabled={busy} onChange={(e) => setLimit(e.target.value)} />
			</div>
			<button type="submit" className={SECONDARY} disabled={busy || !limit || Number(limit) === value}>
				Save the limit
			</button>
		</form>
	);
}

function Use({ label, hint, checked, busy, onChange }: { label: string; hint: string; checked: boolean; busy: boolean; onChange: (on: boolean) => void }) {
	return (
		<label className="flex items-start gap-2 text-2">
			<input type="checkbox" className="mt-1" checked={checked} disabled={busy} onChange={(e) => onChange(e.target.checked)} />
			<span>
				<span className="font-medium">{label}</span>
				<span className={`block ${MUTED}`}>{hint}</span>
			</span>
		</label>
	);
}

export function SiteAiSection() {
	const id = useId();
	const [settings, setSettings] = useState<Settings | null>(null);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ bad: boolean; text: string } | null>(null);

	const run = useCallback(async (change?: Change): Promise<boolean> => {
		setBusy(true);
		setStatus(null);
		try {
			setSettings(await send(change));
			if (change) setStatus({ bad: false, text: "Saved." });
			return true;
		} catch (e) {
			setStatus({ bad: true, text: e instanceof Error ? e.message : "Not saved." });
			return false;
		} finally {
			setBusy(false);
		}
	}, []);
	useEffect(() => void run(), [run]);

	const line = status && (
		<p role={status.bad ? "alert" : "status"} className={status.bad ? "text-2 text-red-11" : MUTED}>
			{status.text}
		</p>
	);
	if (!settings) return <div className="mt-6">{line || <p className={MUTED}>Loading…</p>}</div>;
	const has = settings.keyHint !== null;
	const { apify } = settings;
	const models = settings.models.some((m) => m.id === settings.model) || !settings.model ? settings.models : [{ id: settings.model, label: settings.model }, ...settings.models];
	return (
		<div className="mt-6 flex flex-col gap-6" data-testid="admin-site-ai">
			{line}
			<KeyCard title="Claude API key" page="https://platform.claude.com/settings/keys" hint={settings.keyHint} canKeep={settings.canKeep} busy={busy} save={(key) => run({ key })}>
				This site's own key, for work done for everyone on it. Anthropic bills its owner.
			</KeyCard>
			{has && (
				<>
					<section className={`${CARD} flex flex-col gap-4`}>
						<h2 className="text-4 font-semibold">What it is used for</h2>
						{USES.map((use) => (
							<Use key={use.name} label={use.label} hint={use.hint} checked={settings[use.name]} busy={busy} onChange={(on) => void run({ [use.name]: on })} />
						))}
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-model`} className="text-2 font-medium">
								Model
							</label>
							<select id={`${id}-model`} className={INPUT} value={settings.model ?? ""} disabled={busy} onChange={(e) => void run({ model: e.target.value })}>
								{models.map((m) => (
									<option key={m.id} value={m.id}>
										{m.label}
									</option>
								))}
							</select>
						</div>
					</section>
					<section className={`${CARD} flex flex-col gap-3`}>
						<h2 className="text-4 font-semibold">This month</h2>
						<p className="text-2">
							{settings.usedThisMonth} of {settings.monthlyLimit} questions asked: {settings.inputTokens.toLocaleString("en")} tokens read, {settings.outputTokens.toLocaleString("en")} written, {settings.searches} web searches (1 cent each).
						</p>
						<LimitForm key={settings.monthlyLimit} label="Most questions in a month" value={settings.monthlyLimit} busy={busy} save={(monthlyLimit) => void run({ monthlyLimit })} />
						<p className={MUTED}>At the limit nothing more is asked until the 1st, and people fill in their industry themselves.</p>
					</section>
				</>
			)}
			<KeyCard title="Apify API key" page="https://console.apify.com/settings/integrations" hint={apify.keyHint} canKeep={settings.canKeep} busy={busy} save={(key) => run({ apify: { key } })}>
				Reads the view counts of a new person's own posts, so their first plan knows which did well. Apify bills this site's owner. Everyone else's reading runs on their own Apify key.
			</KeyCard>
			{apify.keyHint !== null && (
				<section className={`${CARD} flex flex-col gap-4`}>
					<h2 className="text-4 font-semibold">First readings</h2>
					<Use
						label="Pay for reading a new person's own posts, once"
						hint={`For someone who said yes to the newsletter and has no Apify key, when they press the button for a plan or in Research → Content Ideas. It reads up to four of their accounts and costs about $${apify.usd.toFixed(2)} at most.`}
						checked={apify.on}
						busy={busy}
						onChange={(on) => void run({ apify: { on } })}
					/>
					<p className="text-2">
						{apify.thisMonth} of {apify.limit} people this month. The limit keeps it under about ${Math.ceil(apify.limit * apify.usd).toLocaleString("en")} a month.
					</p>
					<LimitForm key={apify.limit} label="Most people in a month" value={apify.limit} busy={busy} save={(limit) => void run({ apify: { limit } })} />
				</section>
			)}
			<PickedAccountsCard />
			<CampaignsCard />
		</div>
	);
}
