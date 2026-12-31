/**
 * /admin → Site AI → Campaigns that pay for clips: the list plans pick from (lib/business/campaigns.ts), to
 * look through and to take one off. In English, like the rest of the page.
 */
import { useEffect, useId, useState } from "react";
import type { CampaignList } from "@/lib/business/campaigns";
import { CARD, INPUT, LINK, MUTED, SECONDARY } from "@/src/screens/install-setup";

async function ask(search: string, change?: { id: string; hidden: boolean }): Promise<CampaignList> {
	const url = "/api/site/campaigns";
	const res = await fetch(change ? url : `${url}?${new URLSearchParams({ search })}`, {
		method: change ? "PATCH" : "GET",
		credentials: "same-origin",
		cache: "no-store",
		...(change ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...change, search }) } : {}),
	});
	const got = (await res.json().catch(() => ({}))) as CampaignList & { error?: string };
	if (!res.ok || !Array.isArray(got.campaigns)) throw new Error(got.error ?? `The site answered ${res.status}.`);
	return got;
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en", { dateStyle: "medium" });

export function CampaignsCard() {
	const id = useId();
	const [state, setState] = useState<CampaignList | null>(null);
	const [typed, setTyped] = useState("");
	/** What the list on the page was searched for. */
	const [search, setSearch] = useState("");
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");

	async function run(words: string, change?: { id: string; hidden: boolean }) {
		setBusy(true);
		setProblem("");
		try {
			setState(await ask(words, change));
			setSearch(words);
		} catch (e) {
			setProblem(e instanceof Error ? e.message : "That did not work.");
		} finally {
			setBusy(false);
		}
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when the page opens
	useEffect(() => void run(""), []);

	return (
		<section className={`${CARD} flex flex-col gap-3`}>
			<h2 className="text-4 font-semibold">Campaigns that pay for clips</h2>
			<p className={MUTED}>A plan shows the ones that suit the business it is for, and says nothing of campaigns when none does. One that was not read again for 60 days is not shown anymore.</p>
			{state ? (
				state.total ? (
					<>
						<p className="text-2">
							{state.open.toLocaleString("en")} of {state.total.toLocaleString("en")} can be posted for now.{state.readAt ? ` Last read on ${day(state.readAt)}.` : ""}
						</p>
						<form
							className="flex flex-wrap items-end gap-2"
							onSubmit={(e) => {
								e.preventDefault();
								void run(typed.trim());
							}}
						>
							<label htmlFor={`${id}-search`} className="flex min-w-0 flex-1 flex-col gap-1 text-2 font-medium">
								Search the list
								<input id={`${id}-search`} type="search" className={INPUT} value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} />
							</label>
							<button type="submit" className={SECONDARY} disabled={busy}>
								Search
							</button>
						</form>
						<h3 className="text-2 font-medium">{search ? `Newest matches for “${search}”` : "Taken off by you"}</h3>
						{state.campaigns.length ? (
							<ul className="flex flex-col gap-1">
								{state.campaigns.map((c) => (
									<li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2">
										<a className={LINK} href={c.url} target="_blank" rel="noopener noreferrer">
											{c.title}
										</a>
										<span className={MUTED}>{[c.brand, c.hidden ? "taken off" : c.open ? "" : "ended"].filter(Boolean).join(" · ")}</span>
										<button type="button" className={SECONDARY} disabled={busy} aria-label={`${c.hidden ? "Put back" : "Take off"} ${c.title}`} onClick={() => void run(search, { id: c.id, hidden: !c.hidden })}>
											{c.hidden ? "Put back" : "Take off"}
										</button>
									</li>
								))}
							</ul>
						) : (
							<p className="text-2">None.</p>
						)}
					</>
				) : (
					<p className="text-2">The list is empty, so no plan shows campaigns. It is filled from a file, with scripts/campaigns.ts.</p>
				)
			) : null}
			{problem ? (
				<p role="alert" className="text-2 text-red-11">
					{problem}
				</p>
			) : null}
		</section>
	);
}
