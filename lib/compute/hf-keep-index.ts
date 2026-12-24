/**
 * Where "Keep a copy in my Hugging Face bucket" (lib/compute/hf-studio.ts) keeps a copy of a
 * file's index results: the `index/` folder of that bucket, written with the person's own
 * Hugging Face connection. Null when the switch is off or the connection does not work.
 *
 * Server only.
 */

import { storageDefinition } from "@/lib/storage/registry";
import type { StorageLocation, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";

export const HF_KEEP_INDEX_PREFIX = "index/";

export interface HfKeepIndexPlace {
	provider: string;
	writer: StorageWriter;
	creds: WriterCredentials;
	location: StorageLocation;
	label: string;
}

/** The parts of "owner/name", or null. Pure. */
export function hfKeepBucketParts(bucket: string | null | undefined): { namespace: string; bucket: string } | null {
	const [namespace, name, ...rest] = String(bucket ?? "").split("/");
	return namespace && name && !rest.length ? { namespace, bucket: name } : null;
}

export async function hfKeepIndexPlace(userId: string): Promise<HfKeepIndexPlace | null> {
	const { hfStudioConnection } = await import("./hf-studio-call");
	const connection = await hfStudioConnection(userId);
	const at = hfKeepBucketParts(connection?.bucket);
	const writer = storageDefinition("huggingface")?.writer;
	if (!connection || !at || !writer) return null;
	return {
		provider: writer.provider,
		writer,
		creds: { huggingface: { namespace: at.namespace, token: connection.token } },
		location: { namespace: at.namespace, bucket: at.bucket, prefix: HF_KEEP_INDEX_PREFIX },
		label: `Hugging Face: ${at.namespace}/${at.bucket}/${HF_KEEP_INDEX_PREFIX.replace(/\/$/, "")}`,
	};
}
