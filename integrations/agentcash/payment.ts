/**
 * What the runs sold here (./run-routes.ts) have to know of a payment over x402 beside what the payment library
 * tells: which payment a request brings, so that one pays for one run, and how its collection ended.
 *
 * The library asks the payment service to collect a payment again by itself, after an answer that is not a success,
 * and once more without a word after one that says the payment is on its way. It passes on the last answer alone,
 * which may be a no to a payment that an earlier try had made. So every answer is noted here, where the service is
 * called. router.ts loads this file first: the library takes hold of that call when the router is made.
 */

import { createHash } from "node:crypto";
import { decodePaymentSignatureHeader, HTTPFacilitatorClient } from "@x402/core/http";

/** The payment a request brings, as its header. Empty: it brings none. */
export const paymentOf = (request: Request): string => request.headers.get("payment-signature") ?? request.headers.get("x-payment") ?? "";

/** The names a signed payment can have, in small letters. On Base it is one of the first two, by the way it is signed, on Solana the last. */
const SIGNED = ["authorization", "permit2authorization", "transaction"];

/** What `of` has under one of these names. Throws unless that is one thing: names that differ only in capitals are the same to some who read them. */
function only(of: unknown, ...names: string[]): unknown {
	const [found, second] = Object.entries(of as object).filter(([name]) => names.includes(name.toLowerCase()));
	if (!found || second) throw new Error("not one");
	return found[1];
}

/**
 * One key for a payment, whatever else is sent with it: what the chain takes once. On Base that is who pays, and the
 * number signed with it. Null: it is no payment, or one that can be read in more than one way. Nobody here knows in
 * which the payment service reads it, so what we took for the payment could be anything.
 */
function keyOf(payment: unknown): string | null {
	let key: unknown;
	try {
		const signed = only(only(payment, "payload"), ...SIGNED);
		if (typeof signed === "string") {
			// The signatures come first, and how many there are. The payment service's own is still empty: anything can be written there.
			const sent = Buffer.from(signed, "base64");
			key = sent.subarray(1 + 64 * sent[0]).toString("base64");
		} else {
			const from = String(only(signed, "from")).toLowerCase();
			// The same number can be written in more than one way: 1, 01 and 0x1.
			const nonce = BigInt(only(signed, "nonce") as string);
			// Whoever reads one that is too long may cut it to its size.
			if (!/^0x[0-9a-f]{40}$/.test(from) || BigInt.asUintN(256, nonce) !== nonce) return null;
			key = [from, nonce.toString()];
		}
	} catch {
		return null;
	}
	return createHash("sha256").update(JSON.stringify(key)).digest("hex");
}

/** The key of the payment a request brings. Null: it brings none, or one that has no key. */
export function paymentKey(request: Request): string | null {
	try {
		return keyOf(decodePaymentSignatureHeader(paymentOf(request)));
	} catch {
		return null;
	}
}

/** What the payment service said when it was asked to collect a payment, or the error the asking ended with. */
interface Answer {
	errorReason?: string;
	errorMessage?: string;
	message?: string;
	/** Named once the payment was sent to the chain. */
	transaction?: string;
}

/** The payments of runs that are being collected, by key, with the answers so far. */
const collecting = new Map<string, Answer[]>();

const collect = HTTPFacilitatorClient.prototype.settle;
HTTPFacilitatorClient.prototype.settle = async function (payment, requirements) {
	const answers = collecting.get(keyOf(payment) ?? "");
	try {
		const answer = await collect.call(this, payment, requirements);
		answers?.push(answer);
		return answer;
	} catch (e) {
		answers?.push(e as Answer);
		throw e;
	}
};

/** The payment with this key is collected next: note what is answered, until `collected` is asked. */
export function noteAnswers(key: string): void {
	collecting.set(key, []);
}

const FAILED_ONCHAIN = "settle_exact_failed_onchain";

/** Whether an answer is a no that leaves nothing open: the payment service refused the payment, or the chain did. */
function refused({ errorReason: reason }: Answer): boolean {
	if (typeof reason !== "string" || !(reason === FAILED_ONCHAIN || /^(insufficient_|invalid_)/.test(reason))) return false;
	// It answers these for a payment that was made, too: one sent before, or one it sent and then lost sight of.
	return !/(nonce_already_used|failed_to_get_receipt|failed_to_execute_transfer|transaction_failed|transaction_state)(:|$)/.test(reason);
}

/**
 * The collection of the payment with this key has ended. `refusal`: why the payment was not made. Null when it was,
 * or when nobody knows: an answer was not a clear no, or it named a transaction, which may have gone through whatever
 * was answered later. `said`: all the answers, for the site's owner.
 */
export function collected(key: string): { refusal: string | null; said: string } {
	const answers = collecting.get(key) ?? [];
	collecting.delete(key);
	const last = answers.at(-1);
	const clear = answers.every((a) => refused(a) && (!a.transaction || (a === last && a.errorReason === FAILED_ONCHAIN)));
	const said = answers.map((a) => ([a.errorReason, a.errorMessage].filter(Boolean).join(": ") || a.message || "no reason") + (a.transaction ? ` (transaction ${a.transaction})` : ""));
	return { refusal: (clear && last?.errorReason) || null, said: [...new Set(said)].join(", then ") || "no answer" };
}
