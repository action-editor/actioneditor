/**
 * /admin → Access: what
 * this site sells to open its locked training and community, and access the
 * owner gives by hand. In English, like the Training and Community panels.
 *
 * A product is sold through this site's own checkout (the payment keys on
 * Payments & email), so the money goes to the site owner.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ThankYou } from "@/lib/access/admin";
import type { ClaimSettings } from "@/lib/access/claim-rules";
import { AFTER_MAX, type AfterPurchase, suggestLinkName, toggleUnlock } from "@/lib/access/types";
import { emailPage } from "@/lib/business/plan-email";
import { filledPurchaseEmail, purchaseValues } from "@/lib/payments/purchase-email";
import { type Claiming, ClaimSetup, ClaimsInbox } from "@/src/screens/admin-claims";
import { AddRow, DeleteButton, Mover, move } from "@/src/screens/admin-training";
import { Copy } from "@/src/screens/admin-webhooks";
import { CARD, INPUT, MUTED, SECONDARY } from "@/src/screens/install-setup";

interface AdminProduct {
	id: string;
	productId: string;
	name: string;
	summary: string;
	amount: string;
	billing: "one_time" | "monthly";
	/** Paid once with the first month; "0.00": none. */
	setup_fee: string;
	unlocks: string[];
	on_sale: boolean;
	/** Shown at the foot of the plans the site's owner makes. */
	on_client_plans: boolean;
	holders: number;
	sold: number;
	/** Cloud credits each purchase adds (a credit pack); 0 otherwise. */
	cloud_credits: number;
	/** Dollars of search storage each purchase adds: to the buyer's own account, and to their hosted search store. */
	store_dollars: number;
	store_site_dollars: number;
	/** Its checkout link's readable name; null: the link uses the id. */
	link_name: string | null;
	/** Its checkout page on this site: /buy/<link name or id>. */
	path: string;
	/** What its buyers are told and given after they pay. */
	after_purchase: AfterPurchase;
	/** How someone who bought it elsewhere claims it, and the page where they do. */
	claim: ClaimSettings;
	claim_path: string;
}

interface Grant {
	id: string;
	product_id: string;
	note: string;
	created_at: string;
	name: string | null;
	email: string | null;
}

interface Item {
	id: string;
	title: string;
}

interface Loaded {
	products: AdminProduct[];
	grants: Grant[];
	courses: Item[];
	boards: Item[];
	methods: { id: string; label: string }[];
	/** Proofs of purchase and codes; null until the database has their tables. */
	claiming: Claiming | null;
	thanks: ThankYou;
	tablesMissing?: boolean;
}

async function post(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch("/api/access/admin", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action, ...body }),
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `Not saved (${res.status}).`);
	return data;
}

function price(p: Pick<AdminProduct, "amount" | "billing" | "setup_fee">): string {
	return `$${p.amount}${p.billing === "monthly" ? " a month" : " once"}${Number(p.setup_fee) > 0 ? ` + $${p.setup_fee} setup` : ""}`;
}

