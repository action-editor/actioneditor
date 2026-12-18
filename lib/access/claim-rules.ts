/**
 * Claiming an access product bought somewhere else (a book, a boxed course):
 * the pure rules. Browser-safe;
 * the server side is ./claims.ts.
 *
 * A product's owner chooses, per product: whether proof of purchase opens it
 * at once (and is checked after) or only once they approve; which proofs they
 * take; and whether a receipt photo is asked for. Codes work on their own.
 */

import { AccessInputError, type CheckoutInclude } from "./types";

export const CLAIM_MODES = ["off", "instant", "review"] as const;
export type ClaimMode = (typeof CLAIM_MODES)[number];
export const CLAIM_KINDS = ["order", "store"] as const;
/** order: an online order number; store: where and when it was bought in person. */
export type ClaimKind = (typeof CLAIM_KINDS)[number];
export const RECEIPT_MODES = ["off", "optional", "required"] as const;
export type ReceiptMode = (typeof RECEIPT_MODES)[number];
export type ClaimStatus = "pending" | "approved" | "rejected";

export const CLAIM_INTRO_MAX = 1000;
export const CLAIM_NOTE_MAX = 500;
export const CLAIM_REASON_MAX = 300;
export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
/** Claims one person may have turned down for one product before they can't send another. */
export const CLAIM_TRIES = 3;
export const CODES_MAX = 1000;

export interface ClaimSettings {
	mode: ClaimMode;
	accepts: ClaimKind[];
	receipt: ReceiptMode;
	intro: string;
}

export const NO_CLAIMS: ClaimSettings = { mode: "off", accepts: ["order", "store"], receipt: "optional", intro: "" };

/** What /claim/<product> shows. */
export interface ClaimPageData {
	productId: string;
	name: string;
	summary: string;
	includes: CheckoutInclude[];
	signedIn: boolean;
	email: string | null;
	held: boolean;
	settings: ClaimSettings;
	/** Codes open this product. */
	codes: boolean;
	/** The viewer's latest claim. */
	claim: { status: ClaimStatus; reason: string } | null;
	/** They may send (another) claim. */
	canClaim: boolean;
	/** Proof sent now opens access at once. Not for someone turned down before: theirs is checked first. */
	instant: boolean;
}

/** Pure: the page where a product is claimed. */
export function claimPath(product: { id: string; link_name?: string | null }): string {
	return `/claim/${product.link_name || product.id}`;
}

function oneOf<T extends string>(value: unknown, list: readonly T[], what: string): T {
	if (typeof value === "string" && (list as readonly string[]).includes(value)) return value as T;
	throw new AccessInputError(`${what}: choose one of ${list.join(", ")}.`);
}

/** Pure: the claim settings in a product save, as columns. Only the ones sent. */
export function claimSettingsInput(body: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (body.claim_mode !== undefined) out.claim_mode = oneOf(body.claim_mode, CLAIM_MODES, "Claims");
	if (body.claim_receipt !== undefined) out.claim_receipt = oneOf(body.claim_receipt, RECEIPT_MODES, "Receipt");
	if (body.claim_accepts !== undefined) {
		const list = Array.isArray(body.claim_accepts) ? [...new Set(body.claim_accepts.map((k) => oneOf(k, CLAIM_KINDS, "Proof")))] : [];
		if (list.length === 0) throw new AccessInputError("Take at least one kind of proof, or turn proof of purchase off.");
		out.claim_accepts = list;
	}
	if (body.claim_intro !== undefined) {
		const intro = typeof body.claim_intro === "string" ? body.claim_intro.trim() : "";
		if (intro.length > CLAIM_INTRO_MAX) throw new AccessInputError(`The instructions are at most ${CLAIM_INTRO_MAX} characters.`);
		out.claim_intro = intro;
	}
	return out;
}

/** What a person sent as proof, checked. */
export interface ClaimProof {
	kind: ClaimKind;
	store: string;
	order_ref: string | null;
	order_key: string | null;
	purchased_on: string | null;
	note: string;
}

/** Why a proof was refused: the page has its own words for each, in the visitor's language. */
export type ClaimRefusal =
	| "closed"
	| "held"
	| "open"
	| "tries"
	| "orderUsed"
	| "orderMissing"
	| "storeMissing"
	| "dateMissing"
	| "receiptMissing"
	| "receiptBad"
	| "codeBad"
	| "codeUsed"
	| "tooMany";

export class ClaimRefusedError extends Error {
	constructor(readonly refusal: ClaimRefusal) {
		super(refusal);
	}
}

/** Pure: an order number without its dressing, so the same order is the same however it is typed. Null when too short to be one. */
export function orderKey(raw: string): string | null {
	const key = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
	return key.length >= 5 ? key.slice(0, 80) : null;
}

