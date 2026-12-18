/**
 * S3 buckets and prefixes. One open to the public is read with unsigned
 * ListObjectsV2 and GetObject: no app or key is involved, so this plugin is
 * its own no-app mode. A bucket that refuses an unsigned listing is read with
 * AWS keys the caller passes in (the person's own, or an assumed role's:
 * D4): requests are signed (lib/storage/providers/sigv4.ts) and
 * a file is read through a presigned address that works for an hour.
 *
 * Browser-safe: plain fetch, no env reads (integrations/AGENTS.md, reader.ts).
 *
 * Only AWS's own hosts are ever asked: the bucket and region are checked
 * against S3's naming rules and the request host is built from them, never
 * taken from the pasted link. A browser tab can read a bucket only when its
 * CORS rules allow our site; the desktop app and the server can read any
 * public bucket.
 */

import {
	type FetchLike,
	plainHttpsUrl,
	type ShareItem,
	type ShareLink,
	ShareLinkError,
	type ShareReader,
	type ShareRoot,
	type StorageProvider,
} from "@/lib/storage/providers/types";
import { type AwsKeys, awsKeyPath, presignAwsGet, signAwsRequest } from "@/lib/storage/providers/sigv4";

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z]{2}(?:-gov|-iso[a-z]*)?-[a-z]+-\d$/;
const MAX_PAGES = 20;
/** How long a presigned file address works, in seconds. */
const PRESIGN_SECONDS = 3600;

function validBucket(b: string): boolean {
	return BUCKET.test(b) && !b.includes("..") && !/^\d+\.\d+\.\d+\.\d+$/.test(b);
}

function cleanPrefix(p: string): string {
	return decodeURIComponent(p.replace(/^\/+/, ""));
}

/**
 * s3://bucket/prefix, the virtual-host and path-style https forms, and AWS
 * console links to a bucket or folder.
 */
export function parseS3ShareLink(link: string): ShareLink | null {
	const raw = link.trim();
	const s3 = raw.match(/^s3:\/\/([^/]+)\/?(.*)$/i);
	if (s3) {
		const bucket = s3[1].toLowerCase();
		return validBucket(bucket) ? { provider: "s3", url: raw, bucket, prefix: cleanPrefix(s3[2]), region: null } : null;
	}
	const u = plainHttpsUrl(raw);
	if (!u) return null;
	const host = u.hostname.toLowerCase();

	// Console: https://<region>.console.aws.amazon.com/s3/buckets/<bucket>?region=…&prefix=…
	if (/(^|\.)console\.aws\.amazon\.com$/.test(host)) {
		const m = u.pathname.match(/^\/s3\/(?:buckets|object)\/([^/?]+)/);
		if (!m) return null;
		const bucket = m[1].toLowerCase();
		const region = u.searchParams.get("region");
		if (!validBucket(bucket)) return null;
		return {
			provider: "s3",
			url: raw,
			bucket,
			prefix: u.searchParams.get("prefix") ?? "",
			region: region && REGION.test(region) ? region : null,
		};
	}

	// Path style: s3.amazonaws.com/<bucket>/…, s3.<region>.amazonaws.com/…, s3-<region>.amazonaws.com/…
	const path = host.match(/^s3(?:[.-]([a-z0-9-]+))?\.amazonaws\.com$/);
	if (path) {
		const [, bucketRaw, ...rest] = u.pathname.split("/");
		const bucket = (bucketRaw || "").toLowerCase();
		if (!validBucket(bucket)) return null;
		const region = path[1] && REGION.test(path[1]) ? path[1] : null;
		return { provider: "s3", url: raw, bucket, prefix: cleanPrefix(rest.join("/")), region };
	}

	// Virtual host: <bucket>.s3.amazonaws.com, <bucket>.s3.<region>.amazonaws.com, <bucket>.s3-<region>.amazonaws.com
	const vh = host.match(/^(.+)\.s3(?:[.-]([a-z0-9-]+))?\.amazonaws\.com$/);
	if (vh) {
		const bucket = vh[1];
		if (!validBucket(bucket)) return null;
		const region = vh[2] && REGION.test(vh[2]) ? vh[2] : null;
		return { provider: "s3", url: raw, bucket, prefix: cleanPrefix(u.pathname), region };
	}
	return null;
}

