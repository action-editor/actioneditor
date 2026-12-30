/**
 * /admin → Site AI → Accounts to look at first: those the site's owner names for an industry and area
 * (lib/business/picked-accounts.ts). In English, like the rest of the page.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { SearchPicker } from "@/packages/actioneditor-editor/editor/SearchPicker";
import { loadBusiness, searchPlaces } from "@/lib/business/client";
import type { PickedAccounts } from "@/lib/business/picked-accounts";
import { type Option, searchKey, WORLD } from "@/lib/business/profile";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { CARD, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

type Answer = PickedAccounts & { refused?: string[]; failed?: string[]; error?: string };

async function ask(method: "GET" | "PUT" | "POST" | "DELETE", asked: Record<string, string>): Promise<Answer> {
	const url = "/api/site/picked-accounts";
	const res = await fetch(method === "GET" ? `${url}?${new URLSearchParams(asked)}` : url, {
		method,
		credentials: "same-origin",
		cache: "no-store",
		...(method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(asked) }),
	});
	const got = (await res.json().catch(() => ({}))) as Answer;
	if (!res.ok || !Array.isArray(got.accounts)) throw new Error(got.error ?? `The site answered ${res.status}.`);
	return got;
}

export function PickedAccountsCard() {
	const id = useId();
	const industries = useRef<Promise<Option[]> | null>(null);
	const [industry, setIndustry] = useState<Option[]>([]);
	const [area, setArea] = useState<Option[]>([]);
	const [state, setState] = useState<Answer | null>(null);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState<"" | "work" | "read">("");
	const [said, setSaid] = useState<{ bad: boolean; text: string } | null>(null);
	const where = industry[0] && { industry: industry[0].id, area: area[0]?.id ?? WORLD };

	const findIndustry = useCallback(async (text: string) => {
		industries.current ??= loadBusiness().then((b) => b.industries);
		const words = searchKey(text);
		return (await industries.current).filter((i) => searchKey(i.label).includes(words)).slice(0, 50);
	}, []);

	async function run(method: Parameters<typeof ask>[0], asked: Record<string, string>, say?: (got: Answer) => { bad: boolean; text: string }): Promise<Answer | null> {
		setBusy(method === "POST" ? "read" : "work");
		setSaid(null);
		try {
			const got = await ask(method, asked);
			setState(got);
			if (say) setSaid(say(got));
			return got;
		} catch (e) {
			setSaid({ bad: true, text: e instanceof Error ? e.message : "That did not work." });
			return null;
		} finally {
			setBusy("");
		}
	}
	const key = where ? `${where.industry} ${where.area}` : "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the industry or the area is another one
	useEffect(() => {
		setState(null);
		setSaid(null);
		if (where) void run("GET", where);
	}, [key]);

	return (
		<section className={`${CARD} flex flex-col gap-3`}>
			<h2 className="text-4 font-semibold">Accounts to look at first</h2>
			<p className={MUTED}>Social media accounts you know are worth learning from. Every plan and every set of Content Ideas in that industry and area looks at these before any it finds itself. Everyone in the industry can see them.</p>
			<div className="openreel-editor flex flex-col gap-3">
				<SearchPicker label="Industry" placeholder="Type to search" value={industry} onChange={setIndustry} search={findIndustry} max={1} disabled={busy !== ""} />
				<SearchPicker label="City, state or country (empty: anywhere)" placeholder="Type to search" value={area} onChange={setArea} search={searchPlaces} max={1} disabled={busy !== ""} />
			</div>
			{where && state ? (
				<>
					{state.accounts.length ? (
						<ul className="flex flex-col gap-1" aria-label="Accounts looked at first">
							{state.accounts.map((a) => (
								<li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2">
									<a className={LINK} href={a.profileUrl} target="_blank" rel="noopener noreferrer">
										{a.name}
									</a>
									<span className={MUTED}>{[profilePlatformLabel(a.platform), a.lastPostOn && `newest post ${a.lastPostOn}`, a.usualViews !== null && `usually ${a.usualViews.toLocaleString("en")} views`].filter(Boolean).join(" · ")}</span>
									<button type="button" className={SECONDARY} disabled={busy !== ""} aria-label={`Take off ${a.name} on ${profilePlatformLabel(a.platform)}`} onClick={() => void run("DELETE", { ...where, id: a.id })}>
										Take off
									</button>
								</li>
							))}
						</ul>
					) : (
						<p className="text-2">None yet.</p>
					)}
					<form
						className="flex flex-col gap-2"
						onSubmit={async (e) => {
							e.preventDefault();
							// What could not be read stays in the field, to put right.
							const got = await run("PUT", { ...where, typed }, ({ refused = [] }) => (refused.length ? { bad: true, text: "What is left in the field starts with no profile's address." } : { bad: false, text: "Added." }));
							if (got) setTyped((got.refused ?? []).join("\n"));
						}}
					>
						<label htmlFor={`${id}-typed`} className="text-2 font-medium">
							Add accounts
						</label>
						<textarea id={`${id}-typed`} aria-describedby={`${id}-how`} rows={4} spellCheck={false} className={INPUT} value={typed} disabled={busy !== ""} onChange={(e) => setTyped(e.target.value)} />
						<p id={`${id}-how`} className={MUTED}>
							One profile address on each line. After it you can add a name and what they do: https://www.youtube.com/@name | Their name | what they do
						</p>
						<button type="submit" className={`${PRIMARY} self-start`} disabled={busy !== "" || !typed.trim()}>
							Add
						</button>
					</form>
					{state.due ? (
						<div className="flex flex-col gap-2">
							<p className={MUTED}>
								{state.hasApify
									? `Reads the ten newest posts of ${state.due === 1 ? "one of them" : `${state.due} of them`} with your own Apify key, for about $${state.usd.toFixed(2)} at most, and keeps the numbers for everyone in the industry. Takes a few minutes.`
									: "To read their newest posts, add an Apify key in the editor under Settings → Keys. Without one they are read when someone in the industry who has a key makes a plan."}
							</p>
							{state.hasApify ? (
								<button type="button" className={`${SECONDARY} self-start`} disabled={busy !== ""} onClick={() => void run("POST", where, ({ failed = [] }) => (failed.length ? { bad: true, text: `Nothing came of: ${failed.join(", ")}` } : { bad: false, text: "Read." }))}>
									{busy === "read" ? "Reading…" : "Read their newest posts"}
								</button>
							) : null}
						</div>
					) : null}
				</>
			) : null}
			{said ? (
				<p role={said.bad ? "alert" : "status"} className={said.bad ? "text-2 text-red-11" : MUTED}>
					{said.text}
				</p>
			) : null}
		</section>
	);
}
