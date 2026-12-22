/**
 * Where a stored file came from, and whether it may train a model: the media_provenance record.
 *
 * Third-party output only. Files our own engines make (comfy, chrome, the desktop app) and files
 * a person uploads have no row and always pass. A file our engines make FROM an excluded file
 * gets a row of its own (derived_from) and is excluded too. A file a library row says came from a
 * third-party provider but that has no row here fails closed.
 *
 * Whether a provider's output is excluded is read from its manifest
 * (integrations/<id>/manifest.ts, provider.outputPolicy). No caller, request, setting or tool
 * argument chooses it, and the database refuses to lift it once written
 *.
 *
 * Search indexes are not training (plan, D20): excluded files are still transcribed, indexed and
 * found by face, voice and look. Nothing here is called from an indexing path.
 *
 * Until the migration is applied the table does not exist. Then a lookup finds no rows (nothing
 * of ours is refused), and recordProvenance writes nothing and returns null, which the importer
 * treats as "do not file this" (lib/generators/import.ts).
 *
 * Server only.
 *
 * ---------------------------------------------------------------------------------------------
 * INVENTORY, 2026-12-01: where media enters something that trains, fine-tunes, clones or builds
 * a reusable model of a person or voice. Searched lib/, app/ and packages/actioneditor-editor for
 * lora, fine-tune, train, dreambooth, clone, speaker embedding and mesh. There is no LoRA,
 * fine-tuning or dataset-building code in the app.
 *
 * Guarded (the server refuses an excluded input with NotTrainableError's sentence):
 *  1. POST /api/cloned-voices (app/api/cloned-voices/route.ts, POST): the one place a signed-in
 *     tab saves a Chatterbox clone, from the editor's Cloned voices section and from the tab half
 *     of ai_create_cloned_voice. Checks referenceAudioUrl and sampleUrls. 422.
 *  2. PATCH /api/cloned-voices/[voiceId] (app/api/cloned-voices/[voiceId]/route.ts, PATCH): can
 *     replace a clone's reference audio and samples. Checks both when sent. 422.
 *  3. ai_create_cloned_voice, the MCP tool (lib/mcp/tools/generation.ts; runs in a tab or box
 *     Chrome): checked at dispatchBrowserJob (lib/mcp/relay.ts) through
 *     refuseExcludedToolInputs (lib/mcp/training-inputs.ts), before a job row exists. Checks
 *     sampleUrls. The Director's call of the same tool goes through the same dispatch.
 *  4. ensureCloneVoiceFromSamples (lib/avatar/voice.ts): the clone an avatar gets from voice
 *     samples. One check covers avatar_create and avatar_update (lib/mcp/tools/avatars.ts) and
 *     POST /api/avatars and PATCH /api/avatars/[avatarId].
 *  5. Character mesh of an avatar: startAvatarMeshGeneration (lib/object/generate-mesh.ts),
 *     behind avatar_generate_mesh and POST /api/avatars/generate-mesh, and the editor_generate_mesh
 *     tool called directly (checked at dispatchBrowserJob). A rigged 3D model of a person, reused
 *     in every video that person presents. Checks the source still.
 *  6. Product mesh of an object: startObjectMeshGeneration (lib/object/generate-mesh.ts), behind
 *     object_generate_mesh and POST /api/objects/generate-mesh, and editor_generate_product_mesh
 *     called directly. Not a person or a voice; guarded because the plan lists object builds.
 *
 * Not training, not guarded:
 *  - Avatar and object rows (avatar_create, avatar_update, object_create, object_update,
 *    /api/avatars, /api/objects): a row is a list of reference stills, not a model. What our
 *    engines make from those stills is stamped as derived (below); the voice and the mesh built
 *    from them are guarded above.
 *  - avatar_set_generation_mode (lib/mcp/tools/avatars.ts): flags a generation as joined or
 *    individual clips. It builds no per-person model.
 *  - Using a clone that exists (lib/mcp/stamp-clone-audio.ts, editor_add_voiceover, talking
 *    scenes): the clone was checked when it was made.
 *  - Face, appearance, voice and look vectors, transcripts and vision passes: search indexes (D20).
 *  - Exports: GET /api/account/export (lib/account/export/sections.ts) and GET /api/media/export
 *    (lib/source/export/cloud-file.ts) hand a person their own saved data. Neither builds a set
 *    for training, and no code exports media sets for use off the platform.
 *  - Guests: clones and meshes made in guest mode stay in the browser and never reach the server.
 *    A guest has no account, so no provider key and no third-party file.
 *
 * Known gaps (first part):
 *  - A clone's reference audio is re-encoded in the tab and uploaded as a new file, so the server
 *    sees a fresh address for it. The check on sampleUrls is what holds for an honest client; a
 *    client that hides the samples is caught only where the bytes are identical and the caller
 *    hands a hash (assertTrainable's `contentSha256`). No upload path records a hash today.
 *  - A moved file's row does not follow its new address yet (storage_ref_columns, second part).
 *  - The claim path, the workers and our own dataset building are the second part of 1.5.
 *
 * DERIVATION: finalizeGeneratedMediaResult (lib/mcp/persist-generated.ts) calls stampDerived once
 * per finished job that files media. Covered: any job whose arguments carry an excluded file's
 * address when it finishes (an upscale, edit, compose, animate, talking scene or mesh that names
 * its input by URL). Not covered: inputs named only by an id (a template, avatar, object or
 * library id), so a render or export of a template that holds an excluded clip, frames a tab
 * extracts and uploads, and anything a client uploads itself.
 * ---------------------------------------------------------------------------------------------
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getIntegration } from "@/integrations/index";

export interface ProvenanceStamp {
	userId: string;
	/** The stored file's address in our storage, as the library row holds it. */
	storageRef: string;
	contentSha256?: string;
	provider: string;
	model?: string;
	jobId?: string;
	/** Rows of the inputs this file was made from; exclusion is inherited from any of them. */
	derivedFrom?: string[];
}

