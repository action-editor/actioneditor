/**
 * Connecting a person's Hugging Face account for storage, one of two ways.
 *
 * Signing in (one click, when this site has a Hugging Face app:
 * lib/site/manifest.ts `huggingFaceClientId`). The sign-in asks for
 * `contribute-repos`: making repositories, and using the ones this site's
 * app made, nothing else of the person's. So a bucket is made for them when
 * they choose where files go (./writer.ts), and one they made another way
 * cannot be used. The app is a public one (PKCE, no client secret), the same
 * one "Connect Hugging Face" uses for a person's Space (lib/compute/hf-oauth.ts),
 * and its registered return address is that flow's static page, which hands a
 * sign-in started here on to ./routes/callback.ts. Its token lasts a few
 * hours and is renewed with its refresh token.
 *
 * Typed S3 keys: their Hugging Face username (or an organization's) and S3
 * keys. Hugging Face makes the keys from an access token at
 * huggingface.co/settings/tokens ("Generate S3 credentials"); they read and
 * write as that token may, so they reach buckets the person made themselves.
 * The keys are checked before they are kept: a signed listing of the owner's
 * buckets, which Hugging Face refuses for keys it does not know.
 *
 * Whether a connection may write to a bucket is proved when it is chosen as a
 * destination (./writer.ts, a test write).
 *
 * Server only (core stores what this returns, encrypted).
 */

import {
	type NewStorageConnection,
	type StorageConnect,
	StorageConnectError,
} from "@/lib/storage/providers/connect";
import { HF_BASE_SCOPES, HF_SPACE_SCOPE, type HfTokens, refreshHfToken } from "@/lib/compute/hf-oauth";
import { huggingFaceClientId } from "@/lib/site/manifest";
import { signAwsRequest } from "@/lib/storage/providers/sigv4";
import type { FetchLike } from "@/lib/storage/providers/types";
import { sealHubToken } from "./hub-upload";
import { HF_HUB, HF_S3_HOST, HF_S3_REGION, validHuggingFaceName } from "./reader";

/** Where a sign-in for storage starts (./routes/auth/start.ts). */
export const HUGGINGFACE_START_PATH = "/api/huggingface/auth/start";
/** Where the sign-in's static return page sends a sign-in that started here (./routes/callback.ts). */
export const HUGGINGFACE_CALLBACK_PATH = "/api/huggingface/callback";
/** A state that starts so was made by the start route: the static return page forwards it to the callback route. */
export const HUGGINGFACE_STATE_PREFIX = "srv.";
/**
 * What the sign-in asks for: who the person is, and making repositories and
 * using the ones this app made (buckets are repositories on the Hub).
 */
export const HUGGINGFACE_STORAGE_SCOPES = [HF_BASE_SCOPES[0], HF_BASE_SCOPES[1], HF_SPACE_SCOPE] as const;
/**
 * A token is renewed when it has less than this left, so whatever is handed
 * out (an upload ticket lasts an hour: ./hub-upload.ts) outlives its use.
 */
const RENEW_MS = 75 * 60_000;

/** Hugging Face's S3 key ids start "HFAK". */
const ACCESS_KEY_ID = /^HFAK[A-Za-z0-9]{8,124}$/;

type StoredKeys = { v: 1; namespace: string; accessKeyId: string; secretAccessKey: string };
/** A sign-in. `expiresAt`: milliseconds since 1970, or null when Hugging Face did not say. */
type StoredSignIn = { v: 2; namespace: string; accessToken: string; refreshToken: string | null; expiresAt: number | null };
type Stored = StoredKeys;

function text(input: Record<string, unknown>, key: string): string {
	const v = input[key];
	return typeof v === "string" ? v.trim() : "";
}