export function AccessSection() {
	const [data, setData] = useState<Loaded | null>(null);
	const [productId, setProductId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const reload = useCallback(async () => {
		const res = await fetch("/api/access/admin", { credentials: "same-origin" });
		const body = (await res.json().catch(() => ({}))) as Loaded & { error?: string };
		if (!res.ok) {
			setError(body.error ?? `Access products could not be read (${res.status}).`);
			return;
		}
		setData(body);
		setError(null);
	}, []);

	useEffect(() => {
		void reload();
	}, [reload]);

	const run = useCallback(
		async (action: string, body: Record<string, unknown>) => {
			try {
				const out = await post(action, body);
				await reload();
				return out;
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
				await reload();
				return null;
			}
		},
		[reload],
	);

	if (!data) return error ? <p className="mt-6 text-2 text-red-11">{error}</p> : <p className={`mt-6 ${MUTED}`}>Loading…</p>;
	if (data.tablesMissing) {
		return (
			<p className={`mt-6 ${CARD} ${MUTED}`}>
				Access products need a database update first: Database → Check database → Update database.
			</p>
		);
	}
	const product = data.products.find((p) => p.id === productId) ?? null;
	const productName = (id: string) => data.products.find((p) => p.id === id)?.name ?? "a deleted product";

	return (
		<section className="mt-6 flex flex-col gap-4" aria-labelledby="admin-access">
			<div>
				<h2 id="admin-access" className="text-4 font-semibold">
					Access
				</h2>
				<p className={`mt-1 ${MUTED}`}>
					What this site sells to open its locked lessons and boards: any courses and boards you pick, all training, all community, or
					everything, paid once or monthly. A product on sale shows as an Unlock button on what it opens, and the money goes to
					this site's own payment account. A refund, a chargeback or a lapsed subscription ends the access by itself; a cancelled
					subscription keeps it to the end of the month paid for.
				</p>
			</div>
			{data.methods.length === 0 ? (
				<p role="status" className={`${CARD} text-2 text-amber-11`}>
					No payment method is set up, so nothing can be bought yet. Add Stripe or PayPal keys under Payments &amp; email.
				</p>
			) : (
				<p className={MUTED}>
					Buyers pay with: {data.methods.map((m) => m.label).join(", ")}. Monthly products are sold by card (Stripe) only for now.
				</p>
			)}
			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}

			{data.claiming ? <ClaimsInbox claiming={data.claiming} productName={productName} run={run} /> : null}

			<div className="grid gap-4 md:grid-cols-[16rem_1fr]">
				<div className={`${CARD} flex flex-col gap-2 self-start`}>
					<h3 className="text-3 font-semibold">Products</h3>
					<ol className="flex flex-col gap-1">
						{data.products.map((p, i) => (
							<li key={p.id} className="flex items-center gap-1">
								<button
									type="button"
									onClick={() => setProductId(p.id)}
									aria-current={p.id === productId ? "true" : undefined}
									className={`flex-1 min-w-0 truncate rounded-md px-2 py-1 text-left text-2 ${
										p.id === productId ? "bg-gray-a4 font-medium text-gray-12" : "text-gray-11 hover:bg-gray-a3"
									}`}
								>
									{p.name} · {price(p)}
									{p.cloud_credits > 0 ? ` · ${p.cloud_credits} credits` : ""}
									{p.store_dollars + p.store_site_dollars > 0 ? ` · $${(p.store_dollars + p.store_site_dollars).toFixed(2)} search storage` : ""}
									{p.on_sale ? "" : " · not on sale"}
								</button>
								<Mover
									onMove={(index, by) => {
										const next = move(data.products, index, by);
										if (next) void run("reorderProducts", { ids: next.map((x) => x.id) });
									}}
									index={i}
									count={data.products.length}
									name={p.name}
								/>
							</li>
						))}
					</ol>
					<AddRow
						label="New product name"
						onAdd={async (name) => {
							const out = await run("createProduct", { name, amount: "97" });
							if (out && typeof out.id === "string") setProductId(out.id);
						}}
					/>
				</div>
				<div className="flex flex-col gap-4 min-w-0">
					{product ? (
						<ProductEditor
							key={product.id}
							product={product}
							courses={data.courses}
							boards={data.boards}
							claiming={data.claiming}
							thanks={data.thanks}
							run={run}
							onSave={(patch) => run("updateProduct", { id: product.id, ...patch })}
							onDelete={async () => {
								if (await run("deleteProduct", { id: product.id })) setProductId(null);
							}}
						/>
					) : (
						<p className={`${CARD} ${MUTED}`}>
							Choose a product, or add one. A new product is $97 once, unlocks everything and is not on sale until you say so.
						</p>
					)}
				</div>
			</div>

			<ThankYouSetup thanks={data.thanks} />

			<GiveAccess products={data.products} onGive={(body) => run("grant", body)} />

			<div className={`${CARD} flex flex-col gap-3`}>
				<h3 className="text-3 font-semibold">Given by hand or by a claim ({data.grants.length})</h3>
				{data.grants.length === 0 ? <p className={MUTED}>Nobody yet.</p> : null}
				<ul className="flex flex-col gap-2">
					{data.grants.map((g) => (
						<li key={g.id} className="flex flex-wrap items-center gap-2 text-2">
							<span className="flex-1">
								<strong>{g.name || g.email || "An account"}</strong>
								{g.name && g.email ? ` (${g.email})` : ""} · {productName(g.product_id)}
								{g.note ? ` · ${g.note}` : ""}
							</span>
							<button type="button" className={SECONDARY} onClick={() => void run("revokeGrant", { id: g.id })}>
								Take back
							</button>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}

function ProductEditor({
	product,
	courses,
	boards,
	claiming,
	thanks,
	run,
	onSave,
	onDelete,
}: {
	product: AdminProduct;
	courses: Item[];
	boards: Item[];
	claiming: Claiming | null;
	thanks: ThankYou;
	run: (action: string, body: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
	onSave: (patch: Record<string, unknown>) => Promise<unknown>;
	onDelete: () => void;
}) {
	const [name, setName] = useState(product.name);
	const [summary, setSummary] = useState(product.summary);
	const [amount, setAmount] = useState(product.amount);
	const [setupFee, setSetupFee] = useState(product.setup_fee);
	const [credits, setCredits] = useState(String(product.cloud_credits ?? 0));
	const [storage, setStorage] = useState(String(product.store_dollars ?? 0));
	const [siteStorage, setSiteStorage] = useState(String(product.store_site_dollars ?? 0));
	// A product that adds credits or search storage, or is sold with client plans, may unlock nothing.
	const adds = product.on_client_plans || product.cloud_credits > 0 || product.store_dollars + product.store_site_dollars > 0;
	const base = useId();
	// Ticks show at once and save in order, each with the whole list, so quick ticks never undo one another.
	const [unlocks, setUnlocks] = useState(product.unlocks);
	const saved = useRef(product.unlocks);
	const latest = useRef(product.unlocks);
	const saving = useRef<Promise<unknown>>(Promise.resolve());
	const has = (u: string) => unlocks.includes(u);
	const nothingPicked = unlocks.length === 0 && !adds;
	const toggle = (u: string, on: boolean) => {
		const next = toggleUnlock(latest.current, u, on);
		latest.current = next;
		setUnlocks(next);
		// Nothing ticked is not a product; wait for the next tick rather than refuse this one.
		if (next.length === 0 && !adds) return;
		saving.current = saving.current.then(async () => {
			if (await onSave({ unlocks: next })) saved.current = next;
			else if (latest.current === next) {
				latest.current = saved.current;
				setUnlocks(saved.current);
			}
		});
	};
	const box = (unlock: string, label: string) => (
		<label key={unlock} className="flex items-center gap-2 text-2">
			<input type="checkbox" checked={has(unlock)} onChange={(e) => toggle(unlock, e.target.checked)} />
			{label}
		</label>
	);
	return (
		<div className={`${CARD} flex flex-col gap-3`}>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-n`} className="text-2 font-medium">
					Name
				</label>
				<input
					id={`${base}-n`}
					className={INPUT}
					value={name}
					maxLength={80}
					onChange={(e) => setName(e.target.value)}
					onBlur={() => name.trim() && name !== product.name && void onSave({ name })}
				/>
			</div>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-s`} className="text-2 font-medium">
					What the buyer gets (shown with the Unlock button)
				</label>
				<textarea
					id={`${base}-s`}
					className={INPUT}
					rows={2}
					value={summary}
					maxLength={400}
					onChange={(e) => setSummary(e.target.value)}
					onBlur={() => summary !== product.summary && void onSave({ summary })}
				/>
			</div>
			<div className="flex flex-wrap items-end gap-4">
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-p`} className="text-2 font-medium">
						Price (USD)
					</label>
					<input
						id={`${base}-p`}
						className={`${INPUT} w-32`}
						inputMode="decimal"
						value={amount}
						onChange={(e) => setAmount(e.target.value)}
						onBlur={() => amount !== product.amount && void onSave({ amount })}
					/>
				</div>
				<fieldset className="flex flex-col gap-1">
					<legend className="mb-1 text-2 font-medium">Billing</legend>
					<div className="flex gap-4">
						<label className="flex items-center gap-2 text-2">
							<input
								type="radio"
								name={`${base}-b`}
								checked={product.billing === "one_time"}
								onChange={() => void onSave({ billing: "one_time" })}
							/>
							Once, for life
						</label>
						<label className="flex items-center gap-2 text-2">
							<input type="radio" name={`${base}-b`} checked={product.billing === "monthly"} onChange={() => void onSave({ billing: "monthly" })} />
							Monthly
						</label>
					</div>
				</fieldset>
			</div>
			{product.billing === "monthly" && product.on_client_plans && (
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-f`} className="text-2 font-medium">
						Setup fee, paid once with the first month (USD)
					</label>
					<input
						id={`${base}-f`}
						className={`${INPUT} w-32`}
						inputMode="decimal"
						value={setupFee}
						data-testid="access-setup-fee"
						onChange={(e) => setSetupFee(e.target.value)}
						onBlur={() => Number(setupFee.trim() || 0) !== Number(product.setup_fee) && void onSave({ setup_fee: setupFee.trim() || "0" })}
					/>
					<p className={MUTED}>0: none. A product with a setup fee is sold through PayPal only.</p>
				</div>
			)}
			<p className={MUTED}>A new price is what new buyers pay. Running subscriptions keep the price they started at.</p>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-c`} className="text-2 font-medium">
					Cloud credits each purchase adds (a credit pack)
				</label>
				<input
					id={`${base}-c`}
					className={`${INPUT} w-32`}
					inputMode="numeric"
					value={credits}
					data-testid="access-cloud-credits"
					onChange={(e) => setCredits(e.target.value)}
					onBlur={() => credits.trim() !== String(product.cloud_credits ?? 0) && void onSave({ cloud_credits: credits.trim() || "0" })}
				/>
				<p className={MUTED}>
					0: not a credit pack. Each credit runs one cloud task the buyer's plan does not cover (an AI image or video, a
					transcription, a vision index, an AI Director video); bought credits never expire and are spent after the month's free
					ones. A pack is paid once and may unlock nothing else: untick everything below. While a pack is on sale, this site
					counts as selling cloud processing, so Cloud GPU and Cloud show to everyone where the backend runs that work. Once
					someone has bought a pack its credits stay: make a new pack to change them.
				</p>
			</div>
			<div className="flex flex-col gap-1">
				<label className="text-2 font-medium" htmlFor={`${base}-s`}>
					Search storage each purchase adds to the buyer's account ($)
				</label>
				<input
					id={`${base}-s`}
					className={`${INPUT} w-32`}
					inputMode="decimal"
					value={storage}
					data-testid="access-store-dollars"
					onChange={(e) => setStorage(e.target.value)}
					onBlur={() => Number(storage.trim() || 0) !== Number(product.store_dollars ?? 0) && void onSave({ store_dollars: storage.trim() || "0" })}
				/>
				<p className={MUTED}>
					0: adds none. Used where this site passes its search store's cost on to its users (Search store → Who pays): the
					amount goes on the buyer's search storage balance, which pays for indexing, keeping and searching their files past
					the free allowance. Set the price above it for your margin, or below it for a bonus.
				</p>
			</div>
			<div className="flex flex-col gap-1">
				<label className="text-2 font-medium" htmlFor={`${base}-h`}>
					Search storage each purchase adds to the buyer's own site ($)
				</label>
				<input
					id={`${base}-h`}
					className={`${INPUT} w-32`}
					inputMode="decimal"
					value={siteStorage}
					data-testid="access-store-site-dollars"
					onChange={(e) => setSiteStorage(e.target.value)}
					onBlur={() => Number(siteStorage.trim() || 0) !== Number(product.store_site_dollars ?? 0) && void onSave({ store_site_dollars: siteStorage.trim() || "0" })}
				/>
				<p className={MUTED}>
					0: adds none. Used where this site hosts the search store for other sites (Search store → Other sites): the amount
					goes on the prepaid balance of the buyer's hosted search store. Both kinds are paid once, can be bought again, and
					stay as they are once someone has bought the product.
				</p>
			</div>
			<fieldset className="flex flex-col gap-1">
				<legend className="mb-1 text-2 font-medium">Unlocks</legend>
				<p className={MUTED}>
					Tick as many as you like. Everything and the two All choices include what you add later; ticking single courses or boards
					replaces them.
				</p>
				{box("everything", "Everything: all training and all community")}
				<fieldset className="mt-2 flex flex-col gap-1">
					<legend className="mb-1 text-2 font-medium">Training</legend>
					{box("training:all", "All training")}
					{courses.map((c) => box(`course:${c.id}`, c.title))}
					{courses.length === 0 ? <p className={MUTED}>No courses yet. Add them under Training and they show here to tick.</p> : null}
				</fieldset>
				<fieldset className="mt-2 flex flex-col gap-1">
					<legend className="mb-1 text-2 font-medium">Community</legend>
					{box("community:all", "All community")}
					{boards.map((b) => box(`board:${b.id}`, b.title))}
					{boards.length === 0 ? <p className={MUTED}>No boards yet. Add them under Community and they show here to tick.</p> : null}
				</fieldset>
				<p role="status" className="text-2 text-amber-11">
					{nothingPicked ? "Tick at least one. Until then this product keeps what it unlocked before." : ""}
				</p>
			</fieldset>
			<CheckoutLink key={product.path} product={product} onSave={onSave} />
			<AfterTheyBuy product={product} thanks={thanks} onSave={onSave} />
			<ClaimSetup
				product={product}
				batches={claiming?.batches.filter((b) => b.product_id === product.id) ?? null}
				run={run}
				onSave={onSave}
			/>
			<p className={MUTED}>
				{product.holders} {product.holders === 1 ? "person holds" : "people hold"} it now · {product.sold}{" "}
				{product.sold === 1 ? "purchase" : "purchases"} in all
			</p>
			<div className="flex flex-wrap items-center gap-3">
				<label className="flex items-center gap-2 text-2">
					<input type="checkbox" checked={product.on_sale} onChange={(e) => void onSave({ on_sale: e.target.checked })} />
					On sale
				</label>
				<label className="flex items-center gap-2 text-2">
					<input type="checkbox" checked={product.on_client_plans} onChange={(e) => void onSave({ on_client_plans: e.target.checked })} />
					Show on client plans
				</label>
				<span className="flex-1" />
				{product.sold === 0 ? <DeleteButton what="this product" onDelete={onDelete} /> : null}
			</div>
		</div>
	);
}

/** The product's checkout page, to link from anywhere, and its readable name. */
function CheckoutLink({ product, onSave }: { product: AdminProduct; onSave: (patch: Record<string, unknown>) => Promise<unknown> }) {
	const [name, setName] = useState(product.link_name ?? "");
	const [copied, setCopied] = useState(false);
	const base = useId();
	const url = `${window.location.origin}${product.path}`;
	const suggestion = suggestLinkName(product.name);
	const changed = name.trim().toLowerCase() !== (product.link_name ?? "");
	return (
		<fieldset className="flex flex-col gap-2">
			<legend className="mb-1 text-2 font-medium">Checkout link</legend>
			<p className={MUTED}>
				Put this link in a social post, an email or another site's checkout page. It opens a page that sells this product; a new
				buyer makes an account on the way, and what they bought opens at once.
				{product.on_sale ? "" : " It says the product isn't on sale until you tick On sale."}
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<input readOnly aria-label="Checkout link" className={`${INPUT} min-w-0 flex-1`} value={url} onFocus={(e) => e.currentTarget.select()} />
				<button
					type="button"
					className={SECONDARY}
					onClick={() =>
						void navigator.clipboard.writeText(url).then(
							() => {
								setCopied(true);
								window.setTimeout(() => setCopied(false), 2000);
							},
							() => {},
						)
					}
				>
					{copied ? "Copied" : "Copy"}
				</button>
				<a href={product.path} target="_blank" rel="noreferrer" className={SECONDARY}>
					Open
				</a>
			</div>
			<form
				className="flex flex-wrap items-end gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					void onSave({ link_name: name });
				}}
			>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-l`} className="text-2 font-medium">
						Link name (optional)
					</label>
					<input
						id={`${base}-l`}
						className={`${INPUT} w-64`}
						value={name}
						maxLength={60}
						placeholder={suggestion}
						onChange={(e) => setName(e.target.value)}
					/>
				</div>
				<button type="submit" className={SECONDARY} disabled={!changed}>
					Save
				</button>
				{!name && suggestion && !product.link_name ? (
					<button type="button" className={SECONDARY} onClick={() => setName(suggestion)}>
						Use {suggestion}
					</button>
				) : null}
			</form>
			<p className={MUTED}>
				Changing the name breaks links already shared with the old one. The link with the product's id always works:{" "}
				<span className="break-all">{`${window.location.origin}/buy/${product.id}`}</span>
			</p>
			<p className={MUTED}>
				Affiliates get this link with their own code on it (?ref=their-code) under Settings → Earnings, for products paid once.
			</p>
		</fieldset>
	);
}

