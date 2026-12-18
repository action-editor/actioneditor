import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { searchTranscripts } from "@/lib/source/transcript-search";
import { type OwnSharedStorageListing, ownSharedStorageListing } from "@/lib/media/access";
import { MAX_LIMIT } from "@/lib/media/search/fuse";
import { anyWordTerms, fileMatchArg, filterByFileMatch, mediaSearch } from "@/lib/media/search/search";
import { recentReachableKeys } from "@/lib/media/search/reachable";
import type { FileResult, MediaSearchOutput } from "@/lib/media/search/types";
import { fileIndexReadEnabled, fileIndexTrustMs, findIndexedTreeFilesByName, ghlIndexScope } from "@/lib/storage/provider-file-index";
import {
	countMomentsByFile,
	MOMENT_LIMIT,
	MOMENT_SOURCES,
	unlistedFiles,
	withCoverage,
	withMomentCounts,
} from "./moments";
import { requireSharedGhlLocationId, sharedGhlLocationId } from "@/lib/ghl/shared-location";

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const GHL_API_VERSION = "2021-07-28";

/**
 * GET /api/media/search?q=...
 *
 * Federated media search across every source the current user can reach:
 *   - all accessible GoHighLevel locations (owned + shared), via medias/files
 *   - the user's shared "My Files" folder in the shared GHL location
 *
 * Results are merged into a single list and tagged with their originating
 * account so the editor can import any of them.
 *
 * Two opt-in widenings, both off by default so existing callers are unaffected:
 *
 *   `kinds=media,document` also returns text documents (pdf/txt/md/…), which the
 *   pipeline Sources tab can select even though the editor's importer cannot.
 *
 *   `transcripts=1` also matches on what was *said* in a file rather than its
 *   name, via lib/source/transcript-search. Those hits carry `matchedOn:
 *   "transcript"` and a snippet.
 *
 * Moments. Beside the name search, lib/media/search looks inside the files the
 * caller can reach (words said, vision captions, on-screen text, object and
 * entity tags) and the time-ranged hits come back as top-level `moments`, best
 * first. A result whose file has some carries `momentCount` (how many of
 * `moments` are in it); a file found only that way is listed after the others
 * with `matchedOn: "moment"`. The pass settles on its own, so its failure
 * leaves the name results standing with `moments: []`. `moments=0` skips it,
 * for pickers that can only take files from HighLevel and My Files.
 *
 *   A result the search could measure carries `coverage` (0..1 of the file that
 *   captions, on-screen text or tags matched) and `durationSec`, and
 *   `coverageCounts` says how many files are mostly the query. `fileMatch=mostly`
 *   lists only those, most covered first; `fileMatch=contains` the rest.
 *
 *   `fileIds` (comma-separated provider file ids) or `pipelineId` makes it a
 *   search inside those files. The provider name searches cannot be narrowed
 *   that way, so they are skipped and the moments pass matches names within
 *   the scope itself. `momentLimit` asks such a search for more moments.
 *
 *   `pass=moments` is the look inside files on its own: no provider name or
 *   transcript-list search, and every file it found comes back as a row, with
 *   `coverageByFile` (keyed `provider::fileId`). A list that asks for names
 *   first (`moments=0`) and this second shows the names without waiting for
 *   the slower look inside, and merges the two by file.
 *
 * Response shape:
 *   { results: MediaSearchResult[], moments: MomentHit[] }
 */

type MediaType = "video" | "image" | "audio" | "document";

interface MediaSearchResult {
	/** Stable unique id across the merged list. */
	id: string;
	source: "ghl" | "shared";
	/** GHL location_id | shared location id. */
	accountId: string;
	accountName: string;
	owned: boolean;
	fileId: string;
	name: string;
	mediaType: MediaType;
	size?: number;
	/** Direct URL when available. */
	url?: string | null;
	thumbnailUrl?: string | null;
	/**
	 * Why this file is in the list. Absent means "name", for older callers.
	 * "moment": only the moments pass found it.
	 */
	matchedOn?: "name" | "transcript" | "moment";
	/** Transcript text around the match, or the best moment's, for the other kinds. */
	snippet?: string;
	/**
	 * Sources-accordion provider for this hit, so the pipeline Sources tab can
	 * select a result without re-deriving it from `source`.
	 */
	provider?: string;
	/** How many of the response's `moments` are in this file. Absent when none. */
	momentCount?: number;
	/** 0..1 of the file that captions, on-screen text or tags matched. */
	coverage?: number;
	durationSec?: number;
}

