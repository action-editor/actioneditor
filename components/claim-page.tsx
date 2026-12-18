"use client";

/**
 * /claim/<product>: where someone who bought a product somewhere else (a
 * book, a course in a box) opens its training and community here
 * (lib/access/claims.ts). They enter the code printed in it, or send proof of
 * purchase: an order number, or the store and the date, with a receipt photo
 * when the owner asks for one. `?code=` fills the code in, for a QR code in
 * the book. Drawn by src/routes/claim.$product.tsx.
 */

import { useTranslations } from "use-intl";
import { useEffect, useId, useState } from "react";
import { CheckoutShell, IncludesList, PRIMARY } from "@/components/checkout-page";
import { type ClaimKind, type ClaimPageData, type ClaimRefusal, claimPath, looksLikeAmazonOrder, RECEIPT_MAX_BYTES } from "@/lib/access/claim-rules";
import { guestSignInHref } from "@/lib/editor/session";

const FIELD = "w-full rounded-lg border border-gray-7 bg-gray-1 px-3 py-2 text-3 text-gray-12";
const LABEL = "text-2 font-semibold text-gray-12";
const HINT = "text-1 text-gray-11";

/** A phone photo made small enough to send; anything else as it is. */
async function smaller(file: File): Promise<Blob> {
	if (!file.type.startsWith("image/") || file.size < 1_500_000) return file;
	try {
		const image = await createImageBitmap(file);
		const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(image.width * scale);
		canvas.height = Math.round(image.height * scale);
		canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
		image.close();
		return (await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.85))) ?? file;
	} catch {
		return file;
	}
}

export function ClaimPageMissing() {
	const t = useTranslations("access.claim");
	const tBuy = useTranslations("access.buy");
	return (
		<CheckoutShell>
			<div className="rounded-2xl border border-gray-6 bg-gray-1 p-6 text-center">
				<h1 className="text-5 font-extrabold text-gray-12">{t("missingTitle")}</h1>
				<p className="mt-2 text-2 text-gray-11">{t("missing")}</p>
				<a href="/" className="mt-5 inline-block text-2 font-semibold text-indigo-11 underline">
					{tBuy("home")}
				</a>
			</div>
		</CheckoutShell>
	);
}

