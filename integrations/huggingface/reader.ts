/**
 * Hugging Face storage: buckets (S3-like object storage on the Hub) and
 * dataset and model repositories. A pasted link to one becomes linked media,
 * read in place.
 *
 * - Public buckets and repositories are read through the Hub's API (its tree
 *   listing and `resolve` file addresses), with no key: this plugin is its own
 *   no-app mode.
 * - A bucket the public cannot read is read with the person's Hugging Face S3
 *   keys (Settings → Storage connections), over Hugging Face's S3-compatible
 *   endpoint: ListObjectsV2 signed with SigV4 (lib/storage/providers/sigv4.ts),
 *   and each file through a presigned GET that works for an hour.
 * - Private dataset and model repositories need a Hub access token, which a
 *   connection does not hold yet: they are refused with what to do.
 *
 * Only Hugging Face's own hosts are ever asked (huggingface.co and
 * s3.hf.co): the request is built from the checked owner, name and path, never
 * taken from the pasted link. S3 requests use the path form
 * (s3.hf.co/<owner>/<bucket>/<key>), so an owner's name is never a host name.
 *
 * Browser-safe: plain fetch, no env reads (integrations/AGENTS.md, reader.ts).
 * The Hub's API and file addresses answer other sites' pages (CORS), so a
 * guest's tab can read public links too.
 */

import { type AwsKeys, awsKeyPath, presignAwsGet, signAwsRequest } from "@/lib/storage/providers/sigv4";
import {
	type FetchLike,
	plainHttpsUrl,
	type ShareItem,
	type ShareLink,
	ShareLinkError,
	type ShareRead,
	type ShareReader,
	type ShareRoot,
	type StorageProvider,
} from "@/lib/storage/providers/types";

export const HF_HUB = "https://huggingface.co";
/** Hugging Face's S3-compatible endpoint, used in its path form. */
export const HF_S3_HOST = "s3.hf.co";
/** The empty file that keeps an empty folder of a signed-in connection's bucket (writer.ts): never listed. */
export const HF_FOLDER_MARKER = ".keep";
/** The only region the endpoint answers for. */
export const HF_S3_REGION = "us-east-1";

const MAX_PAGES = 20;
/** How long a presigned file address works, in seconds. */
const PRESIGN_SECONDS = 3600;

/**
 * A user, organization, bucket or repository name: letters, digits, "-", "_"
 * and ".", starting and ending with a letter or digit, no "--" or "..", at
 * most 96 characters (the Hub's own rule for repository names).
 */
export function validHuggingFaceName(name: string): boolean {
	return /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/.test(name) && !name.includes("--") && !name.includes("..");
}

/** A path inside a bucket or repository: no empty, "." or ".." parts, no control characters. Null when it cannot be used. */
export function cleanHuggingFacePath(raw: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		return null;
	}
	const folder = /\/$/.test(decoded);
	const parts = decoded.replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.some((p) => p === "." || p === ".." || p.length > 255 || [...p].some((c) => c.charCodeAt(0) < 32))) return null;
	const path = parts.join("/");
	return path && folder ? `${path}/` : path;
}

/** Hub pages that are not a model's owner: /datasets, /spaces, /docs and the like. */
const NOT_A_MODEL_OWNER = new Set([
	"api",
	"blog",
	"buckets",
	"chat",
	"collections",
	"datasets",
	"docs",
	"enterprise",
	"join",
	"learn",
	"login",
	"models",
	"new",
	"new-bucket",
	"new-dataset",
	"new-space",
	"notifications",
	"oauth",
	"organizations",
	"papers",
	"posts",
	"pricing",
	"search",
	"settings",
	"spaces",
	"tasks",
]);

type HuggingFaceLink = Extract<ShareLink, { provider: "huggingface" }>;

