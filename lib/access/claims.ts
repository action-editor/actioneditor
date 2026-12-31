/**
 * Claiming an access product bought somewhere else, with a code or with proof
 * of purchase. Server only.
 *
 * Access is always an access_grants row. Proof on an `instant` product makes
 * the row with the claim and rejecting the claim deletes it; on a `review`
 * product approving makes it. Someone turned down before, or an order number
 * turned down before, waits for a check even on an instant product, so sending
 * the same proof again never reopens what the owner took away.
 */

import { adminEmails } from "@/lib/auth/admin";
import { sendEmail } from "@/lib/email/send";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { appOrigin } from "@/lib/site/app-origin";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PRIVATE } from "@/lib/storage/post-media";
import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing } from "@/lib/training/types";
import { buildClaimEmail, buildClaimNotice } from "./claim-email";
import {
	CLAIM_KINDS,
	CLAIM_MODES,
	CLAIM_REASON_MAX,
	CLAIM_TRIES,
	type ClaimKind,
	type ClaimPageData,
	claimPath,
	ClaimRefusedError,
	type ClaimSettings,
	type ClaimStatus,
	claimProofInput,
	codesInput,
	NO_CLAIMS,
	newAccessCode,
	normalizeCode,
	printedCode,
	RECEIPT_MAX_BYTES,
	RECEIPT_MODES,
	receiptType,
} from "./claim-rules";
import { findProduct, includesOf } from "./checkout-page";
import { accessForUser, heldProductIds, productCredits } from "./store";
import { AccessInputError, type AccessProductRow, holdsAll, productCovers } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CLAIMS_NEED_UPDATE = "Claims and access codes need a database update first: Database → Check database → Update database.";

function uuid(v: unknown): string {
	if (typeof v !== "string" || !UUID.test(v)) throw new AccessInputError("That is not an id.");
	return v.toLowerCase();
}

function dbError(error: { code?: string; message: string }): Error {
	return tableMissing(error) || error.code === "PGRST202" || /claim_|access_code/.test(error.message)
		? new AccessInputError(CLAIMS_NEED_UPDATE)
		: new Error(error.message);
}

/** Each product's claim settings by id, or null on a database without them yet. */
export async function claimSettings(): Promise<Map<string, ClaimSettings> | null> {
	const { data, error } = await getServiceSupabase().from("access_products").select("id, claim_mode, claim_accepts, claim_receipt, claim_intro");
	if (error) return null;
	const out = new Map<string, ClaimSettings>();
	for (const r of (data ?? []) as Array<Record<string, unknown>>) {
		const accepts = Array.isArray(r.claim_accepts) ? CLAIM_KINDS.filter((k) => (r.claim_accepts as unknown[]).includes(k)) : NO_CLAIMS.accepts;
		out.set(String(r.id).toLowerCase(), {
			mode: CLAIM_MODES.find((m) => m === r.claim_mode) ?? "off",
			accepts,
			receipt: RECEIPT_MODES.find((m) => m === r.claim_receipt) ?? "optional",
			intro: typeof r.claim_intro === "string" ? r.claim_intro : "",
		});
	}
	return out;
}

/** The products with a batch of codes that is on. */
async function productsWithCodes(): Promise<Set<string>> {
	const { data, error } = await getServiceSupabase().from("access_code_batches").select("product_id").eq("active", true);
	return new Set(error ? [] : ((data ?? []) as Array<{ product_id: string }>).map((r) => r.product_id.toLowerCase()));
}

/** Whether a product can be claimed at all: proof is taken, or it has codes. */
export async function claimable(productId: string): Promise<boolean> {
	const key = productId.toLowerCase();
	const [settings, codes] = await Promise.all([claimSettings(), productsWithCodes()]);
	return (settings?.get(key) ?? NO_CLAIMS).mode !== "off" || codes.has(key);
}

/** The claim pages of the products that open a locked course or board. Empty when none, or on an older database. */
export async function claimsFor(target: { kind: "course" | "board"; id: string }): Promise<{ name: string; path: string }[]> {
	const { data, error } = await getServiceSupabase()
		.from("access_products")
		.select("id, name, unlocks, link_name, claim_mode")
		.order("position", { ascending: true });
	if (error) return [];
	const codes = await productsWithCodes();
	return ((data ?? []) as Array<{ id: string; name: string; unlocks: string[] | null; link_name: string | null; claim_mode: string }>)
		.filter((p) => (p.claim_mode !== "off" || codes.has(p.id.toLowerCase())) && productCovers(p.unlocks ?? [], target))
		.map((p) => ({ name: p.name, path: claimPath(p) }));
}

