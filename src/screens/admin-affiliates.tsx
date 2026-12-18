/**
 * /admin → Affiliates. In
 * English, like Access.
 *
 * This site's own program: a percent of each referred buyer's access purchase,
 * held for the refund window, then paid by the owner outside the app (PayPal)
 * and marked paid here. And, on any site but actioneditor.com's own, the
 * owner's referral code there, so a sale of Action Editor's unlock started on
 * this site earns them Action Editor's commission.
 */

import { PROJECT_HOME_HOST } from "@/lib/site/project-home";
import { useCallback, useEffect, useId, useState } from "react";
import { CARD, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

interface Totals {
	pending: number;
	payable: number;
	paid: number;
	count: number;
}

interface Affiliate {
	userId: string;
	name: string | null;
	email: string | null;
	code: string;
	payoutEmail: string | null;
	referred: number;
	totals: Totals;
}

interface Settings {
	percent: number;
	holdDays: number;
	actionEditorReferralCode: string | null;
}

interface Loaded {
	affiliates: Affiliate[];
	settings: Settings;
	tablesMissing?: boolean;
}

const money = (n: number) => `$${n.toFixed(2)}`;

async function post(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch("/api/affiliates/admin", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action, ...body }),
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `Not saved (${res.status}).`);
	return data;
}

export function AffiliatesSection() {
	const [data, setData] = useState<Loaded | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<string | null>(null);

	const reload = useCallback(async () => {
		const res = await fetch("/api/affiliates/admin", { credentials: "same-origin" });
		const body = (await res.json().catch(() => ({}))) as Loaded & { error?: string };
		if (!res.ok) {
			setError(body.error ?? `Affiliates could not be read (${res.status}).`);
			return;
		}
		setData(body);
		setError(null);
	}, []);

	useEffect(() => {
		void reload();
	}, [reload]);

	const run = useCallback(
		async (action: string, body: Record<string, unknown>, done: (out: Record<string, unknown>) => string) => {
			setStatus(null);
			try {
				const out = await post(action, body);
				setError(null);
				setStatus(done(out));
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			}
			await reload();
		},
		[reload],
	);

	if (!data) return error ? <p className="mt-6 text-2 text-red-11">{error}</p> : <p className={`mt-6 ${MUTED}`}>Loading…</p>;
	if (data.tablesMissing) {
		return (
			<p className={`mt-6 ${CARD} ${MUTED}`}>
				Affiliates need a database update first: Database → Check database → Update database.
			</p>
		);
	}

	return (
		<section className="mt-6 flex flex-col gap-4" aria-labelledby="admin-affiliates">
			<div>
				<h2 id="admin-affiliates" className="text-4 font-semibold">
					Affiliates
				</h2>
				<p className={`mt-1 ${MUTED}`}>
					Anyone signed in gets a referral link under Settings → Earnings. The first link a visitor opens is kept for 60 days.
					If they make an account in that time, their referrer is saved with it for good; someone who already had an account
					counts once they start a checkout. When they buy one of this site's access products, whoever shared the link earns a
					percent of the price. It waits for the refund window, then shows as payable here. You pay it yourself (PayPal, to the email they gave) and mark it paid. A
					refund or chargeback before then cancels it.
				</p>
			</div>
			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}
			{status && (
				<p role="status" className="text-2 text-green-11">
					{status}
				</p>
			)}
			<ProgramSettings settings={data.settings} onSave={(changes) => run("settings", changes, () => "Saved.")} />
			<AffiliateList
				affiliates={data.affiliates}
				on={data.settings.percent > 0}
				onPaid={(a, note) =>
					run("markPaid", { userId: a.userId, note }, (out) => `Marked ${money(Number(out.amount ?? 0))} paid to ${a.name ?? a.email ?? "them"}.`)
				}
			/>
			<ReferralCode
				code={data.settings.actionEditorReferralCode}
				onSave={(code) => run("settings", { actionEditorReferralCode: code }, () => (code ? "Your code is saved." : "Your code is removed."))}
			/>
		</section>
	);
}

function ProgramSettings({ settings, onSave }: { settings: Settings; onSave: (changes: Record<string, unknown>) => void }) {
	const [percent, setPercent] = useState(String(settings.percent));
	const [holdDays, setHoldDays] = useState(String(settings.holdDays));
	const percentId = useId();
	const holdId = useId();
	useEffect(() => {
		setPercent(String(settings.percent));
		setHoldDays(String(settings.holdDays));
	}, [settings.percent, settings.holdDays]);
	return (
		<form
			className={`${CARD} flex flex-col gap-3`}
			onSubmit={(e) => {
				e.preventDefault();
				onSave({ percent: Number(percent), holdDays: Number(holdDays) });
			}}
		>
			<h3 className="text-3 font-semibold">This site's program</h3>
			<p className={MUTED}>
				{settings.percent > 0
					? `On: ${settings.percent}% of each referred purchase, payable ${settings.holdDays} days after it.`
					: "Off: set a percent above 0 to start it. Sales already recorded stay."}
			</p>
			<div className="flex flex-wrap gap-4">
				<label htmlFor={percentId} className="flex flex-col gap-1 text-2">
					Commission (%)
					<input
						id={percentId}
						type="number"
						min={0}
						max={90}
						step={1}
						value={percent}
						onChange={(e) => setPercent(e.target.value)}
						className={`${INPUT} w-28`}
					/>
				</label>
				<label htmlFor={holdId} className="flex flex-col gap-1 text-2">
					Days before it can be paid
					<input
						id={holdId}
						type="number"
						min={0}
						max={365}
						step={1}
						value={holdDays}
						onChange={(e) => setHoldDays(e.target.value)}
						className={`${INPUT} w-28`}
					/>
				</label>
			</div>
			<p className={MUTED}>A new percent applies to sales from now on; each recorded sale keeps the percent it was made at.</p>
			<div>
				<button type="submit" className={PRIMARY}>
					Save
				</button>
			</div>
		</form>
	);
}