function make(
	url: string,
	kind: HuggingFaceLink["kind"],
	namespace: string,
	name: string,
	revision: string | null,
	rawPath: string,
	folder: boolean,
): HuggingFaceLink | null {
	if (!validHuggingFaceName(namespace) || !validHuggingFaceName(name)) return null;
	let path = cleanHuggingFacePath(rawPath);
	if (path === null) return null;
	if (folder && path && !path.endsWith("/")) path = `${path}/`;
	const rev = kind === "bucket" ? null : revision && /^[\w.-]{1,128}$/.test(revision) ? revision : "main";
	return { provider: "huggingface", url, kind, namespace, name, revision: rev, path };
}

/**
 * The links read here:
 * - buckets: huggingface.co/buckets/<owner>/<name>[/tree/<folder>|/resolve/<file>],
 *   hf://buckets/<owner>/<name>/<path>, s3.hf.co/<owner>/<name>/<path> and
 *   <owner>.s3.hf.co/<name>/<path>;
 * - datasets: huggingface.co/datasets/<owner>/<name>[/tree|blob|resolve/<revision>/<path>]
 *   and hf://datasets/<owner>/<name>/<path>;
 * - models: huggingface.co/<owner>/<name>[/tree|blob|resolve/<revision>/<path>]
 *   and hf://models/<owner>/<name>/<path>.
 * hf.co is taken as huggingface.co.
 */
export function parseHuggingFaceLink(link: string): HuggingFaceLink | null {
	const raw = link.trim();
	const hf = raw.match(/^hf:\/\/(buckets|datasets|models)\/([^/]+)\/([^/@]+)(?:@([^/]+))?(?:\/(.*))?$/i);
	if (hf) {
		const kind = hf[1].toLowerCase() === "buckets" ? "bucket" : hf[1].toLowerCase() === "datasets" ? "dataset" : "model";
		return make(raw, kind, hf[2], hf[3], hf[4] ?? null, hf[5] ?? "", false);
	}
	const u = plainHttpsUrl(raw);
	if (!u) return null;
	const host = u.hostname.toLowerCase();
	const segs = u.pathname.split("/").filter(Boolean);

	if (host === HF_S3_HOST) {
		const [namespace, name, ...rest] = segs;
		return namespace && name ? make(raw, "bucket", namespace, name, null, rest.join("/"), u.pathname.endsWith("/")) : null;
	}
	const vh = host.match(/^([a-z0-9-]+)\.s3\.hf\.co$/);
	if (vh) {
		const [name, ...rest] = segs;
		return name ? make(raw, "bucket", vh[1], name, null, rest.join("/"), u.pathname.endsWith("/")) : null;
	}
	if (host !== "huggingface.co" && host !== "www.huggingface.co" && host !== "hf.co") return null;

	if (segs[0] === "buckets") {
		const [, namespace, name, view, ...rest] = segs;
		if (!namespace || !name) return null;
		if (!view) return make(raw, "bucket", namespace, name, null, "", true);
		if (view === "tree") return make(raw, "bucket", namespace, name, null, rest.join("/"), true);
		if (view === "resolve" || view === "blob") return rest.length ? make(raw, "bucket", namespace, name, null, rest.join("/"), false) : null;
		return null;
	}
	const kind = segs[0] === "datasets" ? "dataset" : "model";
	const [namespace, name, view, revision, ...rest] = kind === "dataset" ? segs.slice(1) : segs;
	if (!namespace || !name || (kind === "model" && NOT_A_MODEL_OWNER.has(namespace.toLowerCase()))) return null;
	if (!view) return make(raw, kind, namespace, name, null, "", true);
	if (view === "tree") return make(raw, kind, namespace, name, revision ?? null, rest.join("/"), true);
	if ((view === "resolve" || view === "blob") && revision && rest.length) return make(raw, kind, namespace, name, revision, rest.join("/"), false);
	return null;
}

export interface HuggingFaceShareOptions {
	fetch?: FetchLike;
	/** S3 keys for a bucket the public cannot read. Without them or a token only public links are read. */
	keys?: AwsKeys | null;
	/**
	 * A sign-in's access token, for a bucket the public cannot read. It goes to
	 * the Hub's own API (the S3 endpoint takes only keys) and reaches only the
	 * buckets this site's Hugging Face app made (./connect.ts).
	 */
	token?: string | null;
	/** The clock, for tests. */
	now?: () => Date;
}

function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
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