interface ClaimRow {
	id: string;
	product_id: string;
	user_id: string;
	kind: ClaimKind;
	store: string;
	order_ref: string | null;
	purchased_on: string | null;
	note: string;
	receipt_path: string | null;
	status: ClaimStatus;
	instant: boolean;
	grant_id: string | null;
	reason: string;
	created_at: string;
	decided_at: string | null;
}
const CLAIM_COLS =
	"id, product_id, user_id, kind, store, order_ref, purchased_on, note, receipt_path, status, instant, grant_id, reason, created_at, decided_at";

async function claimsOf(userId: string, productId: string): Promise<ClaimRow[]> {
	const { data, error } = await getServiceSupabase()
		.from("access_claims")
		.select(CLAIM_COLS)
		.eq("user_id", userId)
		.eq("product_id", productId)
		.order("created_at", { ascending: false });
	if (error) {
		if (tableMissing(error)) return [];
		throw new Error(error.message);
	}
	return (data ?? []) as ClaimRow[];
}

/** Whether they hold this product, or already open everything it does. */
async function holds(userId: string, product: AccessProductRow, credits: number): Promise<boolean> {
	if ((await heldProductIds(userId)).includes(product.id.toLowerCase())) return true;
	return credits === 0 && holdsAll(await accessForUser(userId), product.unlocks);
}

/** /claim/<link name or id> as `userId` (or a signed-out visitor) sees it. Null when the address names no product that can be claimed. */
export async function claimPage(raw: string, userId: string | null): Promise<ClaimPageData | null> {
	const product = await findProduct(raw);
	if (!product) return null;
	const [all, withCodes, creditMap] = await Promise.all([claimSettings(), productsWithCodes(), productCredits([product.id])]);
	const settings = all?.get(product.id.toLowerCase()) ?? NO_CLAIMS;
	const codes = withCodes.has(product.id.toLowerCase());
	const claims = userId ? await claimsOf(userId, product.id) : [];
	// Someone who sent a claim can still read its answer after the owner stops taking new ones.
	if (settings.mode === "off" && !codes && claims.length === 0) return null;
	const credits = creditMap.get(product.id) ?? 0;
	const [includes, held, user] = await Promise.all([
		includesOf(product, credits),
		userId ? holds(userId, product, credits) : false,
		userId ? getServiceSupabase().from("users").select("email").eq("id", userId).maybeSingle() : null,
	]);
	const last = claims[0];
	return {
		productId: product.id,
		name: product.name,
		summary: product.summary,
		includes,
		signedIn: userId !== null,
		email: guestCheckoutEmail((user?.data as { email?: string | null } | null)?.email),
		held,
		settings,
		codes,
		claim: last ? { status: last.status, reason: last.status === "rejected" ? last.reason : "" } : null,
		canClaim: settings.mode !== "off" && !held && claims.every((c) => c.status === "rejected") && claims.length < CLAIM_TRIES,
		instant: settings.mode === "instant" && claims.length === 0,
	};
}

/** Code tries per person, in this server's memory: enough to stop someone typing their way to a code. */
const tries = new Map<string, number[]>();
const TRY_WINDOW_MS = 10 * 60_000;
const TRY_MAX = 10;

function spendTry(userId: string, now = Date.now()): void {
	const recent = (tries.get(userId) ?? []).filter((t) => now - t < TRY_WINDOW_MS);
	if (recent.length >= TRY_MAX) throw new ClaimRefusedError("tooMany");
	if (tries.size > 5000) tries.clear();
	tries.set(userId, [...recent, now]);
}

async function productById(id: unknown): Promise<AccessProductRow> {
	const product = typeof id === "string" && UUID.test(id) ? await findProduct(id) : null;
	if (!product) throw new ClaimRefusedError("closed");
	return product;
}

/** Use a code: the product is theirs at once. */
export async function claimWithCode(userId: string, productId: unknown, rawCode: unknown): Promise<void> {
	spendTry(userId);
	const product = await productById(productId);
	const code = normalizeCode(rawCode);
	if (!code) throw new ClaimRefusedError("codeBad");
	const credits = (await productCredits([product.id])).get(product.id) ?? 0;
	if (await holds(userId, product, credits)) throw new ClaimRefusedError("held");
	const { data, error } = await getServiceSupabase().rpc("claim_access_code", {
		p_product: product.id,
		p_code: code,
		p_user: userId,
		p_note: `Code ${printedCode(code)}`,
	});
	if (error) throw dbError(error);
	if (data === "ok") return;
	throw new ClaimRefusedError(data === "held" ? "held" : data === "used" ? "codeUsed" : "codeBad");
}