/** "actioneditor", from "actioneditor", "@actioneditor" or a huggingface.co/<name> address. */
function cleanNamespace(raw: string): string {
	return raw
		.replace(/^https?:\/\/(www\.)?(huggingface\.co|hf\.co)\//i, "")
		.replace(/^@/, "")
		.replace(/\/.*$/, "");
}

/** The bucket names Hugging Face lists for that owner with these keys; throws what to tell the person. */
async function listBuckets(stored: Omit<Stored, "v">, doFetch: FetchLike): Promise<string[]> {
	const signed = await signAwsRequest(stored, {
		method: "GET",
		host: HF_S3_HOST,
		path: `/${stored.namespace}`,
		region: HF_S3_REGION,
		service: "s3",
	});
	const res = await doFetch(signed.url, { headers: signed.headers });
	const xml = await res.text().catch(() => "");
	if (res.status === 403) {
		throw new StorageConnectError("invalid", "Hugging Face does not accept that access key and secret. Copy both again from the S3 credentials Hugging Face showed.");
	}
	if (res.status === 404 || /NoSuchBucket|InvalidBucketName/.test(xml)) {
		throw new StorageConnectError("invalid", `Hugging Face has no user or organization named ${stored.namespace}.`);
	}
	if (!res.ok) throw new StorageConnectError("provider", `Hugging Face could not check those keys (${res.status}).`);
	return [...xml.matchAll(/<Name>([^<]+)<\/Name>/g)].map((m) => m[1]);
}

/**
 * The callback's half: a connection from the tokens Hugging Face answered the
 * sign-in with. Asks the Hub whose they are. Throws StorageConnectError.
 */
export async function huggingFaceConnectionFromTokens(tokens: HfTokens, doFetch: FetchLike = (i, init) => fetch(i, init)): Promise<NewStorageConnection> {
	if (!tokens.scopes.includes(HF_SPACE_SCOPE)) {
		throw new StorageConnectError("invalid", "Hugging Face was connected without leave to make a bucket. Connect again and allow creating repositories.");
	}
	const res = await doFetch(`${HF_HUB}/api/whoami-v2`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
	const who = (await res.json().catch(() => null)) as { type?: string; id?: string; name?: string } | null;
	if (!res.ok || !who?.name || !validHuggingFaceName(who.name)) {
		throw new StorageConnectError("provider", `Hugging Face did not say whose sign-in this is (${res.status}).`);
	}
	const stored: StoredSignIn = { v: 2, namespace: who.name, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
	return {
		// Not the id of a keys connection (an S3 key id, "HFAK…"), so both can be kept side by side.
		accountId: `oauth:${who.id || who.name}`,
		displayName: who.name,
		method: "oauth",
		stored,
		scopes: tokens.scopes,
		accountLogin: who.name,
	};
}

export const huggingFaceConnect: StorageConnect = {
	provider: "huggingface",

	async methods() {
		return [
			{ id: "oauth", available: Boolean(huggingFaceClientId()), startPath: HUGGINGFACE_START_PATH },
			{ id: "keys", available: true },
		];
	},

	async fromInput(input, ctx): Promise<NewStorageConnection> {
		const doFetch: FetchLike = ctx.fetch ?? ((i, init) => fetch(i, init));
		const namespace = cleanNamespace(text(input, "namespace"));
		const accessKeyId = text(input, "accessKeyId");
		const secretAccessKey = text(input, "secretAccessKey");
		if (!validHuggingFaceName(namespace)) {
			throw new StorageConnectError("invalid", "Enter your Hugging Face username, or the organization whose buckets these are.");
		}
		if (!ACCESS_KEY_ID.test(accessKeyId) || !/^[A-Za-z0-9/+=]{20,256}$/.test(secretAccessKey)) {
			if (accessKeyId.startsWith("hf_")) {
				throw new StorageConnectError(
					"invalid",
					"That is an access token, not S3 keys. At huggingface.co/settings/tokens, open the token's menu and choose Generate S3 credentials.",
				);
			}
			throw new StorageConnectError("invalid", "Enter the access key ID (it starts with HFAK) and its secret access key.");
		}
		const buckets = await listBuckets({ namespace, accessKeyId, secretAccessKey }, doFetch);
		const stored: Stored = { v: 1, namespace, accessKeyId, secretAccessKey };
		const name = text(input, "name").slice(0, 80);
		return {
			accountId: accessKeyId,
			displayName: name || `${namespace} (${buckets.length} bucket${buckets.length === 1 ? "" : "s"})`,
			method: "keys",
			stored,
			scopes: [],
			accountLogin: namespace,
		};
	},

	async credentials(stored, ctx) {
		const signIn = stored as StoredSignIn | null;
		if (signIn?.v === 2 && signIn.namespace && signIn.accessToken) {
			const creds = (token: string) => ({ huggingface: { namespace: signIn.namespace, token, sealedToken: sealHubToken(signIn.namespace, token) } });
			// No expiry said: the token is used until Hugging Face refuses it.
			if (signIn.expiresAt === null || signIn.expiresAt - Date.now() > RENEW_MS) return { creds: creds(signIn.accessToken) };
			const clientId = huggingFaceClientId();
			if (!signIn.refreshToken || !clientId) {
				if (signIn.expiresAt > Date.now() + 60_000) return { creds: creds(signIn.accessToken) };
				throw new StorageConnectError("needs_reconnect", "Your Hugging Face sign-in has run out. Connect Hugging Face again in Settings.");
			}
			let renewed: HfTokens;
			try {
				const given = ctx.fetch;
				renewed = await refreshHfToken(
					{ clientId, refreshToken: signIn.refreshToken },
					given ? (((input: URL | RequestInfo, init?: RequestInit) => given(String(input), init)) as typeof fetch) : undefined,
				);
			} catch (err) {
				// Still good for a while: use it, and try renewing again next time.
				if (signIn.expiresAt > Date.now() + 5 * 60_000) return { creds: creds(signIn.accessToken) };
				// "Hugging Face did not finish the sign-in": it answered and refused (the person removed the app's access).
				if (err instanceof Error && /did not finish the sign-in/.test(err.message)) {
					throw new StorageConnectError("needs_reconnect", "Hugging Face no longer accepts this connection. Connect Hugging Face again in Settings.");
				}
				throw new StorageConnectError("provider", "Hugging Face could not be reached to renew the connection. Try again in a minute.");
			}
			return {
				creds: creds(renewed.accessToken),
				stored: {
					v: 2,
					namespace: signIn.namespace,
					accessToken: renewed.accessToken,
					refreshToken: renewed.refreshToken ?? signIn.refreshToken,
					expiresAt: renewed.expiresAt,
				} satisfies StoredSignIn,
			};
		}
		const s = stored as Stored | null;
		if (s?.namespace && s.accessKeyId && s.secretAccessKey) {
			return { creds: { huggingface: { namespace: s.namespace, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey } } };
		}
		throw new StorageConnectError("needs_reconnect", "This Hugging Face connection can no longer be read. Connect it again.");
	},
};
