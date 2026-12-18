/**
 * One media input of a generation, read on the server for a vendor that cannot fetch it itself
 * (`ProviderSubmitContext.readInput`, lib/generators/types.ts).
 *
 * Most library files need nothing: a HighLevel address and a file in the public `post-media`
 * bucket are public and lasting, so the vendor downloads them and this answers null. Bytes are
 * read only for an address a third party cannot use for as long as a job may wait:
 *
 * - a file in this app's private bucket, or behind one of its signed addresses, under the
 *   starter's own prefix (`<userId>/…`): read with a fresh short-lived signed address, so an
 *   expired one still works. Another account's prefix is never read this way: its address is
 *   treated like any other signed address, good only for as long as it says.
 * - an address that expires (a signed address of this app's, a Box download link, a presigned
 *   S3, Google Cloud or Azure address): read through the public-only request every other copy
 *   of a stranger's address uses (readUrlBytes, lib/util/url-bytes.ts).
 *
 * Anything that is not https (`local://`, `blob:`, `data:`) lives in a browser tab or
 * behind a connection this function does not hold, and is refused with a sentence.
 *
 * No key is ever put in an address, and nothing here logs one. Throws `ProviderError` only.
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { type ProviderInputFile, ProviderError } from "@/lib/generators/types";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PRIVATE, POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";
import { readUrlBytes, UrlReadError } from "@/lib/util/url-bytes";

/** The most one input may be. An upload must fit in the run of the route that starts the job. */
export const PROVIDER_INPUT_MAX_BYTES = 100 * 1024 * 1024;

/** How long one input's read may take when the adapter does not say. */
export const PROVIDER_INPUT_TIMEOUT_MS = 20_000;

/** How long the fresh signed address for one of the starter's own private files lasts. */
const OWN_FILE_SIGN_SECONDS = 120;

/** Stand-ins for everything outside this file, under the names of what they replace. Tests only. */
export interface ProviderInputDeps {
	readUrlBytes?: typeof readUrlBytes;
	/** The hosts this app's own Supabase storage answers on. From the environment by default. */
	ownStorageHosts?: readonly string[];
	maxBytes?: number;
}

const MB = 1024 * 1024;

function ownHosts(deps: ProviderInputDeps): string[] {
	if (deps.ownStorageHosts) return deps.ownStorageHosts.map((h) => h.toLowerCase());
	const hosts: string[] = [];
	for (const raw of [process.env.PUBLIC_SUPABASE_URL, process.env.SUPABASE_URL]) {
		try {
			if (raw) hosts.push(new URL(raw).hostname.toLowerCase());
		} catch {
			// Not an address: no host to add.
		}
	}
	return hosts;
}

/** The bucket and path of an object address on this app's own storage, or null. */
function ownObject(url: URL, hosts: readonly string[]): { bucket: string; path: string; form: "public" | "sign" | "authenticated" } | null {
	if (!hosts.includes(url.hostname.toLowerCase())) return null;
	const m = /\/storage\/v1\/object\/(public|sign|authenticated)\/([^/]+)\/(.+)$/.exec(url.pathname);
	if (!m) return null;
	try {
		return { form: m[1] as "public" | "sign" | "authenticated", bucket: decodeURIComponent(m[2]), path: decodeURIComponent(m[3]) };
	} catch {
		return null;
	}
}

/**
 * Whether an https address stops working by itself: a Box download link (minutes), a signed
 * Supabase address, or one carrying a time-limited signature in its query (S3 and compatible
 * stores, Google Cloud, Azure, CloudFront).
 */
export function addressExpires(url: URL): boolean {
	const host = url.hostname.toLowerCase();
	if (host === "boxcloud.com" || host.endsWith(".boxcloud.com")) return true;
	if (/\/storage\/v1\/object\/sign\//.test(url.pathname)) return true;
	const names = new Set([...url.searchParams.keys()].map((k) => k.toLowerCase()));
	if (names.has("x-amz-signature") || names.has("x-goog-signature") || names.has("googleaccessid")) return true;
	if (names.has("sig") && names.has("se")) return true;
	return names.has("signature") && names.has("expires");
}

const NOT_READABLE = "One of the files you chose is not stored where the server can read it. Add it to your library (My Files), then choose it again.";

function readFailure(err: unknown, cap: number): ProviderError {
	if (err instanceof UrlReadError) {
		if (err.reason === "too-large") {
			return new ProviderError("invalid_request", `One of the files you chose is over ${Math.round(cap / MB)} MB, the most that can be sent on. Use a smaller file or a public link.`);
		}
		if (err.reason === "refused") return new ProviderError("invalid_request", NOT_READABLE);
		if (err.reason === "status" || err.reason === "empty") {
			return new ProviderError("invalid_request", "One of the files you chose could not be read: its link has expired or the file is gone. Choose it again from your library.");
		}
	}
	return new ProviderError("unavailable", "One of the files you chose could not be read just now. Try again.");
}

/**
 * The bytes of one media input when the vendor could not fetch its address itself, or null when
 * it can. `userId` comes from the session or the job row, never from the request.
 */
export async function readProviderInput(
	supabase: SupabaseClient,
	userId: string,
	address: string,
	opts: { timeoutMs?: number } = {},
	deps: ProviderInputDeps = {},
): Promise<ProviderInputFile | null> {
	let url: URL;
	try {
		url = new URL(String(address).trim());
	} catch {
		throw new ProviderError("invalid_request", NOT_READABLE);
	}
	if (url.protocol !== "https:") throw new ProviderError("invalid_request", NOT_READABLE);

	const read = deps.readUrlBytes ?? readUrlBytes;
	const cap = deps.maxBytes ?? PROVIDER_INPUT_MAX_BYTES;
	const timeoutMs = opts.timeoutMs ?? PROVIDER_INPUT_TIMEOUT_MS;
	const own = ownObject(url, ownHosts(deps));

	if (own) {
		// Public and lasting: the vendor reads it.
		if (own.form === "public" && own.bucket === POST_MEDIA_BUCKET_PUBLIC) return null;
		const privateOfOurs = own.bucket === POST_MEDIA_BUCKET_PRIVATE || own.bucket === POST_MEDIA_BUCKET_PUBLIC;
		if (privateOfOurs && userId && own.path.startsWith(`${userId}/`) && !own.path.split("/").includes("..")) {
			// The starter's own file: a fresh address, so a link that expired in the form still works.
			const data = await supabaseBucket(own.bucket, supabase)
				.signRead(own.path, OWN_FILE_SIGN_SECONDS)
				.then((signedUrl) => ({ signedUrl }))
				.catch(() => null);
			if (!data) {
				throw new ProviderError("invalid_request", "One of the files you chose could not be found in your storage. Choose it again from your library.");
			}
			try {
				// An address of our own, made a moment ago: read as given.
				const got = await read(data.signedUrl, { cap, timeoutMs, publicOnly: false });
				return { bytes: got.bytes, mime: got.contentType };
			} catch (err) {
				throw readFailure(err, cap);
			}
		}
		// Someone else's prefix, or a bucket this does not know: only what the address itself grants.
	}

	if (!own && !addressExpires(url)) return null;
	if (own && own.form === "public") return null;
	try {
		const got = await read(url.toString(), { cap, timeoutMs });
		return { bytes: got.bytes, mime: got.contentType };
	} catch (err) {
		throw readFailure(err, cap);
	}
}