const receipts = () => supabaseBucket(POST_MEDIA_BUCKET_PRIVATE);

async function dropReceipt(path: string | null): Promise<void> {
	if (!path) return;
	await receipts()
		.remove([path])
		.catch((e) => console.warn("[access] receipt not deleted:", e instanceof Error ? e.message : e));
}

/** Gives the product; null when they already hold it by a grant the claim does not own. */
async function giveGrant(userId: string, productId: string, note: string, by: string | null): Promise<string | null> {
	const { data, error } = await getServiceSupabase()
		.from("access_grants")
		.insert({ user_id: userId, product_id: productId, note: note.slice(0, 200), granted_by: by })
		.select("id")
		.single();
	if (error?.code === "23505") return null;
	if (error) throw new Error(error.message);
	return String((data as { id: string }).id);
}

const claimNote = (c: { store: string; order_ref: string | null }) => `Claim: ${c.store}${c.order_ref ? ` ${c.order_ref}` : ""}`;

/** Send proof of purchase. `open`: access was given at once. */
export async function claimWithProof(
	userId: string,
	productId: unknown,
	form: { kind?: unknown; store?: unknown; order?: unknown; date?: unknown; note?: unknown; receipt?: Uint8Array | null },
	request?: Request,
): Promise<{ open: boolean }> {
	const product = await productById(productId);
	const settings = (await claimSettings())?.get(product.id.toLowerCase()) ?? NO_CLAIMS;
	const proof = claimProofInput(form, settings);
	const [earlier, creditMap] = await Promise.all([claimsOf(userId, product.id), productCredits([product.id])]);
	if (earlier.some((c) => c.status !== "rejected")) throw new ClaimRefusedError("open");
	if (await holds(userId, product, creditMap.get(product.id) ?? 0)) throw new ClaimRefusedError("held");
	if (earlier.length >= CLAIM_TRIES) throw new ClaimRefusedError("tries");

	const sb = getServiceSupabase();
	let seenBefore = earlier.length > 0;
	if (proof.order_key) {
		const { data, error } = await sb.from("access_claims").select("status").eq("product_id", product.id).eq("order_key", proof.order_key);
		if (error) throw dbError(error);
		const same = (data ?? []) as Array<{ status: ClaimStatus }>;
		if (same.some((c) => c.status !== "rejected")) throw new ClaimRefusedError("orderUsed");
		seenBefore ||= same.length > 0;
	}

	const bytes = settings.receipt === "off" ? null : (form.receipt ?? null);
	if (settings.receipt === "required" && !bytes?.length) throw new ClaimRefusedError("receiptMissing");
	let receipt_path: string | null = null;
	if (bytes?.length) {
		const type = bytes.length <= RECEIPT_MAX_BYTES ? receiptType(bytes) : null;
		if (!type) throw new ClaimRefusedError("receiptBad");
		receipt_path = `access-claims/${product.id}/${crypto.randomUUID()}.${type.ext}`;
		await receipts().upload(receipt_path, bytes, { contentType: type.mime });
	}

	const { data, error } = await sb
		.from("access_claims")
		.insert({ product_id: product.id, user_id: userId, ...proof, receipt_path })
		.select("id")
		.single();
	if (error) {
		await dropReceipt(receipt_path);
		// Two sends at once: the database keeps one claim per person and per order.
		if (error.code === "23505") throw new ClaimRefusedError(/one_order/.test(error.message) ? "orderUsed" : "open");
		throw dbError(error);
	}
	const id = String((data as { id: string }).id);
	let open = false;
	if (settings.mode === "instant" && !seenBefore) {
		const grant_id = await giveGrant(userId, product.id, claimNote(proof), null);
		const { error: linked } = await sb.from("access_claims").update({ instant: true, grant_id }).eq("id", id);
		if (linked) {
			// Access nobody could take back through the claim: undo it and leave the claim waiting.
			if (grant_id) await sb.from("access_grants").delete().eq("id", grant_id);
			throw new Error(linked.message);
		}
		open = true;
	}
	await tellOwners(product.name, open, request).catch(() => {});
	return { open };
}

