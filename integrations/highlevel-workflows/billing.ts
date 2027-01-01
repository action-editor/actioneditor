/**
 * HighLevel's wallet charges (marketplace/billing), called with the location's own token. Server only.
 *
 * What its documentation says, and what follows from it:
 *   - Nothing says that a second charge with the same event id is refused. A call whose answer is not
 *     known may have charged, so it is looked up by its event id before it is sent again (settle.ts).
 *   - 429 is refused before the call runs: nothing was charged.
 *   - A charge that was made is answered with 201, `success` and `chargeId`. The first real one (January 2027) said
 *     "Transaction Successful" and had not both of these, so its words count too, and a charge may have no id here.
 *   - A charge may be booked on a newer meter than the one the call names, so a look-up names no meter.
 *   - Which wallet pays, the agency's or the location's, is decided by the agency's own setting in HighLevel.
 */

const CHARGES = "https://services.leadconnectorhq.com/marketplace/billing/charges";
const TIMEOUT_MS = 10_000;
const FUNDS_TIMEOUT_MS = 5_000;

/** A complete answer, or null when there was none: the call may still have been carried out. */
type Answer = { status: number; body: Record<string, unknown>; message: string } | null;

async function call(token: string, path: string, init: { method?: "GET" | "POST" | "DELETE"; body?: unknown; timeoutMs?: number }, fetchImpl: typeof fetch): Promise<Answer> {
	try {
		const res = await fetchImpl(`${CHARGES}${path}`, {
			method: init.method ?? "GET",
			headers: {
				Authorization: `Bearer ${token}`,
				Version: "v3",
				Accept: "application/json",
				...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
			signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS),
			cache: "no-store",
		});
		const raw = await res.text();
		let body: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
		} catch {
			// Not JSON (a gateway's page): the status says what is known.
		}
		const said = Array.isArray(body.message) ? body.message.map(String).join("; ") : typeof body.message === "string" ? body.message : "";
		return { status: res.status, body, message: `HighLevel answered ${res.status}${said ? `: ${said.slice(0, 300)}` : ""}` };
	} catch {
		return null;
	}
}

const NO_ANSWER = "HighLevel did not answer in time.";

/** Answers that say the call was read and not carried out. */
const REFUSED: readonly number[] = [400, 401, 403, 404, 422];

type NotKnown = { kind: "busy" } | { kind: "refused"; status: number; message: string } | { kind: "unknown"; message: string };

function notKnown(answer: Answer): NotKnown {
	if (!answer) return { kind: "unknown", message: NO_ANSWER };
	if (answer.status === 429) return { kind: "busy" };
	if (REFUSED.includes(answer.status)) return { kind: "refused", status: answer.status, message: answer.message };
	return { kind: "unknown", message: answer.message };
}

export interface NewCharge {
	appId: string;
	meterId: string;
	/** The run's id: the charge is found by it again. */
	eventId: string;
	locationId: string;
	companyId: string;
	description: string;
	unitMicros: number;
	units: number;
}

/** Make a charge. `unknown`: it may have been made. `chargeId` is null when HighLevel made it without saying its id: `findCharge` has it. */
export async function sendCharge(token: string, charge: NewCharge, fetchImpl: typeof fetch = fetch): Promise<{ kind: "charged"; chargeId: string | null } | NotKnown> {
	const { unitMicros, ...rest } = charge;
	const answer = await call(token, "", { method: "POST", body: { ...rest, price: unitMicros / 1_000_000 } }, fetchImpl);
	if (answer && (answer.status === 200 || answer.status === 201)) {
		const { success, chargeId } = answer.body;
		// The status alone does not say it: a server may answer 201 to a charge that failed.
		if (success === true || (success !== false && /\bsuccess/i.test(answer.message))) return { kind: "charged", chargeId: typeof chargeId === "string" && chargeId ? chargeId : null };
	}
	return notKnown(answer);
}

/** The charge made for a run, found by its event id. `none`: HighLevel lists no charge for it. */
export async function findCharge(token: string, eventId: string, fetchImpl: typeof fetch = fetch): Promise<{ kind: "found"; chargeId: string; refunded: boolean } | { kind: "none" } | NotKnown> {
	const answer = await call(token, `?eventId=${encodeURIComponent(eventId)}&limit=100`, {}, fetchImpl);
	if (!answer || answer.status !== 200 || !Array.isArray(answer.body.charges)) return notKnown(answer);
	const rows = answer.body.charges.filter((c): c is Record<string, unknown> => !!c && typeof c === "object");
	const eventOf = (row: Record<string, unknown>): string | null => {
		const meta = (row.meta && typeof row.meta === "object" ? row.meta : {}) as Record<string, unknown>;
		const id = meta.eventId ?? meta.eventID;
		return typeof id === "string" && id ? id : null;
	};
	const mine = rows.filter((row) => eventOf(row) === eventId);
	const made = mine.find((row) => row.transactionType !== "refund") ?? mine[0];
	if (made && typeof made.chargeId === "string" && made.chargeId) {
		return { kind: "found", chargeId: made.chargeId, refunded: made.refunded === true || mine.some((row) => row.transactionType === "refund") };
	}
	// "None" is only said of a whole list whose rows all name another run.
	const total = Number((answer.body.pagination as { total?: unknown } | undefined)?.total ?? rows.length);
	if (made || rows.some((row) => eventOf(row) === null) || total > rows.length) {
		return { kind: "unknown", message: "HighLevel's list of charges does not say which run they are for." };
	}
	return { kind: "none" };
}

/** Give a charge back. `none`: HighLevel knows no such charge. */
export async function deleteCharge(token: string, chargeId: string, fetchImpl: typeof fetch = fetch): Promise<{ kind: "refunded" } | { kind: "none" } | NotKnown> {
	const answer = await call(token, `/${encodeURIComponent(chargeId)}`, { method: "DELETE" }, fetchImpl);
	if (answer?.status === 200 && answer.body.success === true) return { kind: "refunded" };
	return answer?.status === 404 ? { kind: "none" } : notKnown(answer);
}

/**
 * Whether the wallet HighLevel bills for the location has funds. It says nothing of how much, nor of a
 * daily limit the agency set. `not_allowed`: the location was installed without the permission to charge.
 * `not_accepted`: HighLevel does not take the token any more.
 */
export async function hasFunds(token: string, fetchImpl: typeof fetch = fetch): Promise<"yes" | "no" | "not_allowed" | "not_accepted" | "busy" | "unknown"> {
	const answer = await call(token, "/has-funds", { timeoutMs: FUNDS_TIMEOUT_MS }, fetchImpl);
	if (answer?.status === 200 && typeof answer.body.hasFunds === "boolean") return answer.body.hasFunds ? "yes" : "no";
	if (answer?.status === 429) return "busy";
	if (answer?.status === 403 || (answer?.status === 401 && /scope/i.test(answer.message))) return "not_allowed";
	return answer?.status === 401 ? "not_accepted" : "unknown";
}