const VIDEO_EXT = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v", "mpg", "mpeg"]);
const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "heic", "avif"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "aac", "ogg", "flac", "opus"]);
const DOCUMENT_EXT = new Set([
	"pdf", "txt", "md", "markdown", "rtf", "doc", "docx",
	"csv", "tsv", "json", "srt", "vtt",
]);

/** Per-source cap so a single account can't dominate or slow the response. */
const PER_SOURCE_LIMIT = 20;

/**
 * A search inside named files can ask for more moments, up to the search's own
 * cap: a list merged into ranges of time loses the end of a long range otherwise.
 */
function scopedMomentLimit(raw: string | null): number {
	const n = Number(raw);
	return raw && Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_LIMIT) : MOMENT_LIMIT;
}

function guessMediaType(name: string, contentType?: string): MediaType | null {
	const ct = (contentType || "").toLowerCase();
	if (ct.startsWith("video/")) return "video";
	if (ct.startsWith("image/")) return "image";
	if (ct.startsWith("audio/")) return "audio";
	if (ct.startsWith("text/") || ct === "application/pdf") return "document";

	const ext = (name.split(".").pop() || "").toLowerCase();
	if (VIDEO_EXT.has(ext)) return "video";
	if (IMAGE_EXT.has(ext)) return "image";
	if (AUDIO_EXT.has(ext)) return "audio";
	if (DOCUMENT_EXT.has(ext)) return "document";
	return null;
}

/**
 * The Sources-accordion provider name for a search result's origin. The tab
 * keys selections on this, and "shared" vs "ghl" is not a distinction its
 * provider vocabulary makes.
 */
function providerForSource(source: MediaSearchResult["source"]): string {
	if (source === "ghl") return "HighLevel";
	return "SharedStorage";
}

/** The list's `source` for a Sources-accordion provider; all but HighLevel count as "shared". */
function resultSourceFor(provider: string): MediaSearchResult["source"] {
	if (provider === "HighLevel") return "ghl";
	return "shared";
}