/** One notice an hour per product, however many claims come in. */
async function tellOwners(productName: string, open: boolean, request?: Request): Promise<void> {
	const origin = appOrigin({ request, forOthers: true });
	const message = buildClaimNotice({ productName, open, reviewUrl: origin && `${origin}/admin` });
	const hour = Math.floor(Date.now() / 3_600_000);
	for (const to of adminEmails()) {
		if (guestCheckoutEmail(to)) await sendEmail({ to, ...message, idempotencyKey: `access-claim:${productName.slice(0, 80)}:${to}:${hour}` });
	}
}

/** The owner's answer to a claim. Approving gives access, rejecting takes back what the claim gave; either deletes the receipt. */
export async function decideClaim(ownerId: string, claimId: unknown, approve: boolean, rawReason: unknown, request?: Request): Promise<boolean> {
	const sb = getServiceSupabase();
	const { data, error } = await sb.from("access_claims").select(CLAIM_COLS).eq("id", uuid(claimId)).maybeSingle();
	if (error) throw dbError(error);
	if (!data) return false;
	const claim = data as ClaimRow;
	const status: ClaimStatus = approve ? "approved" : "rejected";
	if (claim.status === status) return true;
	const reason = typeof rawReason === "string" ? rawReason.trim().slice(0, CLAIM_REASON_MAX) : "";

	const { error: saved } = await sb
		.from("access_claims")
		.update({ status, reason: approve ? "" : reason, decided_at: new Date().toISOString(), decided_by: ownerId, receipt_path: null })
		.eq("id", claim.id);
	if (saved?.code === "23505") throw new AccessInputError("Another claim for this person or order is open, so this one can't be approved.");
	if (saved) throw new Error(saved.message);
	if (approve && !claim.grant_id) {
		const grant_id = await giveGrant(claim.user_id, claim.product_id, claimNote(claim), ownerId);
		if (grant_id) {
			const { error: linked } = await sb.from("access_claims").update({ grant_id }).eq("id", claim.id);
			if (linked) throw new Error(linked.message);
		}
	}
	if (!approve && claim.grant_id) {
		const { error: gone } = await sb.from("access_grants").delete().eq("id", claim.grant_id);
		if (gone) throw new Error(gone.message);
	}
	await dropReceipt(claim.receipt_path);
	await tellBuyer(claim, approve, reason, request).catch(() => {});
	return true;
}

async function tellBuyer(claim: ClaimRow, approved: boolean, reason: string, request?: Request): Promise<void> {
	const sb = getServiceSupabase();
	const [{ data: user }, { data: product }] = await Promise.all([
		sb.from("users").select("email").eq("id", claim.user_id).maybeSingle(),
		sb.from("access_products").select("name").eq("id", claim.product_id).maybeSingle(),
	]);
	const to = guestCheckoutEmail((user as { email?: string | null } | null)?.email);
	const origin = appOrigin({ request });
	if (!to || !origin || !product) return;
	// Access they already had, now confirmed: nothing changed for them.
	if (approved && claim.instant && claim.status === "pending") return;
	const url = approved ? `${origin}/app` : `${origin}${claimPath({ id: claim.product_id })}`;
	const message = buildClaimEmail({ productName: (product as { name: string }).name, approved, reason, url });
	await sendEmail({ to, ...message, idempotencyKey: `access-claim-answer:${claim.id}:${approved ? "yes" : "no"}` });
}

/** A grant the owner takes back by hand also closes the claim that made it, so its page does not say it stands. */
export async function closeClaimOfGrant(ownerId: string, grantId: string): Promise<void> {
	const { data } = await getServiceSupabase()
		.from("access_claims")
		.update({ status: "rejected", decided_at: new Date().toISOString(), decided_by: ownerId })
		.eq("grant_id", grantId)
		.select("receipt_path");
	for (const r of (data ?? []) as Array<{ receipt_path: string | null }>) await dropReceipt(r.receipt_path);
}

/** A claim's receipt for the owner to look at, or null. */
export async function claimReceipt(claimId: unknown): Promise<{ bytes: Uint8Array; mime: string } | null> {
	const { data } = await getServiceSupabase().from("access_claims").select("receipt_path").eq("id", uuid(claimId)).maybeSingle();
	const path = (data as { receipt_path: string | null } | null)?.receipt_path;
	const bytes = path ? await receipts().read(path) : null;
	const type = bytes ? receiptType(bytes) : null;
	return bytes && type ? { bytes, mime: type.mime } : null;
}