const TABLE = "media_provenance";
const COLUMNS = "id, storage_ref, content_sha256, provider, training_excluded, excluded_reason";
/** Addresses per lookup request: they ride in the query string. */
const REFS_PER_LOOKUP = 40;
/** The most addresses one check reads. */
const MAX_REFS = 400;
const UNKNOWN_PROVIDER_REASON = "Output of a third-party service is kept out of model training.";
const NO_RECORD_REASON = "No record of where this file came from was found, so it is treated as third-party output.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;

interface Row {
	id: string;
	storage_ref: string;
	content_sha256: string | null;
	provider: string;
	training_excluded: boolean;
	excluded_reason: string | null;
}

type DbError = { code?: string; message?: string } | null;

/** The table (or a column of it) is not in this database yet: the migration is applied separately. */
function tableMissing(error: DbError): boolean {
	if (!error) return false;
	return error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || error.code === "PGRST204";
}

/** A provider's name as a person reads it ("HeyGen"); the id when it is not one of ours. */
export function providerLabel(provider: string): string {
	return getIntegration(provider)?.label ?? provider;
}

/** The label a media row and the source previewer show for an excluded file. */
export function provenanceLabel(provider: string): string {
	return `Made with ${providerLabel(provider)}: cannot be used to train models`;
}

/** What the provider's manifest says about its output. An id that is no provider of ours is excluded. */
function policyOf(provider: string): { excluded: boolean; reason: string } {
	const policy = getIntegration(provider)?.provider?.outputPolicy;
	if (!policy) return { excluded: true, reason: UNKNOWN_PROVIDER_REASON };
	return { excluded: policy.trainingExcluded !== false, reason: policy.reason };
}

function cleanRefs(values: readonly unknown[]): string[] {
	const out = new Set<string>();
	for (const v of values) {
		if (typeof v !== "string") continue;
		const t = v.trim();
		if (t) out.add(t);
		if (out.size >= MAX_REFS) break;
	}
	return [...out];
}