export function ClaimPage({ data }: { data: ClaimPageData }) {
	const t = useTranslations("access.claim");
	const tBuy = useTranslations("access.buy");
	const { settings, codes } = data;
	const proof = settings.mode !== "off";
	const [sent, setSent] = useState<"code" | "checking" | "waiting" | null>(null);
	const [code, setCode] = useState("");
	const [problem, setProblem] = useState<{ form: "code" | "proof"; text: string } | null>(null);
	const [busy, setBusy] = useState(false);

	// The code from a QR code in the book. Read here so the server's page is the same for everyone.
	useEffect(() => {
		const fromLink = new URL(window.location.href).searchParams.get("code");
		if (fromLink) setCode(fromLink.slice(0, 40));
	}, []);

	const submit = async (form: "code" | "proof", body: FormData) => {
		setBusy(true);
		setProblem(null);
		try {
			body.set("product", data.productId);
			const res = await fetch("/api/access/claim", { method: "POST", credentials: "same-origin", body });
			const out = (await res.json().catch(() => ({}))) as { open?: boolean; refusal?: ClaimRefusal };
			if (res.ok) setSent(!out.open ? "waiting" : form === "code" ? "code" : "checking");
			else setProblem({ form, text: out.refusal ? t(`refusal.${out.refusal}`) : t("failed") });
		} catch {
			setProblem({ form, text: t("failed") });
		} finally {
			setBusy(false);
		}
	};

	const pending = sent === "waiting" || (!data.held && data.claim?.status === "pending");
	const open = sent === "code" || sent === "checking" || (data.held && sent === null);
	// Opened by proof nobody has checked yet: told that the check still comes.
	const checking = sent === "checking" || (data.held && sent === null && data.claim?.status === "pending");
	const rejected = !open && !pending && data.claim?.status === "rejected";
	const next = `${claimPath({ id: data.productId })}${code ? `?code=${encodeURIComponent(code)}` : ""}`;

	return (
		<CheckoutShell>
			<div className="flex flex-col gap-5 rounded-2xl border border-gray-6 bg-gray-1 p-6 shadow-sm" data-claim-page={data.productId}>
				<div className="flex flex-col gap-2">
					<h1 className="text-6 font-extrabold text-gray-12">{t("title", { name: data.name })}</h1>
					{data.summary ? <p className="whitespace-pre-line text-3 text-gray-11">{data.summary}</p> : null}
				</div>
				<IncludesList includes={data.includes} />
				{open ? (
					<div className="flex flex-col gap-3" role="status">
						<p className="text-3 font-semibold text-gray-12">{sent ? t("open") : tBuy("held")}</p>
						{checking ? <p className="text-2 text-gray-11">{t("stillChecking")}</p> : null}
						<a href="/app" className={PRIMARY}>
							{tBuy("open")}
						</a>
					</div>
				) : pending ? (
					<div role="status" className="flex flex-col gap-1">
						<p className="text-3 font-semibold text-gray-12">{t("waiting")}</p>
						<p className="text-2 text-gray-11">{t("waitingNote")}</p>
					</div>
				) : !data.signedIn ? (
					<div className="flex flex-col gap-2">
						<a href={guestSignInHref({ next, updates: false })} className={PRIMARY}>
							{t("signIn")}
						</a>
						<p className="text-center text-1 text-gray-11">{t("signInNote")}</p>
					</div>
				) : (
					<>
						{rejected ? (
							<div role="status" className="flex flex-col gap-1 rounded-lg border border-gray-6 bg-gray-2 p-3">
								<p className="text-2 font-semibold text-gray-12">{t("rejected")}</p>
								{data.claim?.reason ? <p className="whitespace-pre-line text-2 text-gray-11">{data.claim.reason}</p> : null}
							</div>
						) : null}
						{settings.intro && (codes || data.canClaim) ? <p className="whitespace-pre-line text-2 text-gray-11">{settings.intro}</p> : null}
						{codes ? (
							<form
								className="flex flex-col gap-2"
								onSubmit={(e) => {
									e.preventDefault();
									const body = new FormData();
									body.set("code", code);
									void submit("code", body);
								}}
							>
								<label className="flex flex-col gap-1">
									<span className={LABEL}>{t("code")}</span>
									<input
										className={`${FIELD} uppercase placeholder:normal-case`}
										value={code}
										onChange={(e) => setCode(e.target.value)}
										maxLength={40}
										required
										autoComplete="off"
										autoCapitalize="characters"
										spellCheck={false}
									/>
								</label>
								<Problem text={problem?.form === "code" ? problem.text : null} />
								<button type="submit" className={`${PRIMARY} disabled:opacity-50`} disabled={busy || !code.trim()}>
									{t("useCode")}
								</button>
							</form>
						) : null}
						{codes && data.canClaim ? <p className="text-center text-2 text-gray-11">{t("or")}</p> : null}
						{data.canClaim ? (
							<ProofForm
								data={data}
								busy={busy}
								problem={problem?.form === "proof" ? problem.text : null}
								onTooBig={() => setProblem({ form: "proof", text: t("refusal.receiptBad") })}
								onSend={(body) => void submit("proof", body)}
							/>
						) : proof && rejected ? (
							<p className="text-2 text-gray-11">{t("refusal.tries")}</p>
						) : null}
						{data.email ? <p className="break-words text-center text-1 text-gray-11">{tBuy("buyingAs", { email: data.email })}</p> : null}
					</>
				)}
			</div>
		</CheckoutShell>
	);
}

function Problem({ text }: { text: string | null }) {
	return text ? (
		<p role="alert" className="text-2 text-red-11">
			{text}
		</p>
	) : null;
}