/** What a buyer is told and given once they paid, and the email that says it. */
function AfterTheyBuy({ product, thanks, onSave }: { product: AdminProduct; thanks: ThankYou; onSave: (patch: Record<string, unknown>) => Promise<unknown> }) {
	const [after, setAfter] = useState(product.after_purchase);
	const base = useId();
	const changed = (Object.keys(AFTER_MAX) as Array<keyof AfterPurchase>).some((k) => after[k].trim() !== product.after_purchase[k]);
	const field = (key: keyof AfterPurchase) => ({ id: `${base}-${key}`, value: after[key], maxLength: AFTER_MAX[key], onChange: (e: { target: { value: string } }) => setAfter((was) => ({ ...was, [key]: e.target.value })) });
	const email = filledPurchaseEmail(thanks.email, purchaseValues(product.name || "Your product", after, `${window.location.origin}/app`), thanks);
	return (
		<form
			className="flex flex-col gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				void onSave({ after_purchase: after });
			}}
		>
			<fieldset className="flex flex-col gap-2">
				<legend className="mb-1 text-2 font-medium">After they buy</legend>
				<p className={MUTED}>Every buyer gets one thank-you email. Say here what to do next, with a link if there is one, such as the page to book a call. Only buyers see it, in that email and on the checkout page.</p>
				<label htmlFor={`${base}-text`} className="text-2 font-medium">
					What to do next
				</label>
				<textarea className={INPUT} rows={3} {...field("text")} />
				<label htmlFor={`${base}-link`} className="text-2 font-medium">
					Link (optional)
				</label>
				<input className={INPUT} type="url" pattern="https://.*" title="A whole address that starts with https://" placeholder="https://…" {...field("link")} />
				<label htmlFor={`${base}-label`} className="text-2 font-medium">
					Words on its button
				</label>
				<input className={`${INPUT} max-w-64`} placeholder="Open it" {...field("label")} />
				<button type="submit" className={`${SECONDARY} self-start`} disabled={!changed}>
					Save
				</button>
			</fieldset>
			<details>
				<summary className="cursor-pointer text-2 font-medium">See the email</summary>
				<p className="mt-2 break-words text-2">
					<span className="text-gray-11">Subject:</span> {email.subject}
				</p>
				<iframe title="Preview of the thank-you email" sandbox="allow-popups" srcDoc={emailPage(email.html)} className="mt-2 h-[32rem] w-full rounded-md border border-gray-a5 bg-white" />
			</details>
		</form>
	);
}

