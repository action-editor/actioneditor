/**
 * /admin → Plan emails. In English, like Site AI: the daily email about people's plan pages
 * (lib/business/plan-email.ts). Whether numbers are read for it, how it looks with the owner's own plans, and
 * what to paste into BeeHiiv, which sends it. Nothing is sent from here.
 */
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import type { PlanEmailSetup } from "@/app/api/site/plan-emails/route";
import { fillFields, previewOf, shownFor } from "@/lib/business/plan-email";
import { READ_ON, WHOLE_WEEK, WORKDAYS } from "@/lib/business/plan-week";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { Copy } from "@/src/screens/admin-webhooks";
import { CARD, CODE, INPUT, LINK, MUTED } from "@/src/screens/install-setup";

const DAYS = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const DYNAMIC_CONTENT = "https://www.beehiiv.com/support/article/37679600724375-using-dynamic-content-in-your-newsletter";

async function ask<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
	const data = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(data.error ?? `The site answered ${res.status}.`);
	return data;
}

export function PlanEmailsSection() {
	const id = useId();
	const [day, setDay] = useState(() => (WORKDAYS.includes(new Date().getDay()) ? new Date().getDay() : 1));
	const [setup, setSetup] = useState<PlanEmailSetup | null>(null);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ bad: boolean; text: string } | null>(null);

	const run = useCallback(async (work: () => Promise<string>) => {
		setBusy(true);
		setStatus(null);
		try {
			setStatus({ bad: false, text: await work() });
		} catch (e) {
			setStatus({ bad: true, text: e instanceof Error ? e.message : "That did not work." });
		} finally {
			setBusy(false);
		}
	}, []);
	useEffect(
		() =>
			void run(async () => {
				setSetup(await ask<PlanEmailSetup>(`/api/site/plan-emails?day=${day}`));
				return "";
			}),
		[day, run],
	);
	const turn = (on: boolean) =>
		void run(async () => {
			await ask("/api/site/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planUpdates: on }) });
			setSetup((was) => was && { ...was, on });
			return "Saved.";
		});

	const line = status?.text ? (
		<p role={status.bad ? "alert" : "status"} className={status.bad ? "text-2 text-red-11" : MUTED}>
			{status.text}
		</p>
	) : null;
	if (!setup) return <div className="mt-6">{line || <p className={MUTED}>Loading…</p>}</div>;
	const { email, fields } = setup;
	const webhook = `${setup.webhook}?token=<BEEHIIV_WEBHOOK_TOKEN>&refresh=plans&zone=${Intl.DateTimeFormat().resolvedOptions().timeZone}`;
	const code = (words: ReactNode) => <code className={CODE}>{words}</code>;
	return (
		<div className="mt-6 flex flex-col gap-6" data-testid="admin-plan-emails">
			{line}
			{setup.key && setup.token ? null : (
				<p className="text-2 text-amber-11">
					{[setup.key ? "" : "BEEHIIV_API_KEY", setup.token ? "" : "BEEHIIV_WEBHOOK_TOKEN"].filter(Boolean).join(" and ")} is missing from this site's secrets (Keys), so BeeHiiv gets no values yet.
				</p>
			)}
			{setup.publication ? null : <p className="text-2 text-amber-11">This site does not name its BeeHiiv publication yet (Site → Newsletter), so nobody is subscribed and BeeHiiv gets no values.</p>}
			<section className={CARD}>
				<h2 className="text-4 font-semibold">Weekly numbers</h2>
				<label className="mt-3 flex items-start gap-2 text-2">
					<input type="checkbox" className="mt-1" checked={setup.on} disabled={busy} onChange={(e) => turn(e.target.checked)} />
					<span>
						<span className="font-medium">Read the numbers of plans for these emails</span>
						<span className={`block ${MUTED}`}>
							{WORKDAYS.filter((d) => READ_ON[d] !== WHOLE_WEEK).map((d) => `${DAYS[d]} ${profilePlatformLabel(READ_ON[d])}`).join(", ")}; Friday's email sums the week up. Only plans whose own people turned it on, with their own Apify key and under the limit they set. Nothing is read until the automation below asks. While this is off the emails still have ideas and videos to approve.
						</span>
					</span>
				</label>
			</section>
			<section className={`${CARD} flex flex-col gap-3`}>
				<h2 className="text-4 font-semibold">How it looks</h2>
				<p className={MUTED}>{setup.plans ? "With the plans in your own email updates, as of the last such weekday." : "You have no plan in your own email updates (Research → Email updates), so this shows where the values go."}</p>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-day`} className="text-2 font-medium">
						Weekday
					</label>
					<select id={`${id}-day`} className={`${INPUT} max-w-48`} value={day} disabled={busy} onChange={(e) => setDay(Number(e.target.value))}>
						{WORKDAYS.map((d) => (
							<option key={d} value={d}>
								{DAYS[d]}
							</option>
						))}
					</select>
				</div>
				<p className="break-words text-2">
					<span className="text-gray-11">Subject:</span> {setup.plans ? fillFields(email.subject, fields, false) : email.subject}
				</p>
				{setup.plans && !fields.plan_news ? <p className="text-2">There is nothing new for that day, so this email would not go out.</p> : null}
				<iframe title="Preview of the email" sandbox="allow-popups" srcDoc={previewOf(email, fields)} className="h-[44rem] w-full rounded-md border border-gray-a5 bg-white" />
			</section>
			<section className={`${CARD} flex flex-col gap-3 text-2`}>
				<h2 className="text-4 font-semibold">What to paste into BeeHiiv</h2>
				<p>
					Subject <Copy text={email.subject} label="Copy the subject" />
				</p>
				<p>
					Preview text <Copy text={email.preview} label="Copy the preview text" />
				</p>
				<p>Then a custom HTML block for each plan a reader can have. A plan's block is empty for people who do not have that many, so from the second on it is shown only to those who do: its menu → Visibility → Dynamic content, custom field {code("plan_count")}, any of these.</p>
				<ol className="flex flex-col gap-2">
					{email.parts.map(({ plan, html }) => (
						<li key={plan} className="flex flex-wrap items-center gap-2">
							<span className="w-16">Plan {plan}</span>
							<Copy text={html} label={`Copy the HTML of plan ${plan}`} />
							<span className="text-gray-11">{plan === 1 ? "for everyone" : `plan_count is ${shownFor(plan).join(" or ")}`}</span>
						</li>
					))}
				</ol>
				<p className={MUTED}>
					Dynamic content comes with BeeHiiv's larger plans (
					<a className={LINK} href={DYNAMIC_CONTENT} target="_blank" rel="noopener noreferrer">
						what BeeHiiv says of it
					</a>
					). Without it, paste only the first.
				</p>
			</section>
			<section className={`${CARD} flex flex-col gap-3 text-2`}>
				<h2 className="text-4 font-semibold">The automation that sends it</h2>
				<ol className="flex list-decimal flex-col gap-2 pl-5">
					<li>Make the fields once, on a computer with this site's code: {code("pnpm exec tsx scripts/beehiiv-fields.ts --yes")}</li>
					<li>Make a segment of people whose {code("plan_count")} is 1, 2, 3, 4 or 5. Start with one that holds only you.</li>
					<li>Make an automation that starts when someone enters that segment, and let people enter it again. Its steps:</li>
					<li>Wait until: Monday to Friday, one hour before the email should arrive.</li>
					<li>
						Webhook: method POST, type JSON, to this address, with your token in the place of {code("<BEEHIIV_WEBHOOK_TOKEN>")}. It says which day it is where you are.
						<span className="mt-1 flex flex-wrap items-center gap-2">
							<code className={`${CODE} min-w-0 break-all`}>{webhook}</code>
							<Copy text={webhook} label="Copy the address" />
						</span>
					</li>
					<li>Time delay: one hour. Reading the numbers takes a few minutes.</li>
					<li>True/false branch: custom field {code("plan_news")} is {code("yes")}. On the true side, send the email above. Someone with nothing new gets none that day.</li>
					<li>After both sides, enroll them in a second automation. It waits 12 hours and enrolls them in this one again, for the next day. Let people enter it again too.</li>
				</ol>
			</section>
		</div>
	);
}