/** Pure: whether it looks like an Amazon order number (123-1234567-1234567, or D01-… for a digital order). */
export function looksLikeAmazonOrder(raw: string): boolean {
	return /^(\d{3}|D\d{2})-?\d{7}-?\d{7}$/i.test(raw.trim());
}

/** Pure: a past day as YYYY-MM-DD, or null. Tomorrow passes: the buyer may be ahead of the server's clock. */
export function purchaseDay(raw: unknown, now: Date = new Date()): string | null {
	if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
	const t = Date.parse(`${raw}T00:00:00Z`);
	if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== raw) return null;
	return t <= now.getTime() + 86_400_000 && t >= Date.parse("1990-01-01") ? raw : null;
}

/** Pure: the proof in a submitted form, against what the product takes. Throws a {@link ClaimRefusedError}. */
export function claimProofInput(
	form: { kind?: unknown; store?: unknown; order?: unknown; date?: unknown; note?: unknown },
	settings: ClaimSettings,
	now: Date = new Date(),
): ClaimProof {
	const kind = CLAIM_KINDS.find((k) => k === form.kind);
	if (settings.mode === "off" || !kind || !settings.accepts.includes(kind)) throw new ClaimRefusedError("closed");
	const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
	const store = text(form.store, 120);
	if (!store) throw new ClaimRefusedError("storeMissing");
	const order = text(form.order, 80);
	const purchased_on = purchaseDay(form.date, now);
	const key = order ? orderKey(order) : null;
	if (kind === "order" && !key) throw new ClaimRefusedError("orderMissing");
	if (kind === "store" && !purchased_on) throw new ClaimRefusedError("dateMissing");
	return {
		kind,
		store,
		order_ref: order || null,
		// A till receipt's number repeats between stores, so only an online order number is held to one account.
		order_key: kind === "order" ? key : null,
		purchased_on,
		note: typeof form.note === "string" ? form.note.trim().slice(0, CLAIM_NOTE_MAX) : "",
	};
}

/** Pure: a receipt's type from its first bytes (a photo or a PDF), or null. Never from its name. */
export function receiptType(bytes: Uint8Array): { mime: string; ext: string } | null {
	const at = (i: number, text: string) => [...text].every((c, n) => bytes[i + n] === c.charCodeAt(0));
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
	if (bytes[0] === 0x89 && at(1, "PNG")) return { mime: "image/png", ext: "png" };
	if (at(0, "RIFF") && at(8, "WEBP")) return { mime: "image/webp", ext: "webp" };
	if (at(0, "%PDF-")) return { mime: "application/pdf", ext: "pdf" };
	return null;
}

// --- Codes -----------------------------------------------------------------

/** No letters or digits that look alike in print. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Pure: a code as typed, to compare: capitals and digits only. Null when it can't be one. */
export function normalizeCode(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const v = raw.toUpperCase().replace(/[\s-]/g, "");
	return /^[A-Z0-9]{6,32}$/.test(v) ? v : null;
}

/** Pure: a new random code: 10 characters, about 49 bits. */
export function newAccessCode(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
	let out = "";
	while (out.length < 10) {
		for (const b of random(16)) {
			// 248 = 8 × 31: past it, some letters would come up more often.
			if (b < 248 && out.length < 10) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
		}
	}
	return out;
}

/** Pure: a code as printed: "ABCDE-FGHJK" for a made one; an owner's own stays as it is. */
export function printedCode(code: string): string {
	return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

/** Pure: what the owner asked for when making codes. */
export function codesInput(body: Record<string, unknown>): { label: string; count: number; maxUses: number | null; code: string | null } {
	const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
	const own = typeof body.code === "string" && body.code.trim() ? normalizeCode(body.code) : null;
	if (typeof body.code === "string" && body.code.trim() && !own) throw new AccessInputError("A code is 6 to 32 letters and numbers.");
	const whole = (v: unknown, what: string, max: number) => {
		const n = typeof v === "number" ? v : Number(v);
		if (!Number.isInteger(n) || n < 1 || n > max) throw new AccessInputError(`${what} is a whole number from 1 to ${max}.`);
		return n;
	};
	const count = own ? 1 : whole(body.count ?? 1, "How many codes", CODES_MAX);
	const maxUses = body.max_uses === null || body.max_uses === "" || body.max_uses === undefined ? null : whole(body.max_uses, "Uses per code", 1_000_000);
	if (count > 1 && maxUses === null) throw new AccessInputError("Say how many times each code can be used: 1 for a code per copy.");
	return { label, count, maxUses, code: own };
}