/** An address without its query and fragment: a signed or cache-busted link is the same file. */
function bareRef(ref: string): string {
	const cut = ref.search(/[?#]/);
	return cut === -1 ? ref : ref.slice(0, cut);
}

function chunks<T>(list: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
	return out;
}

/**
 * Rows for these addresses (as given and without their query) and these hashes.
 * `failed` is a lookup that errored for a reason other than the table not being there yet.
 */
async function lookupRows(supabase: SupabaseClient, refs: string[], hashes: string[] = []): Promise<{ rows: Row[]; failed: boolean }> {
	const rows = new Map<string, Row>();
	let failed = false;
	const read = async (column: "storage_ref" | "content_sha256", values: string[]) => {
		for (const part of chunks(values, REFS_PER_LOOKUP)) {
			try {
				const { data, error } = await supabase.from(TABLE).select(COLUMNS).in(column, part);
				if (error) {
					if (tableMissing(error)) return;
					failed = true;
					console.error("[media-provenance] lookup failed:", error.message);
					return;
				}
				for (const row of (data ?? []) as Row[]) rows.set(row.id, row);
			} catch (e) {
				failed = true;
				console.error("[media-provenance] lookup failed:", e instanceof Error ? e.message : e);
				return;
			}
		}
	};
	const asked = [...new Set(refs.flatMap((r) => [r, bareRef(r)]))];
	if (asked.length) await read("storage_ref", asked);
	const wanted = [...new Set(hashes.filter((h) => SHA256.test(h)).map((h) => h.toLowerCase()))];
	if (wanted.length) await read("content_sha256", wanted);
	return { rows: [...rows.values()], failed };
}

/** The row that speaks for an address: an excluded one wins over one that is not. */
function rowFor(rows: Row[], ref: string): Row | null {
	const bare = bareRef(ref);
	let found: Row | null = null;
	for (const row of rows) {
		if (row.storage_ref !== ref && row.storage_ref !== bare && bareRef(row.storage_ref) !== bare) continue;
		if (row.training_excluded) return row;
		found ??= row;
	}
	return found;
}

/**
 * The fail-closed half: of these addresses, the ones the person's library says a third-party
 * provider made (lib/generators/import.ts writes `source_meta.provider` and `providerItem`).
 * `failed` when the library could not be read.
 */
async function libraryProviderOf(supabase: SupabaseClient, userId: string, refs: string[]): Promise<{ byRef: Map<string, string>; failed: boolean }> {
	const byRef = new Map<string, string>();
	if (!refs.length || !userId) return { byRef, failed: false };
	for (const part of chunks(refs, REFS_PER_LOOKUP)) {
		try {
			const { data, error } = await supabase.from("library_items").select("url, source_meta").eq("user_id", userId).in("url", part);
			if (error) {
				if (tableMissing(error)) return { byRef, failed: false };
				console.error("[media-provenance] library lookup failed:", error.message);
				return { byRef, failed: true };
			}
			for (const item of (data ?? []) as { url?: unknown; source_meta?: unknown }[]) {
				if (typeof item.url !== "string" || !item.source_meta || typeof item.source_meta !== "object") continue;
				const meta = item.source_meta as Record<string, unknown>;
				const named = typeof meta.provider === "string" ? meta.provider : "";
				const ours = named && getIntegration(named)?.provider ? named : "";
				const marked = typeof meta.providerItem === "string" || typeof meta.providerJobId === "string";
				if (ours || marked) byRef.set(item.url, ours || named || "a third-party service");
			}
		} catch (e) {
			console.error("[media-provenance] library lookup failed:", e instanceof Error ? e.message : e);
			return { byRef, failed: true };
		}
	}
	return { byRef, failed: false };
}

/**
 * Write the row for a file a third-party provider made. Exclusion comes from the provider's
 * manifest, never from the caller. Null when no row could be written (the table is not there
 * yet, or the write failed): the caller must not treat the file as stamped.
 */
export async function recordProvenance(supabase: SupabaseClient, stamp: ProvenanceStamp): Promise<{ id: string; trainingExcluded: boolean } | null> {
	const storageRef = typeof stamp.storageRef === "string" ? stamp.storageRef.trim() : "";
	const provider = typeof stamp.provider === "string" ? stamp.provider.trim() : "";
	if (!stamp.userId || !storageRef || !provider) return null;

	const policy = policyOf(provider);
	let excluded = policy.excluded;
	let reason: string | null = excluded ? policy.reason : null;
	let derivedFrom: string | null = null;

	try {
		const parents = [...new Set((stamp.derivedFrom ?? []).filter((id) => typeof id === "string" && UUID.test(id)))];
		if (parents.length) {
			const { data, error } = await supabase.from(TABLE).select(COLUMNS).in("id", parents);
			if (error) {
				if (tableMissing(error)) return null;
				// What it was made from could not be read: it keeps the stricter answer.
				console.error("[media-provenance] parent lookup failed:", error.message);
				excluded = true;
				reason = reason ?? UNKNOWN_PROVIDER_REASON;
				derivedFrom = parents[0];
			} else {
				const rows = (data ?? []) as Row[];
				const from = rows.find((r) => r.training_excluded);
				if (from) {
					excluded = true;
					reason = `Made from a file made with ${providerLabel(from.provider)}. ${from.excluded_reason ?? policyOf(from.provider).reason}`.trim();
					derivedFrom = from.id;
				} else if (rows[0]) {
					derivedFrom = rows[0].id;
				}
			}
		}

		// The same file stamped twice (a retry) keeps its first row. It can become excluded, never the reverse.
		const { data: existing, error: readError } = await supabase.from(TABLE).select(COLUMNS).eq("user_id", stamp.userId).in("storage_ref", [storageRef]);
		if (readError) {
			if (tableMissing(readError)) return null;
			console.error("[media-provenance] read before write failed:", readError.message);
			return null;
		}
		const had = ((existing ?? []) as Row[])[0];
		if (had) {
			if (excluded && !had.training_excluded) {
				const { error } = await supabase.from(TABLE).update({ training_excluded: true, excluded_reason: reason }).eq("id", had.id);
				if (error) {
					console.error("[media-provenance] could not mark a row excluded:", error.message);
					return null;
				}
				return { id: had.id, trainingExcluded: true };
			}
			return { id: had.id, trainingExcluded: had.training_excluded };
		}

		const hash = typeof stamp.contentSha256 === "string" && SHA256.test(stamp.contentSha256) ? stamp.contentSha256.toLowerCase() : null;
		const { data, error } = await supabase
			.from(TABLE)
			.insert({
				user_id: stamp.userId,
				storage_ref: storageRef,
				content_sha256: hash,
				provider,
				model: typeof stamp.model === "string" && stamp.model.trim() ? stamp.model.trim().slice(0, 200) : null,
				job_id: typeof stamp.jobId === "string" && UUID.test(stamp.jobId) ? stamp.jobId : null,
				training_excluded: excluded,
				excluded_reason: reason,
				derived_from: derivedFrom,
			})
			.select("id, training_excluded")
			.single();
		if (error || !data) {
			if (!tableMissing(error)) console.error("[media-provenance] write failed:", error?.message);
			return null;
		}
		const row = data as { id: string; training_excluded: boolean };
		return { id: row.id, trainingExcluded: row.training_excluded !== false };
	} catch (e) {
		console.error("[media-provenance] write failed:", e instanceof Error ? e.message : e);
		return null;
	}
}

export class NotTrainableError extends Error {
	/** The HTTP status a route answers with. */
	readonly status = 422;
	readonly files: { storageRef: string; provider: string; reason: string }[];
	constructor(files: { storageRef: string; provider: string; reason: string }[]) {
		super(
			`${files.length === 1 ? "This file was" : "These files were"} made with ${[...new Set(files.map((f) => providerLabel(f.provider)))].join(", ")} and cannot be used to train or clone a model.`,
		);
		this.name = "NotTrainableError";
		this.files = files;
	}
}

/** What a check found for a set of addresses. */
async function excludedAmong(
	supabase: SupabaseClient,
	userId: string,
	refs: string[],
	hashes: string[],
): Promise<{ found: Map<string, { provider: string; trainingExcluded: boolean; reason: string }>; unreadable: boolean }> {
	const found = new Map<string, { provider: string; trainingExcluded: boolean; reason: string }>();
	const { rows, failed } = await lookupRows(supabase, refs, hashes);
	const unmatched: string[] = [];
	for (const ref of refs) {
		const row = rowFor(rows, ref);
		if (row) {
			found.set(ref, {
				provider: row.provider,
				trainingExcluded: row.training_excluded,
				reason: row.training_excluded ? (row.excluded_reason ?? policyOf(row.provider).reason) : "",
			});
		} else unmatched.push(ref);
	}
	// The same bytes under a new address: the hash a caller handed names the row.
	const wanted = new Set(hashes.filter((h) => SHA256.test(h)).map((h) => h.toLowerCase()));
	for (const row of rows) {
		if (!row.training_excluded || !row.content_sha256 || !wanted.has(row.content_sha256.toLowerCase())) continue;
		if (found.get(row.storage_ref)?.trainingExcluded) continue;
		found.set(row.storage_ref, { provider: row.provider, trainingExcluded: true, reason: row.excluded_reason ?? policyOf(row.provider).reason });
	}
	// No row: a file the library says a provider made is excluded all the same.
	const library = await libraryProviderOf(supabase, userId, unmatched);
	for (const [ref, provider] of library.byRef) {
		found.set(ref, { provider, trainingExcluded: true, reason: NO_RECORD_REASON });
	}
	return { found, unreadable: failed && library.failed };
}

/**
 * Throws NotTrainableError when any of the files is excluded. Called before a job that trains,
 * clones or builds a reusable model.
 *
 * A file is found by its address, and by its bytes when the caller knows a hash
 * (`opts.contentSha256`). A file with no row passes, unless the person's library says a
 * third-party provider made it. When neither the record nor the library can be read, nothing can
 * be told apart and the check refuses with a plain error.
 */
export async function assertTrainable(supabase: SupabaseClient, userId: string, storageRefs: string[], opts: { contentSha256?: string[] } = {}): Promise<void> {
	const refs = cleanRefs(Array.isArray(storageRefs) ? storageRefs : []);
	const hashes = cleanRefs(opts.contentSha256 ?? []);
	if (!refs.length && !hashes.length) return;
	const { found, unreadable } = await excludedAmong(supabase, userId, refs, hashes);
	const files = [...found].filter(([, f]) => f.trainingExcluded).map(([storageRef, f]) => ({ storageRef, provider: f.provider, reason: f.reason }));
	if (files.length) throw new NotTrainableError(files);
	if (unreadable) throw new Error("Could not check where these files came from. Try again.");
}

/** For labels: which of these files are excluded, and why. Never throws: a label that cannot be read is no label. */
export async function provenanceFor(supabase: SupabaseClient, userId: string, storageRefs: string[]): Promise<Record<string, { provider: string; trainingExcluded: boolean; reason: string }>> {
	const refs = cleanRefs(Array.isArray(storageRefs) ? storageRefs : []);
	if (!refs.length) return {};
	const out: Record<string, { provider: string; trainingExcluded: boolean; reason: string }> = {};
	try {
		const { found } = await excludedAmong(supabase, userId, refs, []);
		for (const ref of refs) {
			const hit = found.get(ref);
			if (hit) out[ref] = hit;
		}
	} catch (e) {
		console.error("[media-provenance] label lookup failed:", e instanceof Error ? e.message : e);
	}
	return out;
}

/** Every http(s) address anywhere in a job's arguments. */
export function mediaRefsIn(value: unknown, limit = MAX_REFS): string[] {
	const out = new Set<string>();
	const walk = (v: unknown, depth: number) => {
		if (out.size >= limit || depth > 8) return;
		if (typeof v === "string") {
			if (v.length < 4096 && /^https?:\/\//i.test(v.trim())) out.add(v.trim());
		} else if (Array.isArray(v)) {
			for (const item of v) walk(item, depth + 1);
		} else if (v && typeof v === "object") {
			for (const item of Object.values(v as Record<string, unknown>)) walk(item, depth + 1);
		}
	};
	walk(value, 0);
	return [...out];
}

/**
 * Derivation: when a finished job of our own engines took an excluded file as an input, its
 * outputs get rows of their own that name it (derived_from), so they are excluded too. Inputs are
 * the addresses in the job's arguments. A job with no address in its arguments, or none with a
 * row, costs at most one lookup and writes nothing: our engines' own output stays without a row.
 * Returns how many outputs were stamped. Never throws.
 */
export async function stampDerived(supabase: SupabaseClient, opts: { userId: string; tool: string; args: unknown; outputRefs: readonly unknown[]; jobId?: string }): Promise<number> {
	try {
		const outputs = cleanRefs(opts.outputRefs);
		if (!outputs.length || !opts.userId) return 0;
		const inputs = mediaRefsIn(opts.args).filter((ref) => !outputs.includes(ref));
		if (!inputs.length) return 0;
		const { rows, failed } = await lookupRows(supabase, inputs);
		if (failed) console.error(`[media-provenance] ${opts.tool}: inputs could not be checked, outputs were not stamped as derived`);
		const from = rows.find((r) => r.training_excluded);
		if (!from) return 0;
		let stamped = 0;
		for (const storageRef of outputs) {
			const row = await recordProvenance(supabase, {
				userId: opts.userId,
				storageRef,
				provider: from.provider,
				model: opts.tool,
				...(opts.jobId ? { jobId: opts.jobId } : {}),
				derivedFrom: [from.id],
			});
			if (row) stamped++;
			else console.error(`[media-provenance] ${opts.tool}: a file made from ${providerLabel(from.provider)} output could not be stamped`);
		}
		return stamped;
	} catch (e) {
		console.error("[media-provenance] derived stamp failed:", e instanceof Error ? e.message : e);
		return 0;
	}
}
