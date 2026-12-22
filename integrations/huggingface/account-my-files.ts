/**
 * My Files on a person's own Hugging Face bucket, chosen in Settings for what
 * they upload (lib/storage/account/connection-store.ts): the folder they chose
 * is the root. It is S3's My Files browser (integrations/s3, which also does
 * moves and points saved work at a moved file) with this plugin's writer, its
 * listing and refs that carry the bucket's owner: over Hugging Face's
 * S3-compatible endpoint for a connection made with S3 keys, over the Hub's
 * own API for one made by signing in (./writer.ts says how each writes).
 *
 * Server only.
 */

import { s3MyFiles } from "@/integrations/s3";
import type { AccountMyFiles } from "@/lib/storage/account/types";
import type { StorageLocation, StorageObjectRef, WriterCredentials } from "@/lib/storage/providers/writer";
import { huggingFaceShareReader } from "./reader";
import { huggingFaceWriter } from "./writer";

export function huggingFaceMyFiles(opts: {
	creds: NonNullable<WriterCredentials["huggingface"]>;
	/** The destination's location: { namespace, bucket, prefix }. */
	root: StorageLocation;
	url: (ref: StorageObjectRef) => string;
	store: string;
}): AccountMyFiles {
	const namespace = opts.root.namespace || opts.creds.namespace;
	const bucket = opts.root.bucket ?? "";
	const access = "token" in opts.creds ? { token: opts.creds.token } : { keys: { accessKeyId: opts.creds.accessKeyId, secretAccessKey: opts.creds.secretAccessKey } };
	return s3MyFiles({
		config: () => ({ bucket, region: null }),
		rootOf: () => (typeof opts.root.prefix === "string" ? opts.root.prefix : ""),
		url: (ref) => opts.url(ref),
		store: opts.store,
		service: {
			writer: huggingFaceWriter,
			creds: () => ({ huggingface: opts.creds }),
			ref: { namespace },
			list: (prefix) =>
				huggingFaceShareReader(
					{ provider: "huggingface", url: `hf://buckets/${namespace}/${bucket}/${prefix}`, kind: "bucket", namespace, name: bucket, revision: null, path: prefix },
					access,
				).list(prefix),
		},
	});
}
