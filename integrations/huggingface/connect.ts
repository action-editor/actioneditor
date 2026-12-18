/**
 * Connecting a person's Hugging Face account for storage:
 * their Hugging Face username
 * (or an organization's) and S3 keys. Hugging Face makes the keys from an
 * access token at huggingface.co/settings/tokens ("Generate S3 credentials");
 * they read and write as that token may. Hugging Face's sign-in has no
 * permission for buckets, so there is no sign-in here, only typed keys.
 *
 * The keys are checked before they are kept: a signed listing of the
 * owner's buckets, which Hugging Face refuses for keys it does not know.
 * Whether they may write to a bucket is proved when it is chosen as a
 * destination (./writer.ts, a test write).
 *
 * Server only by convention (core stores what this returns, encrypted).
 */

import {
	type NewStorageConnection,
	type StorageConnect,
	StorageConnectError,
} from "@/lib/storage/providers/connect";
import { signAwsRequest } from "@/lib/storage/providers/sigv4";
import type { FetchLike } from "@/lib/storage/providers/types";
import { HF_S3_HOST, HF_S3_REGION, validHuggingFaceName } from "./reader";

/** Hugging Face's S3 key ids start "HFAK". */
const ACCESS_KEY_ID = /^HFAK[A-Za-z0-9]{8,124}$/;

type Stored = { v: 1; namespace: string; accessKeyId: string; secretAccessKey: string };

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

export const huggingFaceConnect: StorageConnect = {
	provider: "huggingface",

	async methods() {
		return [{ id: "keys", available: true }];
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

	async credentials(stored) {
		const s = stored as Stored | null;
		if (s?.namespace && s.accessKeyId && s.secretAccessKey) {
			return { creds: { huggingface: { namespace: s.namespace, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey } } };
		}
		throw new StorageConnectError("needs_reconnect", "This Hugging Face connection can no longer be read. Connect it again.");
	},
};