export interface S3ShareOptions {
	fetch?: FetchLike;
	/** Keys for a bucket that is not public. Without them requests are unsigned. */
	keys?: AwsKeys | null;
	/** The clock, for tests. */
	now?: () => Date;
}

function decodeXml(s: string): string {
	return s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
		.replace(/&amp;/g, "&");
}

function tag(xml: string, name: string): string | null {
	const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
	return m ? decodeXml(m[1]) : null;
}

function blocks(xml: string, name: string): string[] {
	return [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
}

export function s3ShareReader(link: Extract<ShareLink, { provider: "s3" }>, opts: S3ShareOptions = {}): ShareReader {
	const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
	let region = link.region;
	let rootPromise: Promise<ShareRoot> | null = null;

	const keys = opts.keys ?? null;
	const now = () => opts.now?.() ?? new Date();

	/** Path style for dotted buckets (their names break the TLS wildcard). */
	function target(path: string): { host: string; path: string } {
		const host = region ? `s3.${region}.amazonaws.com` : "s3.amazonaws.com";
		return link.bucket.includes(".") ? { host, path: `/${link.bucket}${path}` } : { host: `${link.bucket}.${host}`, path };
	}

	/** One request: unsigned, or signed for the region known so far (us-east-1 until S3 names another). */
	async function send(path: string, query: Record<string, string>, method: "GET" | "HEAD"): Promise<Response> {
		const t = target(path);
		if (!keys) {
			const q = Object.keys(query)
				.map((k) => `${k}=${encodeURIComponent(query[k])}`)
				.join("&");
			return doFetch(`https://${t.host}${t.path}${q ? `?${q}` : ""}`, { method });
		}
		const signed = await signAwsRequest(keys, { method, ...t, query, region: region ?? "us-east-1", service: "s3", now: now() });
		return doFetch(signed.url, { method, headers: signed.headers });
	}

	/** Follows S3's "wrong region" answer once, using the region it names. */
	async function get(path: string, query: Record<string, string> = {}, method: "GET" | "HEAD" = "GET"): Promise<Response> {
		let res = await send(path, query, method);
		if (res.status === 301 || res.status === 400 || res.status === 307) {
			const named = res.headers.get("x-amz-bucket-region");
			if (named && REGION.test(named) && named !== region) {
				region = named;
				res = await send(path, query, method);
			}
		}
		return res;
	}

	async function fail(res: Response, what: string): Promise<never> {
		const text = await res.text().catch(() => "");
		const code = tag(text, "Code") ?? "";
		if (res.status === 404 || code === "NoSuchBucket" || code === "NoSuchKey") {
			throw new ShareLinkError("not_found", `S3 says that ${code === "NoSuchBucket" ? "bucket" : "file"} does not exist.`);
		}
		if (res.status === 403) {
			throw new ShareLinkError(
				"needs_connection",
				keys
					? `These AWS keys may not read that S3 bucket${code ? ` (${code})` : ""}. They need s3:ListBucket on the bucket and s3:GetObject on its files.`
					: "That S3 bucket is not open to the public. Connect it with an access role or keys to read it.",
			);
		}
		throw new ShareLinkError("provider", `S3 ${what} failed (${res.status}${code ? ` ${code}` : ""})`);
	}

	async function listPage(prefix: string, token: string): Promise<{ items: ShareItem[]; next: string | null }> {
		const res = await get("/", {
			"list-type": "2",
			delimiter: "/",
			"max-keys": "1000",
			prefix,
			...(token ? { "continuation-token": token } : {}),
		});
		if (!res.ok) await fail(res, "listing");
		const xml = await res.text();
		const items: ShareItem[] = [];
		for (const b of blocks(xml, "CommonPrefixes")) {
			const p = tag(b, "Prefix");
			if (!p || p === prefix) continue;
			items.push({ id: p, type: "folder", name: p.slice(prefix.length).replace(/\/$/, "") });
		}
		for (const b of blocks(xml, "Contents")) {
			const key = tag(b, "Key");
			// The folder's own placeholder object.
			if (!key || key === prefix || key.endsWith("/")) continue;
			const size = tag(b, "Size");
			items.push({
				id: key,
				type: "file",
				name: key.slice(prefix.length),
				size: size ? Number(size) : undefined,
				modifiedAt: tag(b, "LastModified") ?? undefined,
			});
		}
		const truncated = tag(xml, "IsTruncated") === "true";
		return { items, next: truncated ? tag(xml, "NextContinuationToken") : null };
	}

	function root(): Promise<ShareRoot> {
		rootPromise ??= (async () => {
			const title = `${link.bucket}/${link.prefix}`;
			if (link.prefix && !link.prefix.endsWith("/")) {
				// One object, or a folder written without its slash.
				const head = await get(`/${awsKeyPath(link.prefix)}`, {}, "HEAD");
				if (head.ok) {
					const size = head.headers.get("content-length");
					const name = link.prefix.split("/").pop() || link.prefix;
					return {
						provider: "s3",
						id: link.prefix,
						type: "file",
						name,
						title,
						size: size ? Number(size) : undefined,
						mimeType: head.headers.get("content-type") ?? undefined,
						canDownload: true,
					};
				}
				const asFolder = `${link.prefix}/`;
				await listPage(asFolder, "");
				return { provider: "s3", id: asFolder, type: "folder", name: asFolder, title: `${link.bucket}/${asFolder}`, canDownload: true };
			}
			await listPage(link.prefix, "");
			return {
				provider: "s3",
				id: link.prefix,
				type: "folder",
				name: link.prefix ? link.prefix.replace(/\/$/, "").split("/").pop() || link.bucket : link.bucket,
				title,
				canDownload: true,
			};
		})();
		return rootPromise;
	}

	return {
		link,
		root,
		async list(folderId) {
			const r = await root();
			if (r.type !== "folder") return [r];
			const prefix = folderId ?? r.id;
			// Only prefixes under the link: a listing never leaves what was shared.
			if (!prefix.startsWith(r.id)) throw new ShareLinkError("not_found", "Not a folder under that S3 link.");
			const out: ShareItem[] = [];
			let token = "";
			for (let page = 0; page < MAX_PAGES; page++) {
				const { items, next } = await listPage(prefix, token);
				out.push(...items);
				if (!next) break;
				token = next;
			}
			return out;
		},
		async read(item) {
			const r = await root();
			if (!item.id.startsWith(r.id) || item.id.endsWith("/")) {
				throw new ShareLinkError("not_found", "Not a file under that S3 link.");
			}
			const t = target(`/${awsKeyPath(item.id)}`);
			if (!keys) return { url: `https://${t.host}${t.path}`, portable: true };
			// The region is known by now: root() listed or read the bucket.
			const at = now();
			return {
				url: await presignAwsGet(keys, { ...t, region: region ?? "us-east-1", expiresIn: PRESIGN_SECONDS, now: at }),
				portable: true,
				expiresAt: new Date(at.getTime() + PRESIGN_SECONDS * 1000).toISOString(),
			};
		},
	};
}

/** The S3 storage plugin, as the registry lists it (lib/storage/providers). */
export const s3Storage: StorageProvider = {
	id: "s3",
	provider: "s3",
	label: "S3",
	parseLink: parseS3ShareLink,
	levels: (creds) => ({ noApp: true, api: false, account: Boolean(creds.s3) }),
	reader(link, creds) {
		if (link.provider !== "s3") throw new ShareLinkError("unsupported", "That is not an S3 link.");
		return s3ShareReader(link, { fetch: creds.fetch, keys: creds.s3 ?? null });
	},
};
