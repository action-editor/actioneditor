/**
 * /admin → Access, for products sold somewhere else too, like a book:
 * how each product is claimed,
 * its access codes, and the proofs of purchase to answer. In English, like the
 * rest of the owner's pages.
 */

import { useId, useState } from "react";
import { CODES_MAX, type ClaimKind, type ClaimMode, type ClaimSettings, type ReceiptMode } from "@/lib/access/claim-rules";
import { CARD, INPUT, MUTED, SECONDARY } from "@/src/screens/install-setup";

export interface AdminClaim {
	id: string;
	product_id: string;
	kind: ClaimKind;
	store: string;
	order_ref: string | null;
	purchased_on: string | null;
	note: string;
	status: "pending" | "approved" | "rejected";
	instant: boolean;
	reason: string;
	created_at: string;
	has_receipt: boolean;
	has_access: boolean;
	name: string | null;
	email: string | null;
}

export interface CodeBatch {
	id: string;
	product_id: string;
	label: string;
	max_uses: number | null;
	active: boolean;
	created_at: string;
	codes: number;
	uses: number;
}

export interface Claiming {
	claims: AdminClaim[];
	waiting: number;
	batches: CodeBatch[];
}

type Run = (action: string, body: Record<string, unknown>) => Promise<Record<string, unknown> | null>;

const day = (iso: string) => new Date(iso).toLocaleDateString("en", { dateStyle: "medium" });