function AffiliateList({
	affiliates,
	on,
	onPaid,
}: {
	affiliates: Affiliate[];
	on: boolean;
	onPaid: (a: Affiliate, note: string) => void;
}) {
	const [paying, setPaying] = useState<string | null>(null);
	const [note, setNote] = useState("");
	const noteId = useId();
	return (
		<div className={`${CARD} flex flex-col gap-3`}>
			<h3 className="text-3 font-semibold">Affiliates</h3>
			{affiliates.length === 0 ? (
				<p className={MUTED}>{on ? "No one has referred a buyer yet." : "No referrals yet."}</p>
			) : (
				<div className="overflow-x-auto">
					<table className="w-full text-left text-2">
						<thead className="text-gray-11">
							<tr>
								<th scope="col" className="py-1 pr-3 font-medium">
									Affiliate
								</th>
								<th scope="col" className="py-1 pr-3 font-medium">
									Pay to
								</th>
								<th scope="col" className="py-1 pr-3 font-medium">
									Referred
								</th>
								<th scope="col" className="py-1 pr-3 font-medium">
									Pending
								</th>
								<th scope="col" className="py-1 pr-3 font-medium">
									Payable
								</th>
								<th scope="col" className="py-1 pr-3 font-medium">
									Paid
								</th>
								<th scope="col" className="py-1 font-medium">
									<span className="sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{affiliates.map((a) => (
								<tr key={a.userId} className="border-t border-gray-a4 align-top">
									<td className="py-2 pr-3">
										<div className="text-gray-12">{a.name ?? a.email ?? "Deleted account"}</div>
										<div className="text-gray-11">
											{a.email && a.name ? `${a.email} · ` : ""}
											{a.code ? `?ref=${a.code}` : ""}
										</div>
									</td>
									<td className="py-2 pr-3">{a.payoutEmail ?? <span className="text-amber-11">Not given</span>}</td>
									<td className="py-2 pr-3">{a.referred}</td>
									<td className="py-2 pr-3">{money(a.totals.pending)}</td>
									<td className="py-2 pr-3 font-medium">{money(a.totals.payable)}</td>
									<td className="py-2 pr-3">{money(a.totals.paid)}</td>
									<td className="py-2">
										{a.totals.payable > 0 && paying !== a.userId && (
											<button
												type="button"
												className={SECONDARY}
												onClick={() => {
													setPaying(a.userId);
													setNote("");
												}}
											>
												Mark paid…
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{paying &&
				(() => {
					const a = affiliates.find((x) => x.userId === paying);
					if (!a) return null;
					return (
						<form
							className="flex flex-col gap-2 rounded-md border border-gray-a5 p-3"
							onSubmit={(e) => {
								e.preventDefault();
								onPaid(a, note);
								setPaying(null);
							}}
						>
							<p className="text-2">
								Mark {money(a.totals.payable)} paid to {a.name ?? a.email ?? "them"}
								{a.payoutEmail ? ` (${a.payoutEmail})` : ""}. Send the money first; this only records it.
							</p>
							<label htmlFor={noteId} className="flex flex-col gap-1 text-2">
								Note (optional, for example the PayPal transaction id)
								<input id={noteId} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} className={INPUT} />
							</label>
							<div className="flex gap-2">
								<button type="submit" className={PRIMARY}>
									Mark paid
								</button>
								<button type="button" className={SECONDARY} onClick={() => setPaying(null)}>
									Cancel
								</button>
							</div>
						</form>
					);
				})()}
		</div>
	);
}

function ReferralCode({ code, onSave }: { code: string | null; onSave: (code: string | null) => void }) {
	const [value, setValue] = useState(code ?? "");
	const id = useId();
	useEffect(() => setValue(code ?? ""), [code]);
	return (
		<form
			className={`${CARD} flex flex-col gap-3`}
			onSubmit={(e) => {
				e.preventDefault();
				onSave(value.trim() || null);
			}}
		>
			<h3 className="text-3 font-semibold">Earn from Action Editor's unlock</h3>
			<p className={MUTED}>
				When someone on this site buys Action Editor's unlock from its training or community, the sale can count as your
				referral there. Sign in on {PROJECT_HOME_HOST}, open Settings → Earnings, and paste your code here. Action Editor pays you
				its commission. Not used on {PROJECT_HOME_HOST} itself.
			</p>
			<label htmlFor={id} className="flex flex-col gap-1 text-2">
				Your Action Editor referral code
				<input
					id={id}
					value={value}
					onChange={(e) => setValue(e.target.value)}
					placeholder="for example k7m2p9qa"
					maxLength={32}
					className={`${INPUT} max-w-xs`}
				/>
			</label>
			<div>
				<button type="submit" className={PRIMARY}>
					Save
				</button>
			</div>
		</form>
	);
}