export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const params = request.nextUrl.searchParams;
	const q = (params.get("q") || "").trim();
	if (!q) {
		return Response.json({ results: [], moments: [] });
	}

	const kinds = new Set(
		(params.get("kinds") || "media")
			.split(",")
			.map((k) => k.trim())
			.filter(Boolean),
	);
	const wantDocuments = kinds.has("document") || kinds.has("documents");
	const wantTranscripts = params.get("transcripts") === "1";
	const wantMoments = params.get("moments") !== "0";
	const pipelineId = (params.get("pipelineId") || "").trim();
	const fileIds = [
		...new Set(
			(params.get("fileIds") || "")
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean),
		),
	];
	// A search inside named files or one pipeline: HighLevel and My Files
	// name searches cannot be narrowed to those, so only the moments pass runs.
	const scoped = fileIds.length > 0 || pipelineId.length > 0;
	// The second half of a two-step search: the caller already has the names.
	const insideOnly = !scoped && params.get("pass") === "moments";
	const skipNames = scoped || insideOnly;
	const fileMatch = fileMatchArg(params.get("fileMatch"));

	const supabase = getServiceSupabase();
	const myFiles: MyFilesState = {};
	// `refresh=1` (the Refresh press) asks HighLevel now, whatever our index says.
	const ownShared = ownSharedStorageWalk(supabase, userId, myFiles, params.get("refresh") === "1");

	// When nothing in one file has every word of a typed phrase, it looks for any of them.
	const oneFile = fileIds.length === 1;
	const runMoments = (text: string) =>
		mediaSearch(
			supabase,
			userId,
			{
				q: text,
				...(pipelineId ? { pipelineId } : {}),
				...(fileIds.length > 0 ? { fileIds } : {}),
				...(fileMatch ? { fileMatch } : {}),
				// In a scope nothing else matches names, so this pass does.
				sources: scoped ? ["name", ...MOMENT_SOURCES] : MOMENT_SOURCES,
				// A filter is asked for across many files, so it gets the search's own cap.
				limit: fileMatch ? MAX_LIMIT : scoped ? scopedMomentLimit(params.get("momentLimit")) : MOMENT_LIMIT,
			},
			// The whole listing, so a My Files that could not be listed is named in notSearched.
			{ ownSharedStorageListing: () => ownShared(), listReachableKeys: recentReachableKeys },
		);
	let anyWord = false;
	const momentsPass: Promise<MediaSearchOutput | null> = wantMoments
		? runMoments(q).then(async (found) => {
				const terms = oneFile && found.moments.length === 0 ? anyWordTerms(q) : [];
				if (terms.length === 0) return found;
				anyWord = true;
				return runMoments(terms.join(" or "));
			})
		: Promise.resolve(null);

	// Resolve everything the user can search in parallel groups. The moments
	// pass settles on its own, so a failure there (a pipeline the caller cannot
	// open, a matcher's query) never takes the name search down with it.
	const [
		[ghlResults, sharedResults, transcriptResults],
		[momentsSettled],
	] = await Promise.all([
		Promise.all([
			skipNames
				? ([] as MediaSearchResult[])
				: searchGhlLocations(supabase, userId, q, params.get("refresh") === "1").catch((err) => {
						console.warn("[media-search] GHL search failed:", err);
						return [] as MediaSearchResult[];
					}),
			skipNames
				? ([] as MediaSearchResult[])
				: searchSharedStorage(ownShared().then((listing) => listing.files), q).catch((err) => {
						console.warn("[media-search] Shared storage search failed:", err);
						return [] as MediaSearchResult[];
					}),
			wantTranscripts && !skipNames
				? searchTranscriptText(supabase, userId, q)
				: Promise.resolve([] as MediaSearchResult[]),
		]),
		Promise.allSettled([momentsPass]),
	]);

	let found: MediaSearchOutput | null = null;
	if (momentsSettled.status === "fulfilled") {
		found = momentsSettled.value;
	} else {
		console.warn("[media-search] Moments search failed:", momentsSettled.reason);
	}
	const moments = found?.moments ?? [];

	const named = [...ghlResults, ...sharedResults]
		.filter((r) => r.mediaType !== "document" || wantDocuments)
		.map((r) => ({
			...r,
			matchedOn: "name" as const,
			provider: providerForSource(r.source),
		}));

	// A file whose name matched is already the stronger hit; don't list it twice
	// because its transcript matched too.
	const seen = new Set(named.map((r) => `${r.accountId}::${r.fileId}`));
	const transcriptOnly = transcriptResults.filter(
		(r) => !seen.has(`${r.accountId}::${r.fileId}`),
	);

	// Rank: name matches first (prefix, then alphabetical), transcript hits after
	// — a filename match is a stronger signal of intent than a spoken word.
	const lowerQ = q.toLowerCase();
	named.sort((a, b) => {
		const aName = a.name.toLowerCase();
		const bName = b.name.toLowerCase();
		const aStarts = aName.startsWith(lowerQ) ? 0 : 1;
		const bStarts = bName.startsWith(lowerQ) ? 0 : 1;
		if (aStarts !== bStarts) return aStarts - bStarts;
		return aName.localeCompare(bName);
	});

	// Files only the moments pass found come last: something seen or shown in a
	// file is a weaker statement of intent than its name or the words said.
	const momentOnly = found
		? await momentOnlyResults(
				supabase,
				userId,
				unlistedFiles(found.results, [...named, ...transcriptOnly]),
				wantDocuments,
			).catch((err) => {
				console.warn("[media-search] Moment rows failed:", err);
				return [] as MediaSearchResult[];
			})
		: [];

	const rows = withCoverage(
		withMomentCounts([...named, ...transcriptOnly, ...momentOnly], countMomentsByFile(moments)),
		found?.coverageByFile ?? {},
	);
	return Response.json({
		results: fileMatch ? filterByFileMatch(rows, fileMatch) : rows,
		moments,
		...(found?.coverageCounts ? { coverageCounts: found.coverageCounts } : {}),
		...(insideOnly && found?.coverageByFile ? { coverageByFile: found.coverageByFile } : {}),
		...(anyWord && moments.length > 0 ? { anyWord: true } : {}),
		...(found?.notSearched?.length ? { notSearched: found.notSearched } : {}),
		...(myFilesNote(myFiles) ? { myFiles: myFilesNote(myFiles) } : {}),
	});
}

