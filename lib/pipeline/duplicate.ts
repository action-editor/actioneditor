/**
 * Duplicate a pipeline. The copy is a second pipeline on the same account with
 * the same setup and nothing running: Auto generation is off and After videos
 * is "Leave in review", so it does no work until its owner turns it on.
 *
 * Copied: every setting (template groups pointing at the same templates,
 * selected files, brand guide, rules, publishing profiles, avatars, objects,
 * voices, sets, places, schedule times), the posting rules row, storyline pins,
 * the avatar calendar from today on, and each RSS feed (paused) and website
 * source (pages waiting for a refresh).
 *
 * Not copied: collaborators, invites, the team share, the review queue, chats,
 * editor sessions, analysis indexes, the plan link, per-row template forks
 * (those copies belong to the original's rows), ingest URLs, and the items a
 * feed or website already fetched: they come back when the copied feed is
 * resumed or the site refreshed.
 *
 * Owner only. A collaborator's copy would point at another account's files,
 * avatars and templates, which stop being reachable once the share ends.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { newestRulesFirst } from "@/lib/social/posting-rules-save";

type Settings = Record<string, unknown>;

/** Sources tab providers whose files belong to a feed or site row of one pipeline. */
const FEED_PROVIDERS = new Set(["Rss", "Website"]);

export class PipelineDuplicateError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "PipelineDuplicateError";
		this.status = status;
	}
}

export interface DuplicatedSettings {
	settings: Settings;
	/** What the original had on, so the caller can say what to switch back. */
	was: { autoGeneration: boolean; afterVideos: string };
	/** Selected feed and website files left behind (see the file header). */
	droppedFeedFiles: number;
}

function rec(value: unknown): Settings {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Settings)
		: {};
}

function withoutRowForks(data: unknown): unknown {
	const d = rec(data);
	if (!Array.isArray(d.rows)) return data;
	return {
		...d,
		rows: d.rows.map((row) => {
			if (!row || typeof row !== "object") return row;
			const { templatesByRatio: _forks, ...rest } = row as Settings;
			return rest;
		}),
	};
}

function copyGroup(group: unknown): unknown {
	if (!group || typeof group !== "object") return group;
	const { ingestToken: _token, ...g } = group as Settings;
	if (g.mergeData !== undefined) g.mergeData = withoutRowForks(g.mergeData);
	if (Array.isArray(g.mergeImports)) {
		g.mergeImports = g.mergeImports.map((imp) =>
			imp && typeof imp === "object"
				? { ...(imp as Settings), data: withoutRowForks((imp as Settings).data) }
				: imp,
		);
	}
	return g;
}

function slotsClaimedAt(raw: unknown, claimedAt: string): unknown {
	if (!Array.isArray(raw)) return raw;
	return raw.map((slot) =>
		slot && typeof slot === "object" ? { ...(slot as Settings), claimedAt } : slot,
	);
}

/**
 * The copy's `generation_settings`. Pure: no ids are remapped, so template
 * groups keep pointing at the original's templates.
 */