/** How one product is claimed: its page, its proof rules and its codes. */
export function ClaimSetup({
	product,
	batches,
	run,
	onSave,
}: {
	product: { id: string; name: string; claim: ClaimSettings; claim_path: string };
	/** Null: the database has no claim tables yet. */
	batches: CodeBatch[] | null;
	run: Run;
	onSave: (patch: Record<string, unknown>) => Promise<unknown>;
}) {
	const base = useId();
	const { claim } = product;
	const [intro, setIntro] = useState(claim.intro);
	if (!batches) {
		return (
			<fieldset>
				<legend className="mb-1 text-2 font-medium">Bought elsewhere</legend>
				<p className={MUTED}>
					Access codes and proof of purchase, for something like a book, need a database update first: Database → Check database →
					Update database.
				</p>
			</fieldset>
		);
	}
	const mode = (value: ClaimMode, label: string) => (
		<label className="flex items-start gap-2 text-2">
			<input type="radio" className="mt-1" name={`${base}-m`} checked={claim.mode === value} onChange={() => void onSave({ claim_mode: value })} />
			{label}
		</label>
	);
	const kind = (value: ClaimKind, label: string) => {
		const on = claim.accepts.includes(value);
		return (
			<label className="flex items-center gap-2 text-2">
				<input
					type="checkbox"
					checked={on}
					// One kind always stays; turn proof off above to take none.
					disabled={on && claim.accepts.length === 1}
					onChange={() => void onSave({ claim_accepts: on ? claim.accepts.filter((k) => k !== value) : [...claim.accepts, value] })}
				/>
				{label}
			</label>
		);
	};
	const open = claim.mode !== "off" || batches.some((b) => b.active);
	return (
		<fieldset className="flex flex-col gap-3">
			<legend className="mb-1 text-2 font-medium">Bought elsewhere</legend>
			<p className={MUTED}>
				For people who bought this somewhere else, like a book on Amazon or in a bookstore. They sign in, then enter a code or send
				proof of purchase. It works whether or not the product is on sale here.
			</p>
			{open ? (
				<p className="text-2">
					Put this address in the book:{" "}
					<a href={product.claim_path} target="_blank" rel="noreferrer" className="break-all font-medium underline">
						{`${window.location.origin}${product.claim_path}`}
					</a>
				</p>
			) : (
				<p className={MUTED}>The page to put in the book shows here once you take proof of purchase or make a code.</p>
			)}

			<fieldset className="flex flex-col gap-1">
				<legend className="mb-1 text-2 font-medium">Proof of purchase</legend>
				{mode("off", "Not accepted")}
				{mode("instant", "Open access at once, then check. Rejecting the proof ends the access.")}
				{mode("review", "Check first. Access opens when you approve.")}
			</fieldset>
			{claim.mode !== "off" ? (
				<>
					<fieldset className="flex flex-col gap-1">
						<legend className="mb-1 text-2 font-medium">What they can send</legend>
						{kind("order", "An online order number (Amazon and other shops)")}
						{kind("store", "A store and purchase date (bookstores)")}
					</fieldset>
					<div className="flex flex-col gap-1">
						<label htmlFor={`${base}-r`} className="text-2 font-medium">
							Receipt photo or PDF
						</label>
						<select
							id={`${base}-r`}
							className={`${INPUT} w-56`}
							value={claim.receipt}
							onChange={(e) => void onSave({ claim_receipt: e.target.value as ReceiptMode })}
						>
							<option value="off">Don't ask</option>
							<option value="optional">Optional</option>
							<option value="required">Required</option>
						</select>
					</div>
				</>
			) : null}
			{open ? (
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-i`} className="text-2 font-medium">
						Instructions on the page (optional)
					</label>
					<textarea
						id={`${base}-i`}
						className={INPUT}
						rows={2}
						maxLength={1000}
						placeholder="Your code is inside the back cover."
						value={intro}
						onChange={(e) => setIntro(e.target.value)}
						onBlur={() => intro !== claim.intro && void onSave({ claim_intro: intro })}
					/>
				</div>
			) : null}
			<Codes product={product} batches={batches} run={run} />
		</fieldset>
	);
}

function Codes({ product, batches, run }: { product: { id: string; name: string; claim_path: string }; batches: CodeBatch[]; run: Run }) {
	const base = useId();
	const [shared, setShared] = useState(false);
	const [count, setCount] = useState("100");
	const [code, setCode] = useState("");
	const [uses, setUses] = useState("");
	const [label, setLabel] = useState("");
	const [busy, setBusy] = useState(false);

	const download = async (batch: CodeBatch) => {
		const out = await run("listCodes", { id: batch.id });
		if (!out || !Array.isArray(out.codes)) return;
		const link = `${window.location.origin}${product.claim_path}?code=`;
		const rows = (out.codes as { code: string; uses: number }[]).map((c) => `${c.code},${link}${c.code},${c.uses}`);
		const url = URL.createObjectURL(new Blob([["Code,Link,Times used", ...rows].join("\r\n")], { type: "text/csv" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = `codes-${product.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "product"}.csv`;
		a.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
	};

	return (
		<fieldset className="flex flex-col gap-2">
			<legend className="mb-1 text-2 font-medium">Access codes</legend>
			<p className={MUTED}>A code opens the product at once, with nothing to check.</p>
			{batches.length > 0 ? (
				<ul className="flex flex-col gap-2">
					{batches.map((b) => (
						<li key={b.id} className="flex flex-wrap items-center gap-2 text-2">
							<span className="flex-1">
								{b.label || (b.codes === 1 ? "One shared code" : "Codes")} · {b.codes} {b.codes === 1 ? "code" : "codes"}, used {b.uses}{" "}
								{b.uses === 1 ? "time" : "times"}
								{b.max_uses ? ` of ${b.max_uses * b.codes}` : ", no limit"} · made {day(b.created_at)}
								{b.active ? "" : " · off"}
							</span>
							<button type="button" className={SECONDARY} onClick={() => void download(b)}>
								Download
							</button>
							<button type="button" className={SECONDARY} onClick={() => void run("setCodesActive", { id: b.id, active: !b.active })}>
								{b.active ? "Turn off" : "Turn on"}
							</button>
						</li>
					))}
				</ul>
			) : null}
			<form
				className="flex flex-col gap-2"
				onSubmit={async (e) => {
					e.preventDefault();
					setBusy(true);
					const made = await run("createCodes", {
						product_id: product.id,
						label,
						...(shared ? { count: 1, code, max_uses: uses || null } : { count, max_uses: 1 }),
					});
					setBusy(false);
					if (made) {
						setLabel("");
						setCode("");
					}
				}}
			>
				<div className="flex flex-wrap gap-4">
					<label className="flex items-center gap-2 text-2">
						<input type="radio" name={`${base}-k`} checked={!shared} onChange={() => setShared(false)} />A different code for each copy
					</label>
					<label className="flex items-center gap-2 text-2">
						<input type="radio" name={`${base}-k`} checked={shared} onChange={() => setShared(true)} />
						One code for every copy
					</label>
				</div>
				<div className="flex flex-wrap items-end gap-2">
					{shared ? (
						<>
							<div className="flex flex-col gap-1">
								<label htmlFor={`${base}-c`} className="text-2 font-medium">
									Code (blank: make one)
								</label>
								<input id={`${base}-c`} className={`${INPUT} w-48`} maxLength={40} value={code} onChange={(e) => setCode(e.target.value)} />
							</div>
							<div className="flex flex-col gap-1">
								<label htmlFor={`${base}-u`} className="text-2 font-medium">
									Most uses (blank: no limit)
								</label>
								<input id={`${base}-u`} className={`${INPUT} w-40`} inputMode="numeric" value={uses} onChange={(e) => setUses(e.target.value)} />
							</div>
						</>
					) : (
						<div className="flex flex-col gap-1">
							<label htmlFor={`${base}-n`} className="text-2 font-medium">
								How many (up to {CODES_MAX})
							</label>
							<input id={`${base}-n`} className={`${INPUT} w-40`} inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} />
						</div>
					)}
					<div className="flex flex-col gap-1">
						<label htmlFor={`${base}-l`} className="text-2 font-medium">
							Note for you (optional)
						</label>
						<input
							id={`${base}-l`}
							className={`${INPUT} w-48`}
							maxLength={80}
							placeholder="First printing"
							value={label}
							onChange={(e) => setLabel(e.target.value)}
						/>
					</div>
					<button type="submit" className={SECONDARY} disabled={busy}>
						{shared ? "Make the code" : "Make codes"}
					</button>
				</div>
			</form>
			<p className={MUTED}>
				Anyone can pass a shared code on, so give it a limit or turn it off when it spreads. People who used a code keep their access;
				take it back under Given by hand or by a claim.
			</p>
		</fieldset>
	);
}

/** The proofs of purchase sent in: the ones to answer first, then the latest answered. */
export function ClaimsInbox({ claiming, productName, run }: { claiming: Claiming; productName: (id: string) => string; run: Run }) {
	const waiting = claiming.claims.filter((c) => c.status === "pending");
	const answered = claiming.claims.filter((c) => c.status !== "pending");
	if (claiming.claims.length === 0) return null;
	return (
		<div className={`${CARD} flex flex-col gap-3`}>
			<h3 className="text-3 font-semibold">Proof of purchase to check ({claiming.waiting})</h3>
			{waiting.length === 0 ? <p className={MUTED}>Nothing to check.</p> : null}
			<ul className="flex flex-col gap-4">
				{waiting.map((c) => (
					<Claim key={c.id} claim={c} productName={productName(c.product_id)} run={run} />
				))}
			</ul>
			{answered.length > 0 ? (
				<details>
					<summary className="cursor-pointer text-2 font-medium">Answered (latest {answered.length})</summary>
					<ul className="mt-3 flex flex-col gap-4">
						{answered.map((c) => (
							<Claim key={c.id} claim={c} productName={productName(c.product_id)} run={run} />
						))}
					</ul>
				</details>
			) : null}
		</div>
	);
}

function Claim({ claim: c, productName, run }: { claim: AdminClaim; productName: string; run: Run }) {
	const [reason, setReason] = useState("");
	const who = c.name || c.email || "An account";
	const base = useId();
	return (
		<li className="flex flex-col gap-2 border-t border-gray-a5 pt-3 text-2">
			<p>
				<strong>{who}</strong>
				{c.name && c.email ? ` (${c.email})` : ""} · {productName} · sent {day(c.created_at)}
			</p>
			<p className="break-words">
				{c.kind === "order" ? "Bought online" : "Bought in a store"}: {c.store}
				{c.order_ref ? ` · ${c.kind === "order" ? "order" : "receipt"} ${c.order_ref}` : ""}
				{c.purchased_on ? ` · on ${c.purchased_on}` : ""}
			</p>
			{c.note ? <p className={`whitespace-pre-line break-words ${MUTED}`}>{c.note}</p> : null}
			<p className={MUTED}>
				{c.status === "pending" ? (c.has_access ? "Has access now" : "No access yet") : c.status === "approved" ? "Approved" : "Rejected"}
				{c.reason ? ` · ${c.reason}` : ""}
			</p>
			<div className="flex flex-wrap items-end gap-2">
				{c.has_receipt ? (
					<a href={`/api/access/admin/receipt?claim=${c.id}`} target="_blank" rel="noreferrer" className={SECONDARY}>
						See receipt
					</a>
				) : c.status === "pending" ? (
					<span className={MUTED}>No receipt sent</span>
				) : null}
				{c.status !== "approved" ? (
					<button type="button" className={SECONDARY} onClick={() => void run("approveClaim", { id: c.id })}>
						{c.status === "pending" ? "Approve" : "Approve after all"}
					</button>
				) : null}
				{c.status !== "rejected" ? (
					<>
						<div className="flex flex-col gap-1">
							<label htmlFor={`${base}-w`} className="text-1 font-medium">
								Why (they see this; optional)
							</label>
							<input id={`${base}-w`} className={`${INPUT} w-64`} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
						</div>
						<button type="button" className={SECONDARY} onClick={() => void run("rejectClaim", { id: c.id, reason })}>
							{c.has_access ? "Reject and end access" : "Reject"}
						</button>
					</>
				) : null}
			</div>
		</li>
	);
}
