/** Pairing links and the one-time codes behind them. */

import { fromBase64Url, fromUtf8, randomBytes, sameString, toBase64Url, utf8 } from "./bytes";
import { NODE_ID, PAIR_HASH_PREFIX, PAIRING_TTL_MS, type PairingInvite } from "./protocol";

export function encodeInvite(invite: PairingInvite): string {
	return toBase64Url(utf8(JSON.stringify(invite)));
}

/** A link a person opens on the joining machine. The invite rides in the fragment, which no server sees. */
export function pairingLink(appOrigin: string, invite: PairingInvite): string {
	return `${appOrigin.replace(/\/+$/, "")}/${PAIR_HASH_PREFIX}${encodeInvite(invite)}`;
}

/** Reads an invite from a whole link, a `#pair=` fragment or the bare payload. Null when it is not one. */
export function parseInvite(text: string): PairingInvite | null {
	const s = text.trim();
	const at = s.indexOf(PAIR_HASH_PREFIX);
	const payload = at >= 0 ? s.slice(at + PAIR_HASH_PREFIX.length) : s;
	try {
		const v = JSON.parse(fromUtf8(fromBase64Url(payload))) as PairingInvite;
		if (v?.v !== 1 || typeof v.u !== "string" || typeof v.c !== "string" || typeof v.n !== "string") return null;
		if (!NODE_ID.test(v.n) || v.c.length < 16) return null;
		const u = new URL(v.u);
		if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"))) return null;
		return v;
	} catch {
		return null;
	}
}

interface Offer {
	code: string;
	allow: string[];
	until: number;
}

/** Codes this node handed out. Each works once and runs out after ten minutes. */
export class PairingOffers {
	private offers: Offer[] = [];

	create(allow: string[], now = Date.now(), ttlMs = PAIRING_TTL_MS): string {
		const code = toBase64Url(randomBytes(18));
		this.offers.push({ code, allow, until: now + ttlMs });
		return code;
	}

	/** The tools the code grants, spending the code. Null when it is unknown, used or old. */
	take(code: string, now = Date.now()): string[] | null {
		this.offers = this.offers.filter((o) => o.until > now);
		const i = this.offers.findIndex((o) => sameString(o.code, code));
		if (i < 0) return null;
		const [o] = this.offers.splice(i, 1);
		return o.allow;
	}
}
