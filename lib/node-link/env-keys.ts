/**
 * Keys as text a person pastes into a host's settings, for a node with no
 * lasting disk (a Hugging Face Space without paid storage restarts empty):
 *
 *   AE_NODE_KEY      the node's own private key: nk1.<d>.<x>   (a secret)
 *   AE_TRUSTED_KEYS  the machines it trusts: <pubkey>[:<name>], comma separated
 *                    (not a secret: public keys only)
 *
 * The person's own tab makes the node's key pair and shows both values, so the
 * pairing survives every restart. Web APIs only.
 */

import { fromBase64Url } from "./bytes";
import { importPublicKey, type NodeIdentity, nodeIdOf } from "./identity";

const NODE_KEY = /^nk1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const PUBKEY = /^[A-Za-z0-9_-]{43}$/;

/** The AE_NODE_KEY text for an identity whose key can be exported. */
export async function encodeNodeKey(id: NodeIdentity): Promise<string> {
	const jwk = await crypto.subtle.exportKey("jwk", id.privateKey);
	if (!jwk.d || !jwk.x) throw new Error("This key cannot be exported.");
	return `nk1.${jwk.d}.${jwk.x}`;
}

/** The identity in an AE_NODE_KEY value. Throws with words for the person when it is not one. */
export async function identityFromNodeKey(text: string): Promise<NodeIdentity> {
	const m = NODE_KEY.exec(text.trim());
	if (!m) throw new Error("AE_NODE_KEY is not a node key (it starts nk1. and has two parts after it).");
	const [, d, x] = m;
	if (fromBase64Url(d).length !== 32 || fromBase64Url(x).length !== 32) throw new Error("AE_NODE_KEY has the wrong length.");
	let privateKey: CryptoKey;
	try {
		privateKey = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", d, x }, { name: "Ed25519" }, false, ["sign"]);
	} catch {
		// Node refuses a pair that does not belong together here; other runtimes are caught below.
		throw new Error("AE_NODE_KEY's two halves do not match.");
	}
	const publicKey = await importPublicKey(x);
	const id: NodeIdentity = { nodeId: await nodeIdOf(x), pubkey: x, privateKey, publicKey };
	// A key whose two halves do not belong together would sign what nobody can check.
	const probe = new Uint8Array([1, 2, 3]);
	const sig = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, probe);
	if (!(await crypto.subtle.verify({ name: "Ed25519" }, publicKey, sig, probe))) throw new Error("AE_NODE_KEY's two halves do not match.");
	return id;
}

export interface TrustedKey {
	pubkey: string;
	name: string;
	nodeId: string;
}

/** One entry for AE_TRUSTED_KEYS. Names lose anything that would break the list. */
export function formatTrustedKey(pubkey: string, name: string): string {
	const clean = name.replace(/[,:\s]+/g, "-").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
	return clean ? `${pubkey}:${clean}` : pubkey;
}

/** The entries of AE_TRUSTED_KEYS; malformed ones are listed in `bad` and skipped. */
export async function parseTrustedKeys(text: string | undefined): Promise<{ keys: TrustedKey[]; bad: string[] }> {
	const keys: TrustedKey[] = [];
	const bad: string[] = [];
	for (const raw of (text ?? "").split(/[,\s]+/)) {
		if (!raw) continue;
		const [pubkey, name = ""] = raw.split(":");
		if (!PUBKEY.test(pubkey) || fromBase64Url(pubkey).length !== 32) {
			bad.push(raw.slice(0, 12));
			continue;
		}
		const nodeId = await nodeIdOf(pubkey);
		keys.push({ pubkey, nodeId, name: name || `Device ${nodeId.slice(0, 6)}` });
	}
	return { keys, bad };
}