// ── Moments ─────────────────────────────────────────────────────────────────

/**
 * Rows for files the moments pass found that no name or transcript match
 * listed (in a scope, also its own name matches), named like the rest of the
 * list. Nothing here is known to be the caller's own, so none is marked `owned`.
 */
async function momentOnlyResults(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	files: FileResult[],
	wantDocuments: boolean,
): Promise<MediaSearchResult[]> {
	const kept = files
		.map((file) => ({
			file,
			mediaType: guessMediaType(file.name) ?? ("video" as const),
		}))
		.filter(({ mediaType }) => mediaType !== "document" || wantDocuments);
	if (kept.length === 0) return [];

	const needsAccountNames = kept.some(
		({ file }) => file.provider === "HighLevel",
	);
	const names = needsAccountNames
		? await loadSourceNames(supabase, userId)
		: new Map<string, string>();

	return kept.map(({ file, mediaType }): MediaSearchResult => {
		const accountId = file.sourceId ?? "";
		let accountName: string;
		if (file.provider === "SharedStorage") accountName = "My Files";
		else accountName = names.get(`${file.provider}:${accountId}`) ?? file.provider;
		return {
			id: `moment:${file.id}`,
			source: resultSourceFor(file.provider),
			accountId,
			accountName,
			owned: false,
			fileId: file.fileId,
			name: file.name,
			mediaType,
			url: file.url ?? null,
			matchedOn: file.matchedOn === "name" ? "name" : "moment",
			...(file.snippet ? { snippet: file.snippet } : {}),
			provider: file.provider,
		};
	});
}

// ── Transcript text ─────────────────────────────────────────────────────────

/**
 * Matches on transcript content, mapped into the same result shape as a name
 * match. Display names for cloud sources are resolved here because the search
 * module deliberately knows nothing about GHL locations.
 */
async function searchTranscriptText(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	q: string,
): Promise<MediaSearchResult[]> {
	try {
		const names = await loadSourceNames(supabase, userId);
		const matches = await searchTranscripts({
			supabase,
			userId,
			q,
			limit: PER_SOURCE_LIMIT,
			accountNameFor: (provider, sourceId) =>
				names.get(`${provider}:${sourceId}`) ??
				(provider === "SharedStorage" ? "My Files" : provider),
		});

		return matches.map((m): MediaSearchResult => {
			return {
				id: `transcript:${m.sourceId}:${m.fileId}`,
				source: resultSourceFor(m.provider),
				accountId: m.sourceId,
				accountName: m.accountName,
				owned: true,
				fileId: m.fileId,
				name: m.name,
				mediaType: guessMediaType(m.name, m.contentType ?? undefined) ?? "video",
				size: m.size ?? undefined,
				url: m.url ?? null,
				matchedOn: "transcript",
				snippet: m.snippet,
				provider: m.provider,
			};
		});
	} catch (err) {
		console.warn("[media-search] Transcript search failed:", err);
		return [];
	}
}

/** Display names for the caller's GHL locations. */
async function loadSourceNames(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
): Promise<Map<string, string>> {
	const out = new Map<string, string>();

	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);

	const connIds = (access ?? []).map((a) => a.connection_id);
	if (connIds.length > 0) {
		const { data: locations } = await supabase
			.from("ghl_locations")
			.select("location_id, location_name")
			.in("connection_id", connIds);
		for (const loc of locations ?? []) {
			out.set(
				`HighLevel:${loc.location_id}`,
				(loc.location_name as string) || (loc.location_id as string),
			);
		}
	}

	return out;
}

// ── GoHighLevel locations (owned + shared) ──────────────────────────────────

