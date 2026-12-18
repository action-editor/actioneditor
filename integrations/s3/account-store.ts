/**
 * An S3 bucket of this install's as an account store:
 * renders, exports and other
 * account files written with the install's own keys, counted against each
 * account's storage cap like our Supabase buckets.
 *
 *   ACCOUNT_STORES=s3,supabase          (S3 first, Supabase the fallback)
 *   ACCOUNT_S3_BUCKET=my-company-media
 *   ACCOUNT_S3_REGION=eu-west-2          (default us-east-1; a wrong guess is corrected by S3)
 *   ACCOUNT_S3_ACCESS_KEY_ID=…           (an IAM user with s3:PutObject, s3:GetObject,
 *   ACCOUNT_S3_SECRET_ACCESS_KEY=…        s3:DeleteObject, and s3:ListBucket for My Files)
 *   ACCOUNT_S3_PREFIX=accounts/          (optional folder inside the bucket)
 *   ACCOUNT_S3_PUBLIC_URL=https://cdn…   (optional: a public base, such as CloudFront, for reads)
 *
 * Without ACCOUNT_S3_PUBLIC_URL the bucket stays private and a file's address
 * is `/api/storage/account/<signed token>`, which makes a presigned GET (one
 * hour) at each use. A tab or box uploads straight to the bucket through a
 * presigned PUT (the bucket's CORS rules must allow PUT from this site, as
 * for exports: README.md), confirmed by core with `confirmUpload`.
 *
 * My Files on S3 is the person's folder `<prefix><user>/my-files/`
 * (./account-my-files.ts): with S3 first in ACCOUNT_STORES it holds My Files.
 *
 * Not built here: a person's own bucket as their account storage (uncounted, A3).
 *
 * Server only.
 */

import { requireAppOrigin } from "@/lib/site/app-origin";
import { signState, verifyState } from "@/lib/ghl/sso";
import type { AccountStore, AccountStored, AccountStoreRequest } from "@/lib/storage/account/types";
import type { StorageObjectRef } from "@/lib/storage/providers/writer";
import { assertStorageQuota } from "@/lib/storage/quota";
import { getServiceSupabase } from "@/lib/supabase/service";
import { MyFilesError } from "@/lib/storage/account/errors";
import { s3MyFiles, s3MyFilesFolder, s3MyFilesRoot } from "./account-my-files";
import { s3Writer } from "./writer";

export interface AccountS3Config {
	bucket: string;
	region: string | null;
	prefix: string;
	keys: { accessKeyId: string; secretAccessKey: string };
	publicUrl: string | null;
}

/** This install's bucket, or null when ACCOUNT_S3_* is not set (the store is then left out). */
export function accountS3Config(env: Record<string, string | undefined> = process.env): AccountS3Config | null {
	const bucket = env.ACCOUNT_S3_BUCKET?.trim();
	const accessKeyId = env.ACCOUNT_S3_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.ACCOUNT_S3_SECRET_ACCESS_KEY?.trim();
	if (!bucket || !accessKeyId || !secretAccessKey) return null;
	// The writer's own checks: a bucket name and a clean folder, or a clear refusal.
	const { location } = s3Writer.parseLocation({ bucket, prefix: env.ACCOUNT_S3_PREFIX ?? "" });
	const publicUrl = env.ACCOUNT_S3_PUBLIC_URL?.trim().replace(/\/+$/, "") || null;
	return {
		bucket: String(location.bucket),
		region: env.ACCOUNT_S3_REGION?.trim() || null,
		prefix: String(location.prefix ?? ""),
		keys: { accessKeyId, secretAccessKey },
		publicUrl: publicUrl && /^https:\/\//.test(publicUrl) ? publicUrl : null,
	};
}

function config(): AccountS3Config {
	const c = accountS3Config();
	if (!c) throw new Error("ACCOUNT_S3_BUCKET, ACCOUNT_S3_ACCESS_KEY_ID and ACCOUNT_S3_SECRET_ACCESS_KEY are not set.");
	return c;
}

/**
 * The writer's location for one upload: the install's folder, then the
 * caller's prefix; when S3 holds My Files, the person's My Files folder and
 * the folder asked for (a free-trial result keeps the caller's prefix).
 */