/** Who sends the thank-you, and what to paste for the newsletter to do it. */
function ThankYouSetup({ thanks: { email, automation } }: { thanks: ThankYou }) {
	return (
		<div className={`${CARD} flex flex-col gap-3 text-2`} data-testid="access-thanks">
			<h3 className="text-3 font-semibold">The thank-you email</h3>
			<p>
				{automation
					? "BeeHiiv sends it, with the automation named under Site → Newsletter. While that automation is not live, or for a buyer who had left the newsletter, this site sends the same email itself."
					: "This site sends it itself. BeeHiiv can send it instead, with an automation of yours: then you see there who got it, opened it and clicked."}
			</p>
			<p className={MUTED}>Buyers are put on the newsletter, and the checkout says so before they pay. Someone who had left the newsletter stays off it.</p>
			<details>
				<summary className="cursor-pointer font-medium">Set it up in BeeHiiv</summary>
				<ol className="mt-2 flex list-decimal flex-col gap-2 pl-5">
					<li>Make its fields once, on a computer with this site's code: pnpm exec tsx scripts/beehiiv-fields.ts --yes</li>
					<li>Make an automation with the trigger “Added by API”, and let people enter it again: somebody may buy twice.</li>
					<li>
						<span className="flex flex-wrap items-center gap-2">
							Add one email with a custom HTML block. <Copy text={email.subject} label="Copy the subject" /> <Copy text={email.preview} label="Copy the preview text" /> <Copy text={email.html} label="Copy the HTML" />
						</span>
					</li>
					<li>Publish the automation, then put its id (aut_…) under Site → Newsletter.</li>
				</ol>
			</details>
		</div>
	);
}

