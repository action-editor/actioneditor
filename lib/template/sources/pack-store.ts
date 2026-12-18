/**
 * Template packs installed on this site: sending one, the owner's review and
 * what is offered (the `template_packs` table,
 * supabase/schema.sql).
 *
 * The flow is a plugin's (lib/site/plugin-review-server.ts) with less to
 * hold: a pack is one JSON document, so it arrives in the request and is kept
 * in the row. A version is `submitted` until the site's owner approves or
 * rejects it; what the owner sends is approved at once. Only approved
 * versions are offered, the newest of each pack. A pack id belongs to the
 * account that first sent it.
 *
 * Unlike a plugin, a pack is never taken from someone without an account,
 * whatever the site's submissions setting says: a row holds up to 5 MB.
 *
 * Every function takes the rows through a {@link TemplatePackRows}, so the
 * rules are tested without a database (test/template-packs.test.ts).
 * Server only.
 *
 * The migration above is in the repository but is not applied to a database
 * until the owner says so: do not apply it on your own.
 *
 * Who may send a pack is the plugin setting (`pluginSubmissions`), read by
 * the route and passed in as `mode`: there is no template-pack setting.
 */

import { createHash } from "node:crypto";
import { PLUGIN_REVIEW_NOTE_MAX, type PluginSubmitter, submissionRefusal } from "@/lib/site/plugin-review";
import type { PluginSubmissions } from "@/lib/site/plugin-directory";
import { compareTemplatePackVersions, isTemplatePackId, isTemplatePackVersion, parseTemplatePack, serializeTemplatePack, type TemplatePack } from "../packs";
import type { TemplateRequirements } from "../requires";

/** Versions waiting for review, at most. Past it new ones are refused until the owner works through them. */
export const TEMPLATE_PACK_QUEUE_MAX = 20;
/** Approved packs read for the gallery, at most. */
export const TEMPLATE_PACKS_OFFERED_MAX = 50;

export type TemplatePackReview = "submitted" | "approved" | "rejected";
export type TemplatePackReviewAction = "approve" | "reject";
export const TEMPLATE_PACK_REVIEW_ACTIONS: readonly TemplatePackReviewAction[] = ["approve", "reject"];

/** A refusal meant for the person: shown as it is. */
export class TemplatePackError extends Error {
	constructor(
		message: string,
		readonly status = 400,
		/** What the check found, one line each, when the pack itself was refused. */
		readonly problems: string[] = [],
	) {
		super(message);
		this.name = "TemplatePackError";
	}
}

/**
 * The `template_packs` table is not in this database: its migration has not
 * been applied (Postgres 42P01, or PostgREST's "not in the schema cache",
 * PGRST205). Reading what is offered treats this as no packs; sending or
 * reviewing one still fails.
 */
export class TemplatePacksNotSetUpError extends Error {
	constructor() {
		super("Template packs are not set up on this site yet.");
		this.name = "TemplatePacksNotSetUpError";
	}
}

export interface TemplatePackSummaryLine {
	id: string;
	name: string;
	ratios: string[];
	outputType: string;
	requires: TemplateRequirements;
}

/** A row without its pack. */
export interface TemplatePackMeta {
	id: string;
	version: string;
	name: string;
	author: string;
	sha256: string;
	size_bytes: number;
	summary: TemplatePackSummaryLine[];
	requires: TemplateRequirements;
	note: string | null;
	review: TemplatePackReview;
	review_notes: string | null;
	submitted_by: string | null;
	reviewed_by: string | null;
	submitted_at: string;
	reviewed_at: string | null;
}

export interface TemplatePackRow extends TemplatePackMeta {
	pack: unknown;
}

/** The rows, wherever they are kept. */
export interface TemplatePackRows {
	/** Every version of one pack, without the packs. */
	versionsOf(id: string): Promise<Pick<TemplatePackMeta, "version" | "sha256" | "submitted_by" | "review">[]>;
	waiting(): Promise<number>;
	insert(row: TemplatePackRow): Promise<void>;
	/** Every version of every pack, newest sent first, without the packs. */
	all(): Promise<TemplatePackMeta[]>;
	/** One version with its pack, or null. */
	one(id: string, version: string): Promise<TemplatePackRow | null>;
	/** Approved versions with their packs, last reviewed first. */
	approved(limit: number): Promise<TemplatePackRow[]>;
	/** Record a review. False when there is no such version. */
	setReview(id: string, version: string, patch: { review: TemplatePackReview; review_notes: string | null; reviewed_by: string; reviewed_at: string }): Promise<boolean>;
}

const META = "id, version, name, author, sha256, size_bytes, summary, requires, note, review, review_notes, submitted_by, reviewed_by, submitted_at, reviewed_at";