/** The "next" address of a Link header, when it stays on the Hub. */
function nextPage(res: Response): string | null {
	const m = res.headers.get("link")?.match(/<([^>]+)>\s*;\s*rel="?next"?/);
	if (!m) return null;
	try {
		const u = new URL(m[1], HF_HUB);
		return u.origin === HF_HUB ? u.href : null;
	} catch {
		return null;
	}
}

/**
 * The Hub's address for one file of a bucket or repository: it redirects a
 * public file to Hugging Face's CDN, which serves ranges and answers other
 * sites' pages.
 */
export function huggingFaceFileUrl(link: HuggingFaceLink, path: string): string {
	if (link.kind === "bucket") return `${HF_HUB}/buckets/${link.namespace}/${link.name}/resolve/${encodePath(path)}`;
	const base = link.kind === "dataset" ? `${HF_HUB}/datasets` : HF_HUB;
	return `${base}/${link.namespace}/${link.name}/resolve/${encodeURIComponent(link.revision ?? "main")}/${encodePath(path)}`;
}

type TreeEntry = { type?: string; path?: string; size?: number; uploadedAt?: string; lastCommit?: { date?: string }; contentType?: string };

export function huggingFaceShareReader(link: HuggingFaceLink, opts: HuggingFaceShareOptions = {}): ShareReader {
	const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
	const keys = link.kind === "bucket" ? (opts.keys ?? null) : null;
	const token = link.kind === "bucket" && !keys ? (opts.token ?? null) : null;
	const now = () => opts.now?.() ?? new Date();
	const what = link.kind === "bucket" ? "bucket" : link.kind === "dataset" ? "dataset" : "model";
	const title = `${link.namespace}/${link.name}`;
	let rootPromise: Promise<ShareRoot> | null = null;

	// ── The Hub's API: public links ──

	function hubTreeUrl(folder: string): string {
		const path = folder.replace(/\/$/, "");
		const tail = path ? `/${encodePath(path)}` : "";
		if (link.kind === "bucket") return `${HF_HUB}/api/buckets/${link.namespace}/${link.name}/tree${tail}?recursive=false`;
		const base = link.kind === "dataset" ? `${HF_HUB}/api/datasets` : `${HF_HUB}/api/models`;
		return `${base}/${link.namespace}/${link.name}/tree/${encodeURIComponent(link.revision ?? "main")}${tail}`;
	}

	async function hubFail(res: Response): Promise<never> {
		await res.body?.cancel().catch(() => {});
		if (res.status === 401 || res.status === 403) {
			// The Hub answers 401 for a private one and for one that does not exist.
			throw new ShareLinkError(
				link.kind === "bucket" ? "needs_connection" : "not_found",
				link.kind === "bucket"
					? token
						? "Your Hugging Face sign-in cannot read that bucket: it reaches only the buckets this site made. To read another private bucket, connect Hugging Face in Settings with S3 keys."
						: "That Hugging Face bucket is not public, or does not exist. To read a private bucket, connect Hugging Face in Settings."
					: `That Hugging Face ${what} is private or does not exist. Private ${what}s cannot be read here yet: make it public, or copy the files to a Hugging Face bucket.`,
			);
		}
		if (res.status === 404) throw new ShareLinkError("not_found", `Hugging Face says that ${what} or folder does not exist.`);
		throw new ShareLinkError("provider", `Hugging Face's listing failed (${res.status}).`);
	}

	async function hubList(folder: string): Promise<ShareItem[]> {
		const out: ShareItem[] = [];
		let url: string | null = hubTreeUrl(folder);
		for (let page = 0; url && page < MAX_PAGES; page++) {
			const res = await doFetch(url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
			if (!res.ok) await hubFail(res);
			const entries = (await res.json().catch(() => null)) as TreeEntry[] | null;
			if (!Array.isArray(entries)) throw new ShareLinkError("provider", "Hugging Face answered the listing in a way this site does not understand.");
			for (const e of entries) {
				if (typeof e.path !== "string" || !e.path) continue;
				const name = e.path.split("/").pop() || e.path;
				if (e.type === "directory") out.push({ id: `${e.path}/`, type: "folder", name });
				else if (token && name === HF_FOLDER_MARKER && e.size === 0) continue;
				else if (e.type === "file") {
					out.push({
						id: e.path,
						type: "file",
						name,
						size: typeof e.size === "number" ? e.size : undefined,
						mimeType: typeof e.contentType === "string" ? e.contentType.split(";")[0] : undefined,
						modifiedAt: e.uploadedAt ?? e.lastCommit?.date ?? undefined,
						canDownload: true,
					});
				}
			}
			url = nextPage(res);
		}
		return out;
	}

	// ── The S3 endpoint: a bucket the public cannot read ──

	function s3Path(key: string): string {
		return `/${link.namespace}/${link.name}${key ? `/${awsKeyPath(key)}` : ""}`;
	}

	async function s3Send(key: string, query: Record<string, string>, method: "GET" | "HEAD"): Promise<Response> {
		const signed = await signAwsRequest(keys as AwsKeys, {
			method,
			host: HF_S3_HOST,
			path: s3Path(key),
			query,
			region: HF_S3_REGION,
			service: "s3",
			now: now(),
		});
		return doFetch(signed.url, { method, headers: signed.headers });
	}

	async function s3Fail(res: Response): Promise<never> {
		const code = tag(await res.text().catch(() => ""), "Code") ?? "";
		if (res.status === 404) throw new ShareLinkError("not_found", "Hugging Face says that bucket or file does not exist.");
		if (res.status === 403) {
			throw new ShareLinkError(
				"needs_connection",
				code === "SignatureDoesNotMatch" || code === "InvalidAccessKeyId"
					? "Hugging Face no longer accepts your S3 keys. Make new ones at huggingface.co/settings/tokens and connect Hugging Face again."
					: "Your Hugging Face S3 keys may not read that bucket. Its owner must be you, or one of your organizations.",
			);
		}
		throw new ShareLinkError("provider", `Hugging Face's listing failed (${res.status}${code ? ` ${code}` : ""}).`);
	}

	async function s3ListPage(prefix: string, token: string): Promise<{ items: ShareItem[]; next: string | null }> {
		const res = await s3Send("", {
			"list-type": "2",
			delimiter: "/",
			"max-keys": "1000",
			prefix,
			...(token ? { "continuation-token": token } : {}),
		}, "GET");
		if (!res.ok) await s3Fail(res);
		const xml = await res.text();
		const items: ShareItem[] = [];
		for (const b of blocks(xml, "CommonPrefixes")) {
			const p = tag(b, "Prefix");
			if (!p || p === prefix) continue;
			items.push({ id: p, type: "folder", name: p.slice(prefix.length).replace(/\/$/, "") });
		}
		for (const b of blocks(xml, "Contents")) {
			const key = tag(b, "Key");
			if (!key || key === prefix || key.endsWith("/")) continue;
			const size = tag(b, "Size");
			items.push({
				id: key,
				type: "file",
				name: key.slice(prefix.length),
				size: size ? Number(size) : undefined,
				modifiedAt: tag(b, "LastModified") ?? undefined,
				canDownload: true,
			});
		}
		return { items, next: tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : null };
	}

	async function s3List(prefix: string): Promise<ShareItem[]> {
		const out: ShareItem[] = [];
		let token = "";
		for (let page = 0; page < MAX_PAGES; page++) {
			const { items, next } = await s3ListPage(prefix, token);
			out.push(...items);
			if (!next) break;
			token = next;
		}
		return out;
	}

	const listFolder = (folder: string) => (keys ? s3List(folder) : hubList(folder));

	/** One file at `path`, when there is one: a HEAD on S3, the parent folder's listing on the Hub. */
	async function fileAt(path: string): Promise<ShareRoot | null> {
		const name = path.split("/").pop() || path;
		if (keys) {
			const head = await s3Send(path, {}, "HEAD");
			if (!head.ok) return null;
			const size = head.headers.get("content-length");
			return {
				provider: "huggingface",
				id: path,
				type: "file",
				name,
				title: `${title}/${path}`,
				size: size ? Number(size) : undefined,
				mimeType: head.headers.get("content-type") ?? undefined,
				canDownload: true,
			};
		}
		const parent = path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/` : "";
		const found = (await hubList(parent)).find((i) => i.type === "file" && i.id === path);
		return found ? { ...found, provider: "huggingface", title: `${title}/${path}` } : null;
	}

	function root(): Promise<ShareRoot> {
		rootPromise ??= (async () => {
			const folderRoot = (prefix: string): ShareRoot => ({
				provider: "huggingface",
				id: prefix,
				type: "folder",
				name: prefix ? prefix.replace(/\/$/, "").split("/").pop() || link.name : link.name,
				title: `${title}${prefix ? `/${prefix}` : ""}`,
				canDownload: true,
			});
			if (link.path && !link.path.endsWith("/")) {
				// One file, or a folder written without its slash.
				const file = await fileAt(link.path);
				if (file) return file;
				await listFolder(`${link.path}/`);
				return folderRoot(`${link.path}/`);
			}
			await listFolder(link.path);
			return folderRoot(link.path);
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
			// Only folders under the link: a listing never leaves what was shared.
			if (!prefix.startsWith(r.id) || (prefix && !prefix.endsWith("/")) || cleanHuggingFacePath(prefix) !== prefix) {
				throw new ShareLinkError("not_found", "Not a folder under that Hugging Face link.");
			}
			return listFolder(prefix);
		},
		async read(item): Promise<ShareRead> {
			const r = await root();
			if (!item.id.startsWith(r.id) || item.id.endsWith("/") || cleanHuggingFacePath(item.id) !== item.id) {
				throw new ShareLinkError("not_found", "Not a file under that Hugging Face link.");
			}
			if (token) {
				// The Hub answers a private file with a redirect to a signed address on its file host.
				const res = await doFetch(huggingFaceFileUrl(link, item.id), { headers: { authorization: `Bearer ${token}` }, redirect: "manual" });
				const to = res.headers.get("location");
				await res.body?.cancel().catch(() => {});
				if (res.status >= 300 && res.status < 400 && to && /^https:\/\//.test(to)) return { url: to, portable: true };
				if (res.status === 404) throw new ShareLinkError("not_found", "Hugging Face says that file does not exist.");
				await hubFail(res);
			}
			if (!keys) return { url: huggingFaceFileUrl(link, item.id), portable: true };
			const at = now();
			return {
				url: await presignAwsGet(keys, {
					host: HF_S3_HOST,
					path: s3Path(item.id),
					region: HF_S3_REGION,
					expiresIn: PRESIGN_SECONDS,
					now: at,
				}),
				portable: true,
				expiresAt: new Date(at.getTime() + PRESIGN_SECONDS * 1000).toISOString(),
			};
		},
	};
}

/** The Hugging Face storage plugin, as the registry lists it (lib/storage/providers). */
export const huggingFaceStorage: StorageProvider = {
	id: "huggingface",
	provider: "huggingface",
	label: "Hugging Face",
	parseLink: parseHuggingFaceLink,
	levels: (creds) => ({ noApp: true, api: false, account: Boolean(creds.huggingface) }),
	reader(link, creds) {
		if (link.provider !== "huggingface") throw new ShareLinkError("unsupported", "That is not a Hugging Face link.");
		const hf = creds.huggingface;
		return huggingFaceShareReader(link, {
			fetch: creds.fetch,
			keys: hf && "accessKeyId" in hf ? { accessKeyId: hf.accessKeyId, secretAccessKey: hf.secretAccessKey } : null,
			token: hf && "token" in hf ? hf.token : null,
		});
	},
	/** A huggingface.co link to one file (resolve or blob), as the address that answers with its bytes when it is public. */
	directFileUrl(u) {
		if (!/^(www\.)?(huggingface\.co|hf\.co)$/.test(u.hostname.toLowerCase()) || !/\/(resolve|blob)\//.test(u.pathname)) return null;
		const link = parseHuggingFaceLink(u.href);
		return link && link.path && !link.path.endsWith("/") ? huggingFaceFileUrl(link, link.path) : null;
	},
};
