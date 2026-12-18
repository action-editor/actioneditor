/**
 * Blobs inside a job's arguments and results. A sender names a blob it sent as
 * the string nl-blob:<sha256>; the node that runs the job swaps that for an
 * address its own worker can read, and names files the job made the same way.
 */

/** An argument written as nl-blob:<sha256> is a blob the sender sent with the job. */
export const BLOB_ARG = /^nl-blob:([0-9a-f]{64})$/;

export function blobArg(sha256: string): string {
	return `nl-blob:${sha256}`;
}

/** Replaces nl-blob:<sha> strings anywhere in a value. */
export function mapBlobArgs(value: unknown, to: (sha: string) => string): unknown {
	if (typeof value === "string") {
		const m = BLOB_ARG.exec(value);
		return m ? to(m[1]) : value;
	}
	if (Array.isArray(value)) return value.map((v) => mapBlobArgs(v, to));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapBlobArgs(v, to)]));
	return value;
}

/** Every blob: address in a value (files a browser tool made and left in its tab). */
export function blobUrlsIn(value: unknown, out = new Set<string>()): Set<string> {
	if (typeof value === "string" && value.startsWith("blob:")) out.add(value);
	else if (Array.isArray(value)) for (const v of value) blobUrlsIn(v, out);
	else if (value && typeof value === "object") for (const v of Object.values(value)) blobUrlsIn(v, out);
	return out;
}