function GiveAccess({ products, onGive }: { products: AdminProduct[]; onGive: (body: Record<string, unknown>) => Promise<unknown> }) {
	const [email, setEmail] = useState("");
	const [product, setProduct] = useState("");
	const [note, setNote] = useState("");
	const base = useId();
	if (products.length === 0) return null;
	const chosen = product || products[0].id;
	return (
		<form
			className={`${CARD} flex flex-col gap-3`}
			onSubmit={async (e) => {
				e.preventDefault();
				if (await onGive({ email, product_id: chosen, note })) {
					setEmail("");
					setNote("");
				}
			}}
		>
			<h3 className="text-3 font-semibold">Give access</h3>
			<p className={MUTED}>Without a payment: to a partner, a tester, or someone who paid elsewhere. They need an account on this site.</p>
			<div className="flex flex-wrap items-end gap-2">
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-e`} className="text-2 font-medium">
						Their email
					</label>
					<input id={`${base}-e`} type="email" required className={`${INPUT} w-64`} value={email} onChange={(e) => setEmail(e.target.value)} />
				</div>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-p`} className="text-2 font-medium">
						Product
					</label>
					<select id={`${base}-p`} className={`${INPUT} w-56`} value={chosen} onChange={(e) => setProduct(e.target.value)}>
						{products.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>
				</div>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-n`} className="text-2 font-medium">
						Note (optional)
					</label>
					<input id={`${base}-n`} className={`${INPUT} w-56`} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
				</div>
				<button type="submit" className={SECONDARY} disabled={!email.trim()}>
					Give access
				</button>
			</div>
		</form>
	);
}