export function duplicateGenerationSettings(
	source: unknown,
	now: Date = new Date(),
): DuplicatedSettings {
	const gen: Settings = structuredClone(rec(source));
	const claimedAt = now.toISOString();

	// ── Auto generation and Auto posting: off, and no memory of past runs. ──
	const agent = rec(gen.agent);
	const posting = rec(agent.posting);
	const afterVideos =
		typeof agent.publish === "string" && agent.publish
			? agent.publish
			: typeof posting.publish === "string" && posting.publish
				? posting.publish
				: "review";
	const was = { autoGeneration: agent.enabled === true, afterVideos };
	const {
		queuedSlot: _q,
		workGraph: _w,
		plannedItemIds: _p,
		lastWakeAt: _l,
		lastPhase: _ph,
		...agentRest
	} = agent;
	const { queuedSlot: _pq, lastWakeAt: _pl, ...postingRest } = posting;
	gen.agent = {
		...agentRest,
		enabled: false,
		publish: "review",
		autoApprove: false,
		// A slot's claim time decides who goes first when two pipelines share an
		// hour; the copy queues behind everything that was already there.
		slots: slotsClaimedAt(agentRest.slots, claimedAt),
		posting: {
			...postingRest,
			enabled: false,
			publish: "review",
			autoApprove: false,
			slots: slotsClaimedAt(postingRest.slots, claimedAt),
		},
	};

	// ── The plan link stays with the original. ──
	if (gen.socialPlan !== undefined) {
		const plan = rec(gen.socialPlan);
		const board = rec(plan.board);
		gen.socialPlan = {
			...plan,
			slug: "",
			...(plan.board && typeof plan.board === "object"
				? { board: { ...board, pipelineLinks: [] } }
				: {}),
		};
	}

	// ── Template groups: same templates, no row forks, no ingest URL. ──
	const bulk = rec(gen.bulkGenerate);
	if (gen.bulkGenerate !== undefined) {
		gen.bulkGenerate = {
			...bulk,
			...(Array.isArray(bulk.groups) ? { groups: bulk.groups.map(copyGroup) } : {}),
			...(bulk.mergeData !== undefined
				? { mergeData: withoutRowForks(bulk.mergeData) }
				: {}),
		};
		delete (gen.bulkGenerate as Settings).ingestToken;
	}

	// ── Files a feed or website fetched belong to that feed's row. ──
	let droppedFeedFiles = 0;
	const selected = rec(gen.selectedFiles);
	if (gen.selectedFiles !== undefined) {
		const kept: Settings = {};
		for (const [key, file] of Object.entries(selected)) {
			if (FEED_PROVIDERS.has(String(rec(file).provider ?? ""))) {
				droppedFeedFiles += 1;
				continue;
			}
			kept[key] = file;
		}
		gen.selectedFiles = kept;
	}

	return { settings: gen, was, droppedFeedFiles };
}

/** Every template id a group (or the legacy root) points at. */
export function groupTemplateIds(settings: Settings): string[] {
	const bulk = rec(settings.bulkGenerate);
	const ids = new Set<string>();
	const add = (map: unknown) => {
		for (const id of Object.values(rec(map))) {
			if (typeof id === "string" && id.trim()) ids.add(id);
		}
	};
	add(bulk.templatesByRatio);
	for (const g of Array.isArray(bulk.groups) ? bulk.groups : []) add(rec(g).templatesByRatio);
	return Array.from(ids);
}

/** Point every group at `idMap[old] ?? old`. */
export function remapGroupTemplates(
	settings: Settings,
	idMap: Record<string, string>,
): Settings {
	const bulk = rec(settings.bulkGenerate);
	if (settings.bulkGenerate === undefined) return settings;
	const remap = (map: unknown) =>
		Object.fromEntries(
			Object.entries(rec(map)).map(([ratio, id]) => [
				ratio,
				typeof id === "string" ? (idMap[id] ?? id) : id,
			]),
		);
	return {
		...settings,
		bulkGenerate: {
			...bulk,
			...(bulk.templatesByRatio !== undefined
				? { templatesByRatio: remap(bulk.templatesByRatio) }
				: {}),
			...(Array.isArray(bulk.groups)
				? {
						groups: bulk.groups.map((g) =>
							g && typeof g === "object"
								? { ...(g as Settings), templatesByRatio: remap(rec(g).templatesByRatio) }
								: g,
						),
					}
				: {}),
		},
	};
}

export interface DuplicatePipelineResult {
	pipeline: { id: string; name: string };
	sourcePipelineId: string;
	was: DuplicatedSettings["was"];
	copied: {
		postingRules: number;
		storylines: number;
		calendarDays: number;
		rssFeeds: number;
		websites: number;
		templates: number;
	};
	droppedFeedFiles: number;
	/** Parts that could not be copied, in plain words. The pipeline itself was made. */
	notes: string[];
}

/** Clone one template for `userId`; returns the new id. Injected in tests. */
export type CloneTemplate = (
	userId: string,
	templateId: string,
	pipelineId: string,
) => Promise<string>;

