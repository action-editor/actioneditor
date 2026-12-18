/**
 * Test helper (not a test file): an in-memory WordPress site answering the
 * pull proof the way the plugin must (integrations/hosts/proof.ts), so tests
 * connect sites through the real rules without any network.
 */

import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import type { ProofFetchRequest, ProofFetchResponse, SiteProofDeps } from "../integrations/hosts/proof";
import { proofMessage } from "../integrations/hosts/proof";
import { normalizeSiteUrl } from "../integrations/hosts/external-id";
import { connectHost } from "../integrations/hosts/connections";
import type { HostStore } from "../integrations/hosts/store";

export interface TestKey {
	privateKey: KeyObject;
	publicB64: string;
}

export function keyPair(): TestKey {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
	return { privateKey, publicB64: raw.toString("base64") };
}

export function signB64url(privateKey: KeyObject, message: string): string {
	return sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64url");
}

export const newNonce = () => randomBytes(18).toString("base64url");

interface Pending {
	key: TestKey;
	nonce: string;
	/** What the site says its home URL is (defaults to the URL it is served at). */
	homeUrl?: string;
	blogId?: number;
}

/**
 * Sites keyed by the URL they are served at (normalised). Each answers the
 * proof route only for its own pending connect (the nonce), with that key.
 */
export function fakeWordpress() {
	const pending = new Map<string, Pending>();
	const requests: ProofFetchRequest[] = [];
	const transport = async (req: ProofFetchRequest): Promise<ProofFetchResponse> => {
		requests.push(req);
		const base = normalizeSiteUrl(`${req.url.origin}${req.url.pathname}`) ?? "";
		const p = pending.get(base);
		const c = req.url.searchParams.get("c") ?? "";
		const n = req.url.searchParams.get("n") ?? "";
		if (req.url.searchParams.get("rest_route") !== "/action-editor/v1/proof" || !p || p.nonce !== n) {
			return { status: 404, body: Buffer.from('{"code":"rest_no_route"}') };
		}
		const home = p.homeUrl ?? base;
		const body = {
			sig: signB64url(p.key.privateKey, proofMessage(c, home, p.key.publicB64)),
			public_key: p.key.publicB64,
			site_url: home,
			...(p.blogId ? { blog_id: p.blogId } : {}),
		};
		return { status: 200, body: Buffer.from(JSON.stringify(body)) };
	};
	const deps: SiteProofDeps = {
		transport,
		// Every host is a public address here.
		resolve: async () => [{ address: "93.184.216.34", family: 4 }],
	};
	return {
		deps,
		requests,
		pending,
		/** The site at `siteUrl` starts a connect with `key`; returns the nonce it put in its POST. */
		begin(siteUrl: string, key: TestKey, extra: Partial<Pending> = {}): string {
			const nonce = newNonce();
			pending.set(normalizeSiteUrl(siteUrl) ?? siteUrl, { key, nonce, ...extra });
			return nonce;
		},
	};
}

/** Connect `siteUrl` with `key` as `userId`; `prove` makes the site answer the proof. */
export async function connectAs(
	store: HostStore,
	wp: ReturnType<typeof fakeWordpress>,
	args: { userId: string; siteUrl: string; key: TestKey; prove?: boolean; body?: Record<string, unknown>; now: number },
) {
	const nonce = args.prove === false ? newNonce() : wp.begin(args.siteUrl, args.key);
	return connectHost(store, {
		userId: args.userId,
		body: { host_app: "wordpress", site_url: args.siteUrl, site_billing: true, public_key: args.key.publicB64, proof_nonce: nonce, ...args.body },
		now: args.now,
		proof: wp.deps,
	});
}