/** The rows in Supabase, through the service role. */
export function supabaseTemplatePackRows(): TemplatePackRows {
	const table = async () => (await import("@/lib/supabase/service")).getServiceSupabase().from("template_packs");
	const fail = (what: string, error: { message: string; code?: string } | null) => {
		if (!error) return;
		if (error.code === "42P01" || error.code === "PGRST205") throw new TemplatePacksNotSetUpError();
		throw new Error(`template packs (${what}): ${error.message}`);
	};
	return {
		async versionsOf(id) {
			const { data, error } = await (await table()).select("version, sha256, submitted_by, review").eq("id", id);
			fail("versions", error);
			return (data ?? []) as Pick<TemplatePackMeta, "version" | "sha256" | "submitted_by" | "review">[];
		},
		async waiting() {
			const { count, error } = await (await table()).select("id", { count: "exact", head: true }).eq("review", "submitted");
			fail("queue", error);
			return count ?? 0;
		},
		async insert(row) {
			const { error } = await (await table()).insert(row);
			fail("insert", error);
		},
		async all() {
			const { data, error } = await (await table()).select(META).order("submitted_at", { ascending: false }).limit(1000);
			fail("list", error);
			return (data ?? []) as unknown as TemplatePackMeta[];
		},
		async one(id, version) {
			const { data, error } = await (await table()).select(`${META}, pack`).eq("id", id).eq("version", version).maybeSingle();
			fail("read", error);
			return (data as unknown as TemplatePackRow | null) ?? null;
		},
		async approved(limit) {
			const { data, error } = await (await table()).select(`${META}, pack`).eq("review", "approved").order("reviewed_at", { ascending: false }).limit(limit);
			fail("approved", error);
			return (data ?? []) as unknown as TemplatePackRow[];
		},
		async setReview(id, version, patch) {
			const { data, error } = await (await table()).update(patch).eq("id", id).eq("version", version).select("id").maybeSingle();
			fail("review", error);
			return !!data;
		},
	};
}

/** The plugin clip kinds any template of a pack needs. */
export function packRequirements(pack: TemplatePack): TemplateRequirements {
	const clipKinds = new Set<string>();
	const plugins = new Set<string>();
	for (const template of pack.templates) {
		for (const kind of template.requires.clipKinds) clipKinds.add(kind);
		for (const plugin of template.requires.plugins) plugins.add(plugin);
	}
	return { clipKinds: [...clipKinds].sort(), plugins: [...plugins].sort() };
}

export interface TemplatePackSubmission {
	id: string;
	name: string;
	version: string;
	review: "submitted" | "approved";
	templates: number;
	requires: TemplateRequirements;
}

/**
 * Take a pack someone sent: check it, then put it in the owner's queue (or,
 * from the owner, straight among the offered packs).
 */
export async function submitTemplatePack(
	mode: PluginSubmissions,
	who: PluginSubmitter,
	json: unknown,
	note: string,
	rows: TemplatePackRows = supabaseTemplatePackRows(),
	/** A site rule about what the pack's templates need (the route passes "every clip must render anywhere"): a sentence refuses the pack with a 422. */
	refuse?: (requires: TemplateRequirements) => string | null,
): Promise<TemplatePackSubmission> {
	const refusal = submissionRefusal(mode, who);
	if (refusal === "closed") throw new TemplatePackError("This site does not take template packs.", 403);
	if (refusal === "signIn" || !who.userId) throw new TemplatePackError("Sign in to this site to send a template pack.", 401);

	const parsed = parseTemplatePack(json);
	if (!parsed.ok) throw new TemplatePackError("This is not a template pack this site can take.", 400, parsed.errors);
	const { pack } = parsed;
	const refused = refuse?.(packRequirements(pack)) ?? null;
	if (refused) throw new TemplatePackError(refused, 422);

	const earlier = await rows.versionsOf(pack.id);
	if (!who.owner && earlier.length && !earlier.some((v) => v.submitted_by && v.submitted_by === who.userId)) {
		throw new TemplatePackError(`Another person already sent a pack with the id ${pack.id}. Use your own id.`, 403);
	}
	const text = serializeTemplatePack(pack);
	const sha256 = createHash("sha256").update(text).digest("hex");
	const same = earlier.find((v) => v.version === pack.version);
	if (same) {
		throw new TemplatePackError(
			same.sha256 === sha256 ? `Version ${pack.version} of this pack was already sent.` : `Version ${pack.version} is already here with other contents. Raise the pack's version.`,
			409,
		);
	}
	if (!who.owner && (await rows.waiting()) >= TEMPLATE_PACK_QUEUE_MAX) {
		throw new TemplatePackError("This site has too many template packs waiting for review. Try again later.", 429);
	}

	const now = new Date().toISOString();
	const review = who.owner ? "approved" : "submitted";
	const requires = packRequirements(pack);
	await rows.insert({
		id: pack.id,
		version: pack.version,
		name: pack.name,
		author: pack.author,
		// Without what was worked out: it is worked out again on every read.
		pack: JSON.parse(text),
		sha256,
		size_bytes: Buffer.byteLength(text),
		summary: pack.templates.map((t) => ({ id: t.id, name: t.name, ratios: t.ratios, outputType: t.outputType, requires: t.requires })),
		requires,
		note: note.trim().slice(0, PLUGIN_REVIEW_NOTE_MAX) || null,
		review,
		review_notes: who.owner ? "Sent by the site's owner." : null,
		submitted_by: who.userId,
		reviewed_by: who.owner ? who.userId : null,
		submitted_at: now,
		reviewed_at: who.owner ? now : null,
	});
	return { id: pack.id, name: pack.name, version: pack.version, review, templates: pack.templates.length, requires };
}

