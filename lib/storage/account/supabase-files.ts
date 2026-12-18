/**
 * Our Supabase Storage buckets, for everything that is not an account file
 * going through the chain:
 * worker caches, hosted captions, staged imports, source bundles, and the
 * places that read, sign or delete a file the ledger says is in our buckets.
 *
 * Only this folder (and lib/storage/post-media.ts) may call `supabase.storage`: the rule
 * "only account storage calls Supabase Storage" in scripts/import-boundaries.json.
 * Whatever the file is for (its path, its cap, its ledger row) stays the
 * caller's; this only speaks to Supabase.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";

type Client = Pick<SupabaseClient, "storage">;

/** A Supabase Storage refusal, with its message. */
export class SupabaseFilesError extends Error {
	constructor(
		readonly what: string,
		message: string,
	) {
		super(message);
		this.name = "SupabaseFilesError";
	}
}

/** Supabase Storage's "no such object", in any of the shapes it answers. */
function isNotFound(error: unknown): boolean {
	const e = (error ?? {}) as { status?: unknown; statusCode?: unknown; message?: unknown };
	return e.status === 404 || String(e.statusCode) === "404" || /not.?found|NoSuchKey/i.test(String(e.message ?? ""));
}

function fail(what: string, error: unknown): SupabaseFilesError {
	const message = (error as { message?: unknown } | null)?.message;
	// Supabase's own words, as callers showed them before; `what` says which call.
	return new SupabaseFilesError(what, typeof message === "string" && message ? message : String(error ?? "no answer"));
}

/** The public address of an object in a public bucket (no request made). */
export function supabasePublicUrl(bucket: string, path: string): string {
	const base = (process.env.PUBLIC_SUPABASE_URL ?? "").replace(/\/+$/, "");
	return `${base}/storage/v1/object/public/${bucket}/${path}`;
}

export interface SupabaseBucket {
	readonly name: string;
	/** Write bytes at `path`. `upsert` replaces a file already there (default: refuse). */
	upload(path: string, bytes: ArrayBuffer | Uint8Array | Blob, opts?: { contentType?: string; upsert?: boolean; cacheControl?: string }): Promise<void>;
	/** The object's bytes, or null when there is none at `path`. */
	read(path: string): Promise<Uint8Array | null>;
	/** An address a browser or a box PUTs the bytes to, and its token. */
	signUpload(path: string): Promise<{ signedUrl: string; token: string }>;
	/** A read address that works for `seconds`. */
	signRead(path: string, seconds: number): Promise<string>;
	/** Read addresses for several paths: path → address, missing ones left out. */
	signReads(paths: readonly string[], seconds: number): Promise<Map<string, string>>;
	/** Move an object within the bucket (refused when `to` exists). */
	move(from: string, to: string): Promise<void>;
	/** Delete objects; a path that is not there is not an error. */
	remove(paths: readonly string[]): Promise<void>;
	/** The object as text (small files: staged JSON). */
	text(path: string): Promise<string>;
	/** The object's bytes as a stream. */
	download(path: string, opts?: { signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>;
	/** One page of a folder's entries. */
	list(
		folder: string,
		opts?: { limit?: number; offset?: number; search?: string; sortBy?: { column: string; order: "asc" | "desc" } },
	): Promise<Array<{ name: string; id: string | null; updated_at: string | null; created_at: string | null; metadata?: Record<string, unknown> | null }>>;
	/** The public address (public buckets only; no request made). */
	publicUrl(path: string): string;
}

/** One of our buckets. `client` for tests and for callers holding their own client. */
export function supabaseBucket(name: string, client: Client = getServiceSupabase()): SupabaseBucket {
	const files = () => client.storage.from(name);
	return {
		name,
		async upload(path, bytes, opts) {
			const { error } = await files().upload(path, bytes, {
				contentType: opts?.contentType,
				upsert: opts?.upsert ?? false,
				...(opts?.cacheControl ? { cacheControl: opts.cacheControl } : {}),
			});
			if (error) throw fail(`upload ${name}/${path}`, error);
		},
		async read(path) {
			const { data, error } = await files().download(path);
			if (error) {
				if (isNotFound(error)) return null;
				throw fail(`get ${name}/${path}`, error);
			}
			return data ? new Uint8Array(await data.arrayBuffer()) : null;
		},
		async signUpload(path) {
			const { data, error } = await files().createSignedUploadUrl(path);
			if (error || !data?.signedUrl) throw fail(`sign upload ${name}/${path}`, error ?? "no address");
			return { signedUrl: data.signedUrl, token: data.token };
		},
		async signRead(path, seconds) {
			const { data, error } = await files().createSignedUrl(path, seconds);
			if (error || !data?.signedUrl) throw fail(`sign read ${name}/${path}`, error ?? "no address");
			return data.signedUrl;
		},
		async signReads(paths, seconds) {
			const out = new Map<string, string>();
			if (paths.length === 0) return out;
			const { data, error } = await files().createSignedUrls([...paths], seconds);
			if (error) throw fail(`sign reads ${name}`, error);
			for (const s of data ?? []) if (s?.path && s.signedUrl) out.set(s.path, s.signedUrl);
			return out;
		},
		async move(from, to) {
			const { error } = await files().move(from, to);
			if (error) throw fail(`move ${name}/${from}`, error);
		},
		async remove(paths) {
			if (paths.length === 0) return;
			const { error } = await files().remove([...paths]);
			if (error) throw fail(`remove ${name}`, error);
		},
		async text(path) {
			const { data, error } = await files().download(path);
			if (error || !data) throw fail(`download ${name}/${path}`, error ?? "no body");
			return data.text();
		},
		async download(path, opts) {
			const { data, error } = await files()
				.download(path, undefined, opts?.signal ? { signal: opts.signal } : undefined)
				.asStream();
			if (error || !data) throw fail(`download ${name}/${path}`, error ?? "no body");
			return data;
		},
		async list(folder, opts) {
			const { data, error } = await files().list(folder, opts);
			if (error) throw fail(`list ${name}/${folder}`, error);
			return (data ?? []) as Awaited<ReturnType<SupabaseBucket["list"]>>;
		},
		publicUrl(path) {
			return supabasePublicUrl(name, path);
		},
	};
}