function locationFor(c: AccountS3Config, request: AccountStoreRequest) {
	if (request.myFilesHome && !request.uncounted) {
		const folder = s3MyFilesFolder(request.folderId);
		if (folder === null) throw new MyFilesError(400, "That folder cannot be used.");
		return { bucket: c.bucket, region: c.region, prefix: `${s3MyFilesRoot(c, request.userId)}${folder ? `${folder}/` : ""}` };
	}
	const sub = request.pathPrefix.replace(/^\/+|\/+$/g, "");
	return { bucket: c.bucket, region: c.region, prefix: `${c.prefix}${sub ? `${sub}/` : ""}` };
}

/** This site's own origin, as lib/storage/output-destination.ts has it. */
function appOrigin(): string {
	return requireAppOrigin({}, "S3 file links");
}

interface AccountFilePayload {
	k: 1;
	b: string;
	key: string;
}

/**
 * The address an object is read by: the public base, or a signed one of
 * ours. Bucket and key only, so the same object always has the same address
 * (a listing and the upload that made it agree, and a move can rewrite it).
 */
export function accountS3Url(c: AccountS3Config, ref: StorageObjectRef): string {
	const key = String(ref.key ?? "");
	if (c.publicUrl) return `${c.publicUrl}/${key.split("/").map(encodeURIComponent).join("/")}`;
	return `${appOrigin()}/api/storage/account/${signState({ k: 1, b: String(ref.bucket), key } satisfies AccountFilePayload)}`;
}

/** A presigned GET for a token from {@link accountS3Url}, or null when the token is not ours or the store is off. */
export async function readAccountS3File(token: string) {
	const c = accountS3Config();
	const v = verifyState<Partial<AccountFilePayload>>(token);
	if (!c || v?.k !== 1 || !v.key || v.b !== c.bucket) return null;
	return s3Writer.read({ s3: c.keys }, { bucket: c.bucket, key: v.key, region: c.region });
}

function stored(c: AccountS3Config, ref: StorageObjectRef): AccountStored {
	const r = { bucket: String(ref.bucket), key: String(ref.key), region: ref.region ?? null };
	return {
		url: accountS3Url(c, r),
		storageType: "s3",
		meta: { s3_bucket: r.bucket, s3_key: r.key, ...(r.region ? { s3_region: r.region } : {}) },
		fileId: r.key,
		// Our bucket: it counts, like Supabase's (get_user_storage_usage's store_bytes).
		ledger: { provider: "s3", store: "s3", ref: r, counted: true },
	};
}

export const s3AccountStore: AccountStore = {
	id: "s3",
	label: "S3",
	myFiles: s3MyFiles({
		config,
		rootOf: (userId) => s3MyFilesRoot(config(), userId),
		url: (ref) => accountS3Url(config(), ref),
		store: "s3",
	}),

	available() {
		return accountS3Config() !== null;
	},

	async place() {
		return { place: { store: "s3", data: {} } };
	},

	// Our bucket: the per-owner cap the caller asked for, when it asked (as Supabase).
	async checkRoom(_place, request) {
		if (request.quota) await assertStorageQuota(getServiceSupabase(), request.quota);
	},

	async upload(_place, request, file) {
		const c = config();
		const ref = await s3Writer.upload({ s3: c.keys }, locationFor(c, request), {
			name: file.pathName ?? file.name,
			contentType: file.contentType || "application/octet-stream",
			bytes: file.bytes,
		});
		return stored(c, ref);
	},

	async offerUpload(_place, request, file) {
		const c = config();
		if (request.quota) await assertStorageQuota(getServiceSupabase(), request.quota);
		const up = await s3Writer.directUpload({ s3: c.keys }, locationFor(c, request), {
			name: file.pathName ?? file.name,
			contentType: file.contentType || "application/octet-stream",
		});
		return {
			target: "put",
			upload_url: up.url,
			upload_method: "PUT",
			upload_headers: up.headers,
			file_url: accountS3Url(c, up.ref),
			ref: up.ref,
		};
	},

	async confirmUpload(ref) {
		const c = config();
		if (ref.bucket !== c.bucket) return null;
		const at = await s3Writer.stat({ s3: c.keys }, ref as StorageObjectRef);
		return at ? stored(c, ref as StorageObjectRef) : null;
	},

	async deleteObject(ref) {
		const c = config();
		if (ref.bucket !== c.bucket) throw new Error(`Not this install's bucket (${String(ref.bucket)}).`);
		await s3Writer.remove?.({ s3: c.keys }, ref as StorageObjectRef);
	},
};