const defaultCloneTemplate: CloneTemplate = async (userId, templateId, pipelineId) => {
	const { cloneTemplateForUser } = await import(
		"@/lib/editor/template-routes"
	);
	const cloned = await cloneTemplateForUser(userId, templateId, { pipelineId });
	if (!cloned.ok) throw new Error(cloned.error);
	return (cloned.data as { id: string }).id;
};

export async function duplicatePipeline(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		actorUserId: string;
		name?: string;
		/** Give the copy its own copy of each group template. Default: same templates. */
		copyTemplates?: boolean;
		now?: Date;
		cloneTemplate?: CloneTemplate;
	},
): Promise<DuplicatePipelineResult> {
	const now = opts.now ?? new Date();
	const { data: source, error: readError } = await supabase
		.from("pipeline_configs")
		.select("id, name, user_id, generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	if (readError) throw new PipelineDuplicateError(readError.message, 500);
	if (!source) throw new PipelineDuplicateError("Pipeline not found", 404);
	const ownerId = String(source.user_id ?? "");
	if (ownerId !== opts.actorUserId) {
		throw new PipelineDuplicateError(
			"Only the pipeline's owner can duplicate it",
			403,
		);
	}
	const copy = duplicateGenerationSettings(source.generation_settings, now);

	const { data: orderRows } = await supabase
		.from("pipeline_configs")
		.select("sort_order")
		.eq("user_id", ownerId)
		.order("sort_order", { ascending: false })
		.limit(1);
	const sortOrder = ((orderRows?.[0]?.sort_order as number | undefined) ?? -1) + 1;
	const baseName =
		typeof source.name === "string" && source.name.trim()
			? source.name.trim()
			: "Pipeline";
	const name = (opts.name?.trim() || `${baseName} copy`).slice(0, 200);

	const { data: created, error: insertError } = await supabase
		.from("pipeline_configs")
		.insert(
			{
				user_id: ownerId,
				name,
				generation_settings: copy.settings,
				sort_order: sortOrder,
			},
		)
		.select("id, name")
		.single();
	if (insertError || !created?.id) {
		throw new PipelineDuplicateError(
			insertError?.message ?? "Could not duplicate the pipeline",
			500,
		);
	}
	const newId = created.id as string;
	const notes: string[] = [];
	const copied = {
		postingRules: 0,
		storylines: 0,
		calendarDays: 0,
		rssFeeds: 0,
		websites: 0,
		templates: 0,
	};
	const stamp = now.toISOString();

	/** One child table: read the original's rows, write them for the copy. */
	const part = async (what: string, run: () => Promise<number>): Promise<number> => {
		try {
			return await run();
		} catch (err) {
			notes.push(`${what} not copied: ${err instanceof Error ? err.message : String(err)}`);
			return 0;
		}
	};
	const insertRows = async (table: string, rows: Settings[]): Promise<number> => {
		if (rows.length === 0) return 0;
		const { error } = await supabase.from(table).insert(rows);
		if (error) throw new Error(error.message);
		return rows.length;
	};

	copied.postingRules = await part("Posting rules", async () => {
		const { data, error } = await newestRulesFirst(
			supabase
				.from("posting_rules")
				.select(
					"user_id, posts_per_day, time_slots, timezone, active_days",
				)
				.eq("pipeline_id", opts.pipelineId),
		);
		if (error) throw new Error(error.message);
		// One row per owner: rules saved under two installs share an owner and
		// pipeline, and their copies would collide on the copy's unique index.
		const owners = new Set<string>();
		const rows = (data ?? []).filter((r) => {
			const owner = String(r.user_id);
			if (owners.has(owner)) return false;
			owners.add(owner);
			return true;
		});
		return insertRows(
			"posting_rules",
			rows.map((r) => ({ ...r, pipeline_id: newId })),
		);
	});

	copied.storylines = await part("Storyline pins", async () => {
		const { data, error } = await supabase
			.from("storyline_pipeline_links")
			.select("storyline_id")
			.eq("pipeline_id", opts.pipelineId);
		if (error) throw new Error(error.message);
		return insertRows(
			"storyline_pipeline_links",
			(data ?? []).map((r) => ({ storyline_id: r.storyline_id, pipeline_id: newId })),
		);
	});

	copied.calendarDays = await part("Avatar calendar", async () => {
		const { data, error } = await supabase
			.from("pipeline_avatar_calendars")
			.select(
				"avatar_id, day, source_url, source_pinned, source_from, source_to, weight_trend, hours, place_id, object_ids, weather_enabled",
			)
			.eq("pipeline_id", opts.pipelineId)
			.gte("day", stamp.slice(0, 10));
		if (error) throw new Error(error.message);
		return insertRows(
			"pipeline_avatar_calendars",
			(data ?? []).map((r) => ({ ...r, pipeline_id: newId })),
		);
	});

	copied.rssFeeds = await part("RSS feeds", async () => {
		const { data, error } = await supabase
			.from("pipeline_rss_feeds")
			.select(
				"url, title, timezone, cadence, time_slots, active_days, month_day, anchor_at, history_limit, max_feed_mb",
			)
			.eq("pipeline_id", opts.pipelineId);
		if (error) throw new Error(error.message);
		return insertRows(
			"pipeline_rss_feeds",
			(data ?? []).map((r) => ({
				...r,
				pipeline_id: newId,
				user_id: ownerId,
				kit_scope: "pipeline",
				paused_at: stamp,
				next_due_at: null,
			})),
		);
	});

	copied.websites = await part("Websites", async () => {
		const { data: sites, error } = await supabase
			.from("pipeline_website_sources")
			.select("id, url, title, mode")
			.eq("pipeline_id", opts.pipelineId);
		if (error) throw new Error(error.message);
		let count = 0;
		for (const site of sites ?? []) {
			const { data: made, error: siteError } = await supabase
				.from("pipeline_website_sources")
				.insert(
					{
						pipeline_id: newId,
						user_id: ownerId,
						url: site.url,
						title: site.title,
						mode: site.mode,
						kit_scope: "pipeline",
					},
				)
				.select("id")
				.single();
			if (siteError || !made?.id) throw new Error(siteError?.message ?? "insert failed");
			count += 1;
			const { data: pages, error: pagesError } = await supabase
				.from("pipeline_website_pages")
				.select("url")
				.eq("source_id", site.id);
			if (pagesError) throw new Error(pagesError.message);
			await insertRows(
				"pipeline_website_pages",
				(pages ?? []).map((p) => ({
					source_id: made.id,
					url: p.url,
					status: "pending",
					updated_at: stamp,
				})),
			);
		}
		return count;
	});

	if (opts.copyTemplates) {
		copied.templates = await part("Templates", async () => {
			const clone = opts.cloneTemplate ?? defaultCloneTemplate;
			const idMap: Record<string, string> = {};
			const failed: string[] = [];
			for (const id of groupTemplateIds(copy.settings)) {
				try {
					idMap[id] = await clone(ownerId, id, newId);
				} catch (err) {
					failed.push(`${id} (${err instanceof Error ? err.message : String(err)})`);
				}
			}
			const made = Object.keys(idMap).length;
			if (made > 0) {
				const { error } = await supabase
					.from("pipeline_configs")
					.update({
						generation_settings: remapGroupTemplates(copy.settings, idMap),
						updated_at: stamp,
					})
					.eq("id", newId);
				if (error) throw new Error(error.message);
			}
			if (failed.length > 0) {
				notes.push(
					`These templates could not be copied and are still shared with the original: ${failed.join(", ")}`,
				);
			}
			return made;
		});
	}

	return {
		pipeline: {
			id: newId,
			name: created.name as string,
		},
		sourcePipelineId: opts.pipelineId,
		was: copy.was,
		copied,
		droppedFeedFiles: copy.droppedFeedFiles,
		notes,
	};
}
