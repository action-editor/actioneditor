/**
 * /admin → Search store. In English, like Access.
 *
 * Two things an owner decides about the store that holds search records
 * (transcript text and the vectors of looks, faces, voices and cards):
 *
 *   Who pays for this site's own store: the site, or each user past a free
 *   allowance at prices the owner sets (lib/store-billing). Users add to
 *   their balance by buying a product that adds search storage (Access), by
 *   their cloud credits at a worth the owner sets, or both.
 *
 *   Whether this site hosts the store for other sites (lib/store-hosting):
 *   the prices they pay, each site's key, prepaid balance and use.
 *
 * Prices are saved one group at a time, apart from the Site tab's Save.
 */

import { useCallback, useEffect, useId, useState } from "react";
import { DEFAULT_STORE_RATES, type StoreRates } from "@/lib/store-hosting/pricing";
import { CARD, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

interface Site {
	id: string;
	name: string;
	origin: string;
	keyPrefix: string;
	balanceMicros: number;
	keptHours: number;
	measuredAt: string | null;
	revokedAt: string | null;
}

interface Month {
	month: string;
	indexedHours: number;
	keptHourMonths: number;
	searches: number;
	chargedMicros: number;
}

interface Account {
	userId: string;
	name: string | null;
	email: string | null;
	balance: number;
	keptHours: number;
	searches: number;
	charged: number;
}

interface Settings {
	storeHosting: boolean;
	storeHostingRates: Record<string, number> | null;
	storeBilling: "site" | "users";
	storeUserRates: Record<string, number> | null;
	storeCreditMicros: number;
}

const money = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
const NO_STORE: RequestInit = { credentials: "same-origin", cache: "no-store" };

async function send(url: string, method: "POST" | "PUT", body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch(url, { method, credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `Not saved (${res.status}).`);
	return data;
}

/** The prices as an owner types them: dollars, and whole numbers for what is free. */
const PRICE_FIELDS: Array<{ key: keyof StoreRates; label: string; hint: string; micros: boolean }> = [
	{ key: "indexedHourMicros", label: "Each hour of video or audio indexed ($)", hint: "Charged once, when a file is made searchable.", micros: true },
	{ key: "keptHourMonthMicros", label: "Each hour kept, per month ($)", hint: "Charged a little at a time while the records stay.", micros: true },
	{
		key: "searchPerThousandPerHourMicros",
		label: "1,000 searches, for each hour in the library ($)",
		hint: "A search costs more in a larger library: 1,000 searches of 200 hours cost 200 times this.",
		micros: true,
	},
	{ key: "searchFloorPerThousandMicros", label: "1,000 searches, at least ($)", hint: "The least 1,000 searches cost, however small the library.", micros: true },
	{ key: "freeKeptHours", label: "Hours kept free", hint: "Indexing and keeping cost nothing up to this many hours.", micros: false },
	{ key: "freeSearchesPerMonth", label: "Searches free each month", hint: "", micros: false },
];

const typed = (rates: Record<string, number> | null): Record<string, string> =>
	Object.fromEntries(
		PRICE_FIELDS.map((f) => {
			const value = rates?.[f.key] ?? DEFAULT_STORE_RATES[f.key];
			return [f.key, f.micros ? String(value / 1e6) : String(value)];
		}),
	);

/** Six prices with one Save: only what differs from the defaults is stored. */
function Prices({ saved, onSave, who }: { saved: Record<string, number> | null; onSave: (rates: Record<string, number> | null) => Promise<void>; who: string }) {
	const base = useId();
	const [draft, setDraft] = useState(() => typed(saved));
	const [status, setStatus] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => setDraft(typed(saved)), [saved]);
	const save = async () => {
		const out: Record<string, number> = {};
		for (const f of PRICE_FIELDS) {
			const n = Number(draft[f.key]);
			if (!Number.isFinite(n) || n < 0) return setStatus(`"${f.label}" needs a number, 0 or more.`);
			const value = f.micros ? Math.round(n * 1e6) : Math.round(n);
			if (value !== DEFAULT_STORE_RATES[f.key]) out[f.key] = value;
		}
		setBusy(true);
		setStatus(null);
		try {
			await onSave(Object.keys(out).length ? out : null);
			setStatus("Saved.");
		} catch (e) {
			setStatus(e instanceof Error ? e.message : "Not saved.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="flex flex-col gap-3">
			<div className="grid gap-3 sm:grid-cols-2">
				{PRICE_FIELDS.map((f) => (
					<div key={f.key} className="flex flex-col gap-1">
						<label className="text-2 font-medium" htmlFor={`${base}-${f.key}`}>
							{f.label}
						</label>
						<input
							id={`${base}-${f.key}`}
							className={`${INPUT} w-32`}
							inputMode="decimal"
							value={draft[f.key] ?? ""}
							onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
						/>
						{f.hint && <p className={MUTED}>{f.hint}</p>}
					</div>
				))}
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<button type="button" className={PRIMARY} disabled={busy} onClick={() => void save()}>
					Save prices for {who}
				</button>
				<button type="button" className={SECONDARY} disabled={busy} onClick={() => setDraft(typed(null))}>
					Fill in the standard prices
				</button>
				{status && (
					<p role="status" className={MUTED}>
						{status}
					</p>
				)}
			</div>
		</div>
	);
}

function HostedSite({ site, onChanged }: { site: Site; onChanged: () => void }) {
	const base = useId();
	const [dollars, setDollars] = useState("");
	const [note, setNote] = useState("");
	const [key, setKey] = useState<string | null>(null);
	const [months, setMonths] = useState<Month[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const act = async (body: Record<string, unknown>) => {
		setError(null);
		try {
			const data = await send(`/api/site/store-sites/${site.id}`, "POST", body);
			if (typeof data.key === "string") setKey(data.key);
			setDollars("");
			setNote("");
			onChanged();
		} catch (e) {
			setError(e instanceof Error ? e.message : "That did not work.");
		}
	};
	const showUse = async () => {
		const res = await fetch(`/api/site/store-sites/${site.id}`, NO_STORE);
		const data = (await res.json().catch(() => ({}))) as { months?: Month[] };
		setMonths(Array.isArray(data.months) ? data.months : []);
	};
	const ended = site.revokedAt !== null;
	return (
		<li className={`${CARD} flex flex-col gap-3`} data-store-site={site.id}>
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<p className="text-3 font-semibold text-gray-12">
					{site.name} {site.origin && <span className={MUTED}>· {site.origin}</span>}
				</p>
				<p className="text-2 text-gray-12">
					{ended ? "Access ended" : `Balance ${money(site.balanceMicros / 1e6)}`} · keeps {site.keptHours} h · key {site.keyPrefix}…
				</p>
			</div>
			{!ended && (
				<div className="flex flex-wrap items-end gap-2">
					<div className="flex flex-col gap-1">
						<label className="text-2 font-medium" htmlFor={`${base}-d`}>
							Add to its balance ($)
						</label>
						<input id={`${base}-d`} className={`${INPUT} w-28`} inputMode="decimal" value={dollars} onChange={(e) => setDollars(e.target.value)} />
					</div>
					<div className="flex min-w-40 flex-1 flex-col gap-1">
						<label className="text-2 font-medium" htmlFor={`${base}-n`}>
							Note
						</label>
						<input id={`${base}-n`} className={INPUT} value={note} onChange={(e) => setNote(e.target.value)} />
					</div>
					<button type="button" className={SECONDARY} disabled={!dollars.trim()} onClick={() => void act({ action: "add", dollars: Number(dollars), note })}>
						Add
					</button>
					<button type="button" className={SECONDARY} onClick={() => void act({ action: "key" })}>
						New key
					</button>
					<button type="button" className={SECONDARY} onClick={() => void act({ action: "revoke" })}>
						End access
					</button>
				</div>
			)}
			<p className={MUTED}>
				A minus amount takes away. A new key stops the old one at once. Ending access stops the site's searches and writes; its
				records are not deleted.
			</p>
			{key && (
				<label className="flex flex-col gap-1 text-2 text-gray-12">
					Its key, shown once
					<input className={`${INPUT} font-mono`} readOnly value={key} onFocus={(e) => e.target.select()} />
				</label>
			)}
			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}
			{months === null ? (
				<button type="button" className={`${LINK} self-start text-2`} onClick={() => void showUse()}>
					Show its use by month
				</button>
			) : months.length === 0 ? (
				<p className={MUTED}>No use yet.</p>
			) : (
				<table className="w-full text-left text-2">
					<thead>
						<tr className={MUTED}>
							<th className="py-1 font-medium">Month</th>
							<th className="py-1 font-medium">Hours indexed</th>
							<th className="py-1 font-medium">Hours kept</th>
							<th className="py-1 font-medium">Searches</th>
							<th className="py-1 font-medium">Charged</th>
						</tr>
					</thead>
					<tbody>
						{months.map((m) => (
							<tr key={m.month} className="border-t border-gray-a4">
								<td className="py-1">{m.month.slice(0, 7)}</td>
								<td className="py-1">{m.indexedHours}</td>
								<td className="py-1">{m.keptHourMonths}</td>
								<td className="py-1">{m.searches}</td>
								<td className="py-1">{money(m.chargedMicros / 1e6)}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</li>
	);
}

export function SearchStoreSection() {
	const base = useId();
	const [settings, setSettings] = useState<Settings | null>(null);
	const [hosted, setHosted] = useState<{ hasKey: boolean; sites: Site[] } | null>(null);
	const [users, setUsers] = useState<{ accounts: Account[]; needsUpdate?: boolean } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [credit, setCredit] = useState("");
	const [newSite, setNewSite] = useState({ name: "", origin: "" });
	const [newKey, setNewKey] = useState<string | null>(null);
	const [grant, setGrant] = useState({ email: "", dollars: "" });
	const [status, setStatus] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const [s, h, u] = await Promise.all([
				fetch("/api/site/settings", NO_STORE).then((r) => r.json()),
				fetch("/api/site/store-sites", NO_STORE).then((r) => r.json()),
				fetch("/api/site/store-users", NO_STORE).then((r) => r.json()),
			]);
			const got = (s as { settings?: Settings }).settings;
			if (!got) throw new Error("The settings could not be read.");
			setSettings(got);
			setCredit(String((got.storeCreditMicros ?? 0) / 1e6));
			setHosted({ hasKey: h.hasKey === true, sites: Array.isArray(h.sites) ? h.sites : [] });
			setUsers({ accounts: Array.isArray(u.accounts) ? u.accounts : [], needsUpdate: u.needsUpdate === true });
		} catch (e) {
			setError(e instanceof Error ? e.message : "This page could not be loaded.");
		}
	}, []);
	useEffect(() => void load(), [load]);

	/** Save some of the store's settings, and only those. */
	const save = async (changes: Partial<Settings>) => {
		setStatus(null);
		const data = await send("/api/site/settings", "PUT", changes);
		const got = (data as { settings?: Settings }).settings;
		if (got) setSettings(got);
	};
	const guarded = (work: () => Promise<unknown>) => () =>
		void work().then(
			() => setStatus("Saved."),
			(e) => setStatus(e instanceof Error ? e.message : "Not saved."),
		);

	if (error)
		return (
			<p role="alert" className="text-2 text-red-11">
				{error}
			</p>
		);
	if (!settings || !hosted || !users) return <p className={MUTED}>Loading…</p>;
	const byUsers = settings.storeBilling === "users";
	return (
		<div className="flex flex-col gap-6" data-testid="admin-search-store">
			<p className={MUTED}>
				The search store holds what makes a library searchable: transcript text and the vectors of looks, faces, voices and cards.
				It is turbopuffer, reached with this site's own key or through another site that hosts it (both on Keys → Search). With
				neither, each person's browser keeps their card vectors and the rest is searched by words.
			</p>
			{status && (
				<p role="status" className="text-2 text-gray-12">
					{status}
				</p>
			)}
			{users.needsUpdate && (
				<p role="alert" className="text-2 text-red-11">
					Counting users' search storage needs a database update first: Database → Check database → Update database.
				</p>
			)}

			<section className={`${CARD} flex flex-col gap-4`} aria-labelledby={`${base}-who`}>
				<h3 id={`${base}-who`} className="text-4 font-semibold text-gray-12">
					Who pays for this site's store
				</h3>
				<fieldset className="flex flex-col gap-2">
					<legend className="sr-only">Who pays</legend>
					<label className="flex items-start gap-2 text-3 text-gray-12">
						<input type="radio" name={`${base}-pays`} className="mt-1" checked={!byUsers} onChange={guarded(() => save({ storeBilling: "site" }))} />
						<span>
							The site pays
							<span className={`${MUTED} block`}>Nobody's use is counted.</span>
						</span>
					</label>
					<label className="flex items-start gap-2 text-3 text-gray-12">
						<input type="radio" name={`${base}-pays`} className="mt-1" checked={byUsers} onChange={guarded(() => save({ storeBilling: "users" }))} />
						<span>
							Each user pays past a free allowance
							<span className={`${MUTED} block`}>
								Every account gets the free hours and searches below. Past them, indexing, keeping and searching are taken from the
								account's search storage balance at your prices. Someone with nothing left is not stopped: their browser keeps their
								card vectors and their searches go by words, as on a site with no store.
							</span>
						</span>
					</label>
				</fieldset>
				{byUsers && (
					<>
						<div className="flex flex-col gap-2">
							<h4 className="text-3 font-semibold text-gray-12">Prices for users</h4>
							<p className={MUTED}>
								The standard prices are what Action Editor's hosted store charges a site. Set yours above what your store costs you
								for a margin.
							</p>
							<Prices saved={settings.storeUserRates} who="users" onSave={(rates) => save({ storeUserRates: rates })} />
						</div>
						<div className="flex flex-col gap-2">
							<h4 className="text-3 font-semibold text-gray-12">How users add to their balance</h4>
							<p className={MUTED}>
								Offer either or both. A product: in Access, give a product "Search storage each purchase adds to the buyer's account"
								and put it on sale; it shows in Settings → Plan. Cloud credits: set what one bought credit is worth here, and a credit
								is drawn each time a balance runs out.
							</p>
							<div className="flex flex-wrap items-end gap-2">
								<div className="flex flex-col gap-1">
									<label className="text-2 font-medium" htmlFor={`${base}-credit`}>
										One cloud credit adds ($)
									</label>
									<input id={`${base}-credit`} className={`${INPUT} w-28`} inputMode="decimal" value={credit} onChange={(e) => setCredit(e.target.value)} />
								</div>
								<button
									type="button"
									className={SECONDARY}
									onClick={guarded(async () => {
										const n = Number(credit);
										if (!Number.isFinite(n) || n < 0) throw new Error("A cloud credit's worth is a number, 0 or more.");
										await save({ storeCreditMicros: Math.round(n * 1e6) });
									})}
								>
									Save
								</button>
							</div>
							<p className={MUTED}>0: credits are not taken for search storage. Only bought credits are drawn, never the month's free ones.</p>
						</div>
						<div className="flex flex-col gap-2">
							<h4 className="text-3 font-semibold text-gray-12">Accounts</h4>
							<div className="flex flex-wrap items-end gap-2">
								<div className="flex min-w-48 flex-1 flex-col gap-1">
									<label className="text-2 font-medium" htmlFor={`${base}-ge`}>
										Give search storage to (email)
									</label>
									<input id={`${base}-ge`} className={INPUT} type="email" value={grant.email} onChange={(e) => setGrant({ ...grant, email: e.target.value })} />
								</div>
								<div className="flex flex-col gap-1">
									<label className="text-2 font-medium" htmlFor={`${base}-gd`}>
										Amount ($)
									</label>
									<input id={`${base}-gd`} className={`${INPUT} w-28`} inputMode="decimal" value={grant.dollars} onChange={(e) => setGrant({ ...grant, dollars: e.target.value })} />
								</div>
								<button
									type="button"
									className={SECONDARY}
									disabled={!grant.email.trim() || !grant.dollars.trim()}
									onClick={guarded(async () => {
										await send("/api/site/store-users", "POST", { email: grant.email, dollars: Number(grant.dollars) });
										setGrant({ email: "", dollars: "" });
										await load();
									})}
								>
									Give
								</button>
							</div>
							{users.accounts.length === 0 ? (
								<p className={MUTED}>No account has used the store since counting began.</p>
							) : (
								<table className="w-full text-left text-2">
									<thead>
										<tr className={MUTED}>
											<th className="py-1 font-medium">Account</th>
											<th className="py-1 font-medium">Balance</th>
											<th className="py-1 font-medium">Hours kept</th>
											<th className="py-1 font-medium">Searches this month</th>
											<th className="py-1 font-medium">Charged this month</th>
										</tr>
									</thead>
									<tbody>
										{users.accounts.map((a) => (
											<tr key={a.userId} className="border-t border-gray-a4">
												<td className="py-1">{a.email ?? a.name ?? a.userId}</td>
												<td className="py-1">{money(a.balance)}</td>
												<td className="py-1">{a.keptHours}</td>
												<td className="py-1">{a.searches}</td>
												<td className="py-1">{money(a.charged)}</td>
											</tr>
										))}
									</tbody>
								</table>
							)}
						</div>
					</>
				)}
			</section>

			<section className={`${CARD} flex flex-col gap-4`} aria-labelledby={`${base}-other`}>
				<h3 id={`${base}-other`} className="text-4 font-semibold text-gray-12">
					Other sites
				</h3>
				<label className="flex items-center gap-2 text-3 text-gray-12">
					<input type="checkbox" checked={settings.storeHosting} onChange={(e) => guarded(() => save({ storeHosting: e.target.checked }))()} />
					Host the search store for other sites
				</label>
				<p className={MUTED}>
					Other installs of this app reach your store with a key you give them, each in its own part of it, and pay you from a
					prepaid balance: nothing is free past the allowance, and a site at zero is refused until it adds more. Its owner then
					uses their own turbopuffer key, or lets their users' browsers keep the vectors.
				</p>
				{settings.storeHosting && !hosted.hasKey && (
					<p role="alert" className="text-2 text-red-11">
						This site has no turbopuffer key of its own (Keys → Search), so it has no store to host.
					</p>
				)}
				{settings.storeHosting && (
					<>
						<div className="flex flex-col gap-2">
							<h4 className="text-3 font-semibold text-gray-12">Prices for sites</h4>
							<Prices saved={settings.storeHostingRates} who="sites" onSave={(rates) => save({ storeHostingRates: rates })} />
						</div>
						<div className="flex flex-col gap-2">
							<h4 className="text-3 font-semibold text-gray-12">How a site pays</h4>
							<p className={MUTED}>
								In Access, give a product "Search storage each purchase adds to the buyer's own site" and put it on sale. A site's
								owner signs in here, makes their key in Settings → Plan and buys it there; each payment adds to their balance once.
								You can also add to a balance by hand below.
							</p>
						</div>
						<div className="flex flex-col gap-2">
							<h4 className="text-3 font-semibold text-gray-12">Sites</h4>
							<div className="flex flex-wrap items-end gap-2">
								<div className="flex min-w-40 flex-1 flex-col gap-1">
									<label className="text-2 font-medium" htmlFor={`${base}-sn`}>
										Name
									</label>
									<input id={`${base}-sn`} className={INPUT} value={newSite.name} onChange={(e) => setNewSite({ ...newSite, name: e.target.value })} />
								</div>
								<div className="flex min-w-40 flex-1 flex-col gap-1">
									<label className="text-2 font-medium" htmlFor={`${base}-so`}>
										Its address (optional)
									</label>
									<input id={`${base}-so`} className={INPUT} placeholder="https://" value={newSite.origin} onChange={(e) => setNewSite({ ...newSite, origin: e.target.value })} />
								</div>
								<button
									type="button"
									className={SECONDARY}
									disabled={!newSite.name.trim()}
									onClick={guarded(async () => {
										const made = await send("/api/site/store-sites", "POST", newSite);
										setNewKey(typeof made.key === "string" ? made.key : null);
										setNewSite({ name: "", origin: "" });
										await load();
									})}
								>
									Add a site
								</button>
							</div>
							{newKey && (
								<label className="flex flex-col gap-1 text-2 text-gray-12">
									The new site's key, shown once. Its owner enters it on their Keys → Search.
									<input className={`${INPUT} font-mono`} readOnly value={newKey} onFocus={(e) => e.target.select()} />
								</label>
							)}
							{hosted.sites.length === 0 ? (
								<p className={MUTED}>No site uses your store yet.</p>
							) : (
								<ul className="flex flex-col gap-3">
									{hosted.sites.map((site) => (
										<HostedSite key={site.id} site={site} onChanged={() => void load()} />
									))}
								</ul>
							)}
						</div>
					</>
				)}
			</section>
		</div>
	);
}
