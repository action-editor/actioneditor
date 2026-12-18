/**
 * Which storage a media URL points at. Pure, so the editor can check a URL
 * without loading the server-side upload code in integrations/highlevel/shared-storage.ts.
 */


/**
 * The project ref in a legacy Supabase API key (a JWT whose payload carries
 * `ref`), or null. Only read, never trusted for auth: it names the
 * `<ref>.supabase.co` host an install's storage URLs were saved under
 * before a custom domain took over PUBLIC_SUPABASE_URL.
 */
function projectRefOfKey(key: string | undefined): string | null {
	const payload = key?.split(".")[1];
	if (!payload) return null;
	try {
		const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
		return typeof json?.ref === "string" && /^[a-z0-9]{8,40}$/.test(json.ref) ? json.ref : null;
	} catch {
		return null;
	}
}

/** Where this install's Supabase is configured: its URLs and its anon key. Tests pass their own. */
export interface OwnSupabaseConfig {
	urls?: Array<string | undefined>;
	anonKey?: string;
}

function configuredSupabase(): OwnSupabaseConfig {
	// Literal reads, so the browser bundle gets the PUBLIC_ values inlined.
	return {
		urls: [process.env.PUBLIC_SUPABASE_URL, process.env.SUPABASE_URL],
		anonKey: process.env.PUBLIC_SUPABASE_ANON_KEY,
	};
}

/**
 * The origins (`protocol//host`) this install's own Supabase answers on:
 * PUBLIC_SUPABASE_URL, SUPABASE_URL, and `https://<ref>.supabase.co`
 * when the anon key names the project (a custom domain is an alias for it).
 */
export function ownSupabaseOrigins(config: OwnSupabaseConfig = configuredSupabase()): Set<string> {
	const origins = new Set<string>();
	for (const raw of config.urls ?? []) {
		if (!raw) continue;
		try {
			origins.add(new URL(raw).origin.toLowerCase());
		} catch {
			/* not a URL: skipped */
		}
	}
	const ref = projectRefOfKey(config.anonKey);
	if (ref) origins.add(`https://${ref}.supabase.co`);
	return origins;
}

/**
 * True only for a storage object URL on this install's own Supabase
 * (`/storage/v1/object/...` on one of {@link ownSupabaseOrigins}). Stricter
 * than {@link isSupabaseUrl}, which classifies any Supabase-shaped URL: use
 * this before the server reads, signs or re-hosts a URL it was handed.
 */
export function isOwnSupabaseStorageUrl(url: string, config?: OwnSupabaseConfig): boolean {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	if (u.username || u.password) return false;
	if (!u.pathname.startsWith("/storage/v1/object/")) return false;
	return ownSupabaseOrigins(config).has(u.origin.toLowerCase());
}

/** Detect whether a URL is a Supabase storage URL. */
export function isSupabaseUrl(url: string): boolean {
	try {
		const u = new URL(url);
		return (
			u.hostname.endsWith(".supabase.co") ||
			u.hostname.endsWith(".supabase.in") ||
			u.pathname.includes("/storage/v1/object/")
		);
	} catch {
		return (
			url.includes("supabase.co/storage") || url.includes("supabase.in/storage")
		);
	}
}

function isGhlHostname(rawHostname: string): boolean {
	const hostname = rawHostname.toLowerCase();
	return (
		hostname.endsWith(".leadconnectorhq.com") ||
		hostname.endsWith(".gohighlevel.com") ||
		hostname.endsWith(".highlevel.com") ||
		// The domain itself or a name under it: a look-alike (msgsndr.com.example.org,
		// notmsgsndr.com) is someone else's host.
		hostname === "msgsndr.com" ||
		hostname.endsWith(".msgsndr.com") ||
		hostname === "filesafe.space" ||
		hostname.endsWith(".filesafe.space")
	);
}

/**
 * Hosts HighLevel serves an uploaded file's own bytes from. Uploads answered
 * with `assets.cdn.filesafe.space/{location}/media/{id}` until 2026-11-09 and
 * with `files.leadconnectorhq.com/file/{id}/{name}` from 2026-11-10; files
 * already stored keep the address they were given.
 */
export function isHighLevelFileHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	return (
		host === "filesafe.space" ||
		host.endsWith(".filesafe.space") ||
		host === "files.leadconnectorhq.com"
	);
}

const HIGHLEVEL_FILE_PATH = /^\/file\/([0-9a-f]{24})\//i;

/**
 * The HighLevel file id in a `files.leadconnectorhq.com/file/{id}/{name}`
 * address, or null. That address names the file and not its location; the
 * location is on the upload's ledger row (lib/storage/object-ledger.ts). The
 * older filesafe address is the other way round: the location, and an id that
 * is not the file id.
 */
export function highLevelFileIdFromUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const parsed = new URL(url);
		if (parsed.hostname.toLowerCase() !== "files.leadconnectorhq.com") return null;
		return HIGHLEVEL_FILE_PATH.exec(parsed.pathname)?.[1]?.toLowerCase() ?? null;
	} catch {
		return null;
	}
}

/** Detect whether a URL is already a permanent GHL / Filesafe CDN URL. */
export function isGhlUrl(url: string): boolean {
	try {
		return isGhlHostname(new URL(url).hostname);
	} catch {
		return (
			url.includes("leadconnectorhq.com") ||
			url.includes("gohighlevel.com") ||
			url.includes("highlevel.com") ||
			url.includes("msgsndr.com") ||
			url.includes("filesafe.space")
		);
	}
}

/**
 * Hosted import (`hosted=true`) will happily echo the original Google/Drive
 * URL back as `url` and still mint a media id. Storing that is a bookmark,
 * not a copy. Callers must refuse it so `ghl_url` only ever points at the CDN.
 */
export function requireGhlCdnUrl(url: string, context: string): string {
	if (!url || !isGhlUrl(url)) {
		throw new Error(
			`${context}: HighLevel did not return a CDN URL (${url || "empty"}), so the file was not copied onto storage`,
		);
	}
	return url;
}

/** Check if a URL needs migration (is Supabase, not GHL). */
export function urlNeedsMigration(url: string | undefined | null): boolean {
	if (!url) return false;
	// blob: and data: URLs are local — no migration needed
	if (url.startsWith("blob:") || url.startsWith("data:")) return false;
	// Already a GHL URL — no migration needed
	if (isGhlUrl(url)) return false;
	// Supabase URLs need migration
	return isSupabaseUrl(url);
}