function ProofForm({
	data,
	busy,
	problem,
	onSend,
	onTooBig,
}: {
	data: ClaimPageData;
	busy: boolean;
	problem: string | null;
	onSend: (body: FormData) => void;
	onTooBig: () => void;
}) {
	const t = useTranslations("access.claim");
	const { accepts, receipt } = data.settings;
	const [kind, setKind] = useState<ClaimKind>(accepts[0]);
	const [seller, setSeller] = useState("Amazon");
	const [order, setOrder] = useState("");
	const base = useId();
	const online = kind === "order";
	const oddAmazon = online && /amazon/i.test(seller) && order.trim().length > 0 && !looksLikeAmazonOrder(order);

	return (
		<form
			className="flex flex-col gap-3"
			onSubmit={async (e) => {
				e.preventDefault();
				const body = new FormData(e.currentTarget);
				const file = body.get("receipt");
				if (file instanceof File && file.size > 0) {
					const small = await smaller(file);
					if (small.size > RECEIPT_MAX_BYTES) return onTooBig();
					body.set("receipt", small, "receipt");
				} else body.delete("receipt");
				onSend(body);
			}}
		>
			<h2 className="text-3 font-bold text-gray-12">{t("proof")}</h2>
			<p className="text-2 text-gray-11">{data.instant ? t("instantNote") : t("reviewNote")}</p>
			{accepts.length > 1 ? (
				<fieldset className="flex flex-wrap gap-x-5 gap-y-2">
					<legend className={`mb-1 ${LABEL}`}>{t("where")}</legend>
					{accepts.map((k) => (
						<label key={k} className="flex items-center gap-2 text-2 text-gray-12">
							<input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} />
							{k === "order" ? t("online") : t("inStore")}
						</label>
					))}
				</fieldset>
			) : (
				<input type="hidden" name="kind" value={kind} />
			)}
			{online ? (
				<>
					<label className="flex flex-col gap-1">
						<span className={LABEL}>{t("seller")}</span>
						<input name="store" className={FIELD} value={seller} onChange={(e) => setSeller(e.target.value)} maxLength={120} required />
					</label>
					<div className="flex flex-col gap-1">
						<label htmlFor={`${base}-o`} className={LABEL}>
							{t("orderNumber")}
						</label>
						<input
							id={`${base}-o`}
							name="order"
							className={FIELD}
							value={order}
							onChange={(e) => setOrder(e.target.value)}
							maxLength={80}
							required
							autoComplete="off"
							aria-describedby={`${base}-oh`}
						/>
						<p id={`${base}-oh`} aria-live="polite" className={HINT}>
							{oddAmazon ? t("amazonHint") : ""}
						</p>
					</div>
				</>
			) : (
				<>
					<label className="flex flex-col gap-1">
						<span className={LABEL}>{t("store")}</span>
						<input name="store" className={FIELD} maxLength={120} required />
					</label>
					<label className="flex flex-col gap-1">
						<span className={LABEL}>{t("date")}</span>
						<input name="date" type="date" className={FIELD} required />
					</label>
					<label className="flex flex-col gap-1">
						<span className={LABEL}>{t("receiptNumber")}</span>
						<input name="order" className={FIELD} maxLength={80} autoComplete="off" />
					</label>
				</>
			)}
			{receipt !== "off" ? (
				<div className="flex flex-col gap-1">
					<label htmlFor={`${base}-r`} className={LABEL}>
						{receipt === "required" ? t("receipt") : t("receiptOptional")}
					</label>
					{/* These types, so an iPhone sends its photo as a JPEG. */}
					<input
						id={`${base}-r`}
						name="receipt"
						type="file"
						accept="image/jpeg,image/png,image/webp,application/pdf"
						required={receipt === "required"}
						aria-describedby={`${base}-rh`}
						className="w-full text-2 text-gray-11"
					/>
					<p id={`${base}-rh`} className={HINT}>
						{t("receiptHint")}
					</p>
				</div>
			) : null}
			<label className="flex flex-col gap-1">
				<span className={LABEL}>{t("note")}</span>
				<textarea name="note" className={FIELD} rows={2} maxLength={500} />
			</label>
			<Problem text={problem} />
			<button type="submit" className={`${PRIMARY} disabled:opacity-50`} disabled={busy}>
				{busy ? t("sending") : t("send")}
			</button>
		</form>
	);
}
