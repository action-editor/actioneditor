/**
 * A node's identity: an Ed25519 key pair made on the machine, and the id that
 * follows from its public key. The private key never leaves the machine.
 */

import { fromBase64Url, own, toBase32, toBase64Url } from "./bytes";

export interface NodeIdentity {
	nodeId: string;
	/** Raw 32-byte public key, base64url. */
	pubkey: string;
	privateKey: CryptoKey;
	publicKey: CryptoKey;
}

/** What a Node process writes to disk to keep its identity (never sent anywhere). */
export interface SavedIdentity {
	v: 1;
	privateJwk: JsonWebKey;
	pubkey: string;
}

/** First 16 bytes of the SHA-256 of the raw public key, base32: 26 characters. */
export async function nodeIdOf(pubkey: string): Promise<string> {
	const raw = fromBase64Url(pubkey);
	if (raw.length !== 32) throw new Error("A node key is 32 bytes.");
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", own(raw)));
	return toBase32(digest.subarray(0, 16));
}

/**
 * A new identity. In a tab keep `extractable` false and store the CryptoKey in
 * IndexedDB as it is; a Node process needs it true to write the key to disk.
 */
export async function generateIdentity(opts: { extractable?: boolean } = {}): Promise<NodeIdentity> {
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, opts.extractable ?? false, ["sign", "verify"])) as CryptoKeyPair;
	const pubkey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
	return { nodeId: await nodeIdOf(pubkey), pubkey, privateKey: pair.privateKey, publicKey: pair.publicKey };
}

export async function saveIdentity(id: NodeIdentity): Promise<SavedIdentity> {
	return { v: 1, privateJwk: await crypto.subtle.exportKey("jwk", id.privateKey), pubkey: id.pubkey };
}

export async function loadIdentity(saved: SavedIdentity): Promise<NodeIdentity> {
	const privateKey = await crypto.subtle.importKey("jwk", saved.privateJwk, { name: "Ed25519" }, true, ["sign"]);
	const publicKey = await importPublicKey(saved.pubkey);
	return { nodeId: await nodeIdOf(saved.pubkey), pubkey: saved.pubkey, privateKey, publicKey };
}

export function importPublicKey(pubkey: string): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", own(fromBase64Url(pubkey)), { name: "Ed25519" }, true, ["verify"]);
}