async function searchGhlLocations(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	q: string,
	/** The Refresh press: ask HighLevel whatever our index says. */
	fresh = false,
): Promise<MediaSearchResult[]> {
	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);
	const connIds = (access ?? []).map((a) => a.connection_id);
	if (connIds.length === 0) return [];

	// Which connections does the user own (original connector)?
	const { data: ownerRows } = await supabase
		.from("ghl_connections")
		.select("id, user_id")
		.in("id", connIds);
	const ownedConnIds = new Set(
		(ownerRows ?? []).filter((c) => c.user_id === userId).map((c) => c.id),
	);

	const { data: locations } = await supabase
		.from("ghl_locations")
		.select("id, location_id, location_name, connection_id")
		.in("connection_id", connIds)
		.eq("is_active", true);

	const hasPlaceholder = (s: string) => s.includes("{{") && s.includes("}}");
	const valid = (locations ?? []).filter((l) => {
		if (l.location_id === sharedGhlLocationId()) return false;
		if (hasPlaceholder(l.location_id || "")) return false;
		if (hasPlaceholder(l.location_name || "")) return false;
		return true;
	});

	const { getValidLocationToken } = await import("@/lib/ghl");
	const useIndex = !fresh && fileIndexReadEnabled();
	const lowerQ = q.toLowerCase();

	const perLocation = await Promise.all(
		valid.map(async (loc) => {
			try {
				const owned = ownedConnIds.has(loc.connection_id);
				const accountName = loc.location_name || loc.location_id;
				// Our own index answers when it can vouch for the whole
				// location (every folder listed in the last few minutes, and
				// nothing changed since); then HighLevel is not asked. The
				// names are matched in the database where its name index is.
				if (useIndex) {
					const indexed = await findIndexedTreeFilesByName(supabase, ghlIndexScope(userId, loc.location_id), q, {
						trustMs: fileIndexTrustMs(),
					});
					if (indexed) {
						return indexed
							.map((f): MediaSearchResult | null => {
								if (!f.name.toLowerCase().includes(lowerQ)) return null;
								const mediaType = guessMediaType(f.name, f.contentType);
								if (!mediaType) return null;
								return {
									id: `ghl:${loc.location_id}:${f.id}`,
									source: "ghl",
									accountId: loc.location_id,
									accountName,
									owned,
									fileId: f.id,
									name: f.name,
									mediaType,
									size: f.size || undefined,
									url: f.url || null,
								};
							})
							.filter((x): x is MediaSearchResult => x !== null)
							.slice(0, PER_SOURCE_LIMIT);
					}
				}
				const token = await getValidLocationToken(loc.id);
				const url = new URL(`${GHL_API_BASE}/medias/files`);
				url.searchParams.set("altType", "location");
				url.searchParams.set("altId", loc.location_id);
				url.searchParams.set("offset", "0");
				url.searchParams.set("limit", String(PER_SOURCE_LIMIT));
				url.searchParams.set("sortBy", "createdAt");
				url.searchParams.set("sortOrder", "desc");
				url.searchParams.set("query", q);
				url.searchParams.set("type", "file");

				const res = await fetch(url.toString(), {
					headers: {
						Accept: "application/json",
						Authorization: `Bearer ${token}`,
						Version: GHL_API_VERSION,
					},
				});
				if (!res.ok) return [] as MediaSearchResult[];

				const data = await res.json();

				return ((data.files ?? data.medias ?? []) as Array<Record<string, unknown>>)
					.map((f): MediaSearchResult | null => {
						if ((f.type as string) === "folder") return null;
						const name = String(f.name || f.title || "Untitled");
						const contentType = String(f.contentType || f.mimeType || "");
						const mediaType = guessMediaType(name, contentType);
						if (!mediaType) return null;
						const fileId = String(f.id || f._id || "");
						return {
							id: `ghl:${loc.location_id}:${fileId}`,
							source: "ghl",
							accountId: loc.location_id,
							accountName,
							owned,
							fileId,
							name,
							mediaType,
							size: typeof f.size === "number" ? f.size : undefined,
							url: f.url ? String(f.url) : null,
						};
					})
					.filter((x): x is MediaSearchResult => x !== null);
			} catch (err) {
				console.warn(`[media-search] GHL location ${loc.location_id} failed:`, err);
				return [] as MediaSearchResult[];
			}
		}),
	);

	return perLocation.flat();
}