/** Everything the owner reviews: every version, the waiting ones first. */
export async function templatePackReviewList(rows: TemplatePackRows = supabaseTemplatePackRows()): Promise<{ packs: TemplatePackMeta[]; waiting: number }> {
	const all = await rows.all();
	const waits = (row: TemplatePackMeta) => (row.review === "submitted" ? 0 : 1);
	const packs = [...all].sort((a, b) => waits(a) - waits(b) || a.id.localeCompare(b.id) || compareTemplatePackVersions(b.version, a.version));
	return { packs, waiting: all.filter((row) => row.review === "submitted").length };
}

/** One version's whole pack, so the owner can read it before approving it. Null when there is none. */
export async function templatePackForReview(id: string, version: string, rows: TemplatePackRows = supabaseTemplatePackRows()): Promise<TemplatePackRow | null> {
	if (!isTemplatePackId(id) || !isTemplatePackVersion(version)) return null;
	return rows.one(id, version);
}

/** Approve or reject one version. A reason is required to reject. Rejecting an approved version takes it out of the gallery. */
export async function reviewTemplatePack(
	ownerId: string,
	input: { id: string; version: string; action: TemplatePackReviewAction; note?: string | null },
	rows: TemplatePackRows = supabaseTemplatePackRows(),
): Promise<void> {
	const note = (input.note ?? "").trim().slice(0, PLUGIN_REVIEW_NOTE_MAX);
	if (!TEMPLATE_PACK_REVIEW_ACTIONS.includes(input.action)) throw new TemplatePackError("Choose approve or reject.");
	if (!isTemplatePackId(input.id) || !isTemplatePackVersion(input.version)) throw new TemplatePackError("No such version.", 404);
	if (input.action === "reject" && !note) throw new TemplatePackError("Give a reason. It is kept with the review.");
	if (input.action === "approve") {
		// What was valid when it was sent may not be under today's rules: check what is about to be offered.
		const row = await rows.one(input.id, input.version);
		if (!row) throw new TemplatePackError("No such version.", 404);
		const parsed = parseTemplatePack(row.pack);
		if (!parsed.ok) throw new TemplatePackError("This pack no longer passes the check, so it cannot be approved.", 409, parsed.errors);
	}
	const found = await rows.setReview(input.id, input.version, {
		review: input.action === "approve" ? "approved" : "rejected",
		review_notes: note || null,
		reviewed_by: ownerId,
		reviewed_at: new Date().toISOString(),
	});
	if (!found) throw new TemplatePackError("No such version.", 404);
}

/**
 * The packs people are offered: of each pack its newest approved version,
 * read through the check again. A row that no longer passes (changed by hand,
 * or written under older rules) is left out, never offered half-checked: the
 * approved version before it is offered instead.
 */
export async function offeredTemplatePacks(rows: TemplatePackRows = supabaseTemplatePackRows()): Promise<TemplatePack[]> {
	let approved: TemplatePackRow[];
	try {
		approved = await rows.approved(TEMPLATE_PACKS_OFFERED_MAX);
	} catch (err) {
		// A site whose database has no packs table offers no packs: that is not a failure.
		if (err instanceof TemplatePacksNotSetUpError) return [];
		throw err;
	}
	const byPack = new Map<string, TemplatePackRow[]>();
	for (const row of approved) {
		if (row.review !== "approved") continue;
		byPack.set(row.id, [...(byPack.get(row.id) ?? []), row]);
	}
	const out: TemplatePack[] = [];
	for (const versions of byPack.values()) {
		versions.sort((a, b) => compareTemplatePackVersions(b.version, a.version));
		for (const row of versions) {
			const parsed = parseTemplatePack(row.pack);
			// The row's own id and version are what was reviewed: a pack that names others is not it.
			if (parsed.ok && parsed.pack.id === row.id && parsed.pack.version === row.version) {
				out.push(parsed.pack);
				break;
			}
			console.warn(`[template-packs] ${row.id} ${row.version} no longer passes the check and is not offered`);
		}
	}
	return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