// --- The owner's side (/admin → Access) -------------------------------------

/** Claims waiting, the latest answered ones, and the code batches. Null on a database not updated yet. */
export async function adminClaims(): Promise<{ claims: Record<string, unknown>[]; waiting: number; batches: Record<string, unknown>[] } | null> {
	const sb = getServiceSupabase();
	const [waiting, answered, batches, counts] = await Promise.all([
		sb.from("access_claims").select(CLAIM_COLS, { count: "exact" }).eq("status", "pending").order("created_at", { ascending: true }).limit(200),
		sb.from("access_claims").select(CLAIM_COLS).neq("status", "pending").order("decided_at", { ascending: false }).limit(50),
		sb.from("access_code_batches").select("id, product_id, label, max_uses, active, created_at").order("created_at", { ascending: false }),
		sb.rpc("access_code_counts"),
	]);
	const error = waiting.error ?? answered.error ?? batches.error ?? counts.error;
	if (error) {
		if (tableMissing(error) || (error as { code?: string }).code === "PGRST202") return null;
		throw new Error(error.message);
	}
	const rows = [...(waiting.data ?? []), ...(answered.data ?? [])] as ClaimRow[];
	const users = new Map<string, { name: string | null; email: string | null }>();
	const ids = [...new Set(rows.map((r) => r.user_id))];
	if (ids.length) {
		const { data } = await sb.from("users").select("id, name, email").in("id", ids);
		for (const u of (data ?? []) as Array<{ id: string; name: string | null; email: string | null }>) users.set(u.id, u);
	}
	const count = new Map(((counts.data ?? []) as Array<{ batch_id: string; codes: number; uses: number }>).map((c) => [c.batch_id, c]));
	return {
		waiting: waiting.count ?? (waiting.data ?? []).length,
		claims: rows.map(({ receipt_path, grant_id, user_id, ...r }) => ({
			...r,
			has_receipt: receipt_path !== null,
			has_access: grant_id !== null,
			name: users.get(user_id)?.name ?? null,
			email: users.get(user_id)?.email ?? null,
		})),
		batches: ((batches.data ?? []) as Array<{ id: string }>).map((b) => ({
			...b,
			codes: Number(count.get(b.id)?.codes ?? 0),
			uses: Number(count.get(b.id)?.uses ?? 0),
		})),
	};
}

/** Makes a batch of codes: many random ones, or the owner's own. Returns its id. */
export async function createCodes(ownerId: string, body: Record<string, unknown>): Promise<string> {
	const product_id = uuid(body.product_id);
	const { label, count, maxUses, code } = codesInput(body);
	const codes = new Set<string>(code ? [code] : []);
	while (codes.size < count) codes.add(newAccessCode());
	const sb = getServiceSupabase();
	const { data, error } = await sb
		.from("access_code_batches")
		.insert({ product_id, label, max_uses: maxUses, created_by: ownerId })
		.select("id")
		.single();
	if (error) throw dbError(error);
	const batch_id = String((data as { id: string }).id);
	const { error: refused } = await sb.from("access_codes").insert([...codes].map((c) => ({ batch_id, product_id, code: c })));
	if (refused) {
		await sb.from("access_code_batches").delete().eq("id", batch_id);
		if (refused.code === "23505") throw new AccessInputError("This product already has that code.");
		throw new Error(refused.message);
	}
	return batch_id;
}

export async function setCodesActive(batchId: unknown, active: unknown): Promise<boolean> {
	if (typeof active !== "boolean") throw new AccessInputError("active is true or false.");
	const { data, error } = await getServiceSupabase().from("access_code_batches").update({ active }).eq("id", uuid(batchId)).select("id");
	if (error) throw dbError(error);
	return (data ?? []).length > 0;
}

/** A batch's codes as printed, with how often each was used. */
export async function listCodes(batchId: unknown): Promise<{ code: string; uses: number }[]> {
	const { data, error } = await getServiceSupabase()
		.from("access_codes")
		.select("code, uses")
		.eq("batch_id", uuid(batchId))
		.order("code", { ascending: true })
		.limit(1000);
	if (error) throw dbError(error);
	return ((data ?? []) as Array<{ code: string; uses: number }>).map((c) => ({ code: printedCode(c.code), uses: c.uses }));
}