// ── Shared "My Files" storage ───────────────────────────────────────────────

/**
 * HighLevel's search cannot scope My Files to one user, so the caller's own
 * subtree is walked and names are matched here. That walk is
 * `listOwnSharedStorageFiles`, shared with lib/media/access so search and the
 * per-file permission check cannot disagree about which files are yours — the
 * two disagreeing is exactly how the earlier cross-user leak happened.
 */
async function searchSharedStorage(
	ownFiles: Promise<Record<string, unknown>[]>,
	q: string,
): Promise<MediaSearchResult[]> {
	const own = await ownFiles;
	const lowerQ = q.toLowerCase();

	return own
		.map((f): MediaSearchResult | null => {
			const name = String(f.name || f.title || "Untitled");
			if (!name.toLowerCase().includes(lowerQ)) return null;
			const contentType = String(f.contentType || f.mimeType || "");
			const mediaType = guessMediaType(name, contentType);
			if (!mediaType) return null;
			const fileId = String(f.id || f._id || "");
			return {
				id: `shared:${fileId}`,
				source: "shared",
				accountId: requireSharedGhlLocationId(),
				accountName: "My Files",
				owned: true,
				fileId,
				name,
				mediaType,
				size: typeof f.size === "number" ? f.size : undefined,
				url: f.url ? String(f.url) : null,
			};
		})
		.filter((x): x is MediaSearchResult => x !== null)
		.slice(0, PER_SOURCE_LIMIT);
}

/**
 * The caller's own My Files, walked at most once per request. The name search
 * above and the moments pass's reachable set both need it, and each walk is a
 * round of HighLevel listings per folder level.
 */
function ownSharedStorageWalk(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	state: MyFilesState,
	fresh = false,
): () => Promise<OwnSharedStorageListing> {
	return () => {
		const now = Date.now();
		const held = recentWalks.get(userId);
		// A Refresh asks HighLevel once; the rest of this request reuses it.
		if (held && now - held.at < WALK_REUSE_MS && !(fresh && !state.asked)) {
			const copy = () => Object.assign(state, held.state);
			void held.walk.then(copy, copy);
			return held.walk;
		}
		state.asked = true;
		const walk = ownSharedStorageListing(supabase, userId, { fresh }).then(
			(listing) => {
				Object.assign(state, {
					fromIndex: listing.fromIndex,
					complete: listing.complete,
					asOf: listing.asOf,
				});
				return listing;
			},
			(err: unknown) => {
				// Not listed at all: the note says a file may be missing, as for a partial listing.
				Object.assign(state, { fromIndex: false, complete: false, asOf: null });
				throw err;
			},
		);
		recentWalks.set(userId, { at: now, walk, state });
		// A failed walk is not kept, so the next search tries again.
		walk.catch(() => {
			if (recentWalks.get(userId)?.walk === walk) recentWalks.delete(userId);
		});
		if (recentWalks.size > MAX_RECENT_WALKS) {
			for (const [id, entry] of recentWalks) {
				if (now - entry.at >= WALK_REUSE_MS) recentWalks.delete(id);
			}
		}
		return walk;
	};
}

/**
 * A person's My Files listing, kept on this server instance for a few
 * seconds: one search is now two requests, and each word typed is another, and
 * every one of them would otherwise list the same HighLevel folders again.
 * Search only; the per-file permission checks in lib/media/access never read it.
 */
const WALK_REUSE_MS = 30_000;
const MAX_RECENT_WALKS = 200;
const recentWalks = new Map<string, { at: number; walk: Promise<OwnSharedStorageListing>; state: MyFilesState }>();

/** How this request's My Files listing was answered, for the note under the search box. */
type MyFilesState = {
	asked?: boolean;
	fromIndex?: boolean;
	complete?: boolean;
	asOf?: number | null;
};

/** What the response says about My Files: only when the list is our own record or may be short. */
function myFilesNote(state: MyFilesState): { asOf: number | null; fromIndex: boolean; complete: boolean } | null {
	if (state.complete === undefined) return null;
	if (!state.fromIndex && state.complete) return null;
	return { asOf: state.asOf ?? null, fromIndex: state.fromIndex === true, complete: state.complete };
}

