/**
 * /admin → Site AI. In English, like Access: the site's own Claude key, what it may be used for, and
 * how much (lib/site-ai). The key goes in and is never shown again.
 */
import { useCallback, useEffect, useId, useState } from "react";
import type { SiteAiChange, SiteAiSettings } from "@/lib/site-ai";
import { CARD, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

async function send(change?: SiteAiChange): Promise<SiteAiSettings> {
	const res = await fetch("/api/site/ai", {
		credentials: "same-origin",
		cache: "no-store",
		...(change ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) } : {}),
	});
	const data = (await res.json().catch(() => ({}))) as SiteAiSettings & { error?: string };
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
		hint: "In Research → My industry, when someone presses the button and nothing is kept for that industry and area yet. What is found is shown to everyone in it, so each search is paid for once. At most 10 times for one account in 30 days.",
	},
	{
		name: "plansOn",
		label: "Write Content Ideas",
		hint: "In Research → Content Ideas, when someone who said yes to the newsletter presses the button. Claude reads their website, public profiles and best posts and suggests what to fix, who to watch and what to film. It is private to them. This is the longest question. At most 5 times for one account in 30 days.",
	},
	{
		name: "freePlansOn",
		label: "Research one plan for free for everyone who signs up",
		hint: "At /plan and in a pipeline's Plan link: someone with an account who said yes to the newsletter gets one plan researched, once. Claude reads the website and public profiles, finds others in the industry and writes ten ideas. It takes up to four questions of the monthly limit. After that they use their own Claude key.",
	},
] as const;

export function SiteAiSection() {
	const id = useId();
	const [settings, setSettings] = useState<SiteAiSettings | null>(null);
	const [key, setKey] = useState("");
	const [limit, setLimit] = useState("");
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ bad: boolean; text: string } | null>(null);

	const run = useCallback(async (change?: SiteAiChange) => {
		setBusy(true);
		setStatus(null);
		try {
			const next = await send(change);
			setSettings(next);
			setLimit(String(next.monthlyLimit));
			if (change?.key !== undefined) setKey("");
			if (change) setStatus({ bad: false, text: "Saved." });
		} catch (e) {
			setStatus({ bad: true, text: e instanceof Error ? e.message : "Not saved." });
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
	const models = settings.models.some((m) => m.id === settings.model) || !settings.model ? settings.models : [{ id: settings.model, label: settings.model }, ...settings.models];
	return (
		<div className="mt-6 flex flex-col gap-6" data-testid="admin-site-ai">
			{line}
			<section className={`${CARD} flex flex-col gap-3`}>
				<h2 className="text-4 font-semibold">Claude API key</h2>
				<p className={MUTED}>
					This site's own key, for work done for everyone on it. Anthropic bills its owner. It is kept encrypted and never shown again.{" "}
					<a className={LINK} href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">
						Make a key
					</a>
				</p>
				{has && <p className="text-2">A key ending in {settings.keyHint} is saved.</p>}
				{settings.canKeep ? (
					<form
						className="flex flex-col gap-2"
						onSubmit={(e) => {
							e.preventDefault();
							void run({ key });
						}}
					>
						<label htmlFor={`${id}-key`} className="text-2 font-medium">
							{has ? "Replace it with" : "Key"}
						</label>
						<input id={`${id}-key`} type="password" autoComplete="off" spellCheck={false} className={INPUT} value={key} disabled={busy} onChange={(e) => setKey(e.target.value)} />
						<div className="flex flex-wrap gap-2">
							<button type="submit" className={PRIMARY} disabled={busy || !key.trim()}>
								Check and save
							</button>
							{has && (
								<button type="button" className={SECONDARY} disabled={busy} onClick={() => void run({ key: null })}>
									Remove the key
								</button>
							)}
						</div>
					</form>
				) : (
					<p className="text-2 text-red-11">Set CREDENTIALS_KEY in this site's environment first: it encrypts the key.</p>
				)}
			</section>
			{has && (
				<>
					<section className={`${CARD} flex flex-col gap-4`}>
						<h2 className="text-4 font-semibold">What it is used for</h2>
						{USES.map((use) => (
							<label key={use.name} className="flex items-start gap-2 text-2">
								<input type="checkbox" className="mt-1" checked={settings[use.name]} disabled={busy} onChange={(e) => void run({ [use.name]: e.target.checked })} />
								<span>
									<span className="font-medium">{use.label}</span>
									<span className={`block ${MUTED}`}>{use.hint}</span>
								</span>
							</label>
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
						<form
							className="flex flex-wrap items-end gap-2"
							onSubmit={(e) => {
								e.preventDefault();
								void run({ monthlyLimit: Number(limit) });
							}}
						>
							<div className="flex flex-col gap-1">
								<label htmlFor={`${id}-limit`} className="text-2 font-medium">
									Most questions in a month
								</label>
								<input id={`${id}-limit`} type="number" min={0} max={100000} step={1} className={INPUT} value={limit} disabled={busy} onChange={(e) => setLimit(e.target.value)} />
							</div>
							<button type="submit" className={SECONDARY} disabled={busy || !limit || Number(limit) === settings.monthlyLimit}>
								Save the limit
							</button>
						</form>
						<p className={MUTED}>At the limit nothing more is asked until the 1st, and people fill in their industry themselves.</p>
					</section>
				</>
			)}
		</div>
	);
}
