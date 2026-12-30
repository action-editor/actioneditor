/**
 * lib/mcp/tools/pipelines.ts — Server-runtime MCP tools for pipeline CRUD +
 * settings. Mirrors app/api/pipeline-configs/route.ts, reusing the same
 * share-aware access checks (assertPipelineAccess) and the AI Director's
 * pipeline-settings allowlist so the MCP and the in-app chat validate settings
 * identically.
 */

import {
	coercePipelineSetting,
	deepSetPath,
	PIPELINE_SETTING_ALLOWLIST,
} from "@/lib/ai-director/pipeline-settings-schema";
import {
	BRAND_GUIDE_FIELD_SCHEMA,
	brandGuideToJson,
	isBrandGuidePatchEmpty,
	mergeBrandGuide,
	parseBrandGuide,
	parseBrandGuidePatch,
} from "@/lib/pipeline/brand-guide";
import { absorbDeprecatedPreset } from "@/lib/bulk-generate/absorb-preset";
import { withoutIngestTokens } from "@/lib/bulk-generate/merge-ingest";
import { privacyProblem } from "@/lib/posting/platforms";
import { trialReelProblem, withTrialReelType } from "@/lib/posting/trial-reels";
import { aiSettingsForCards } from "@/lib/social/pipeline-writing";
import type { RequiredTextRule } from "@/lib/posting/required-text-rules";
import { foldProfileTextRules, stripProfileTextRules } from "@/lib/posting/publishing-profile-rules";
import { pipelineRulesFromSettings } from "@/lib/clip/copy-context";
import { compactValue, VERBOSE_PROP, wantsVerbose } from "../compact";
import {
	applyExportRatiosAliasToBulk,
	patchIncludesExportRatios,
} from "@/lib/bulk-generate/export-ratios";
import {
	deleteGroup,
	deleteGroupError,
	findGroup,
	folderWriteError,
	groupHasMergeFields,
	mergeBulkGeneratePatch,
	moveGroupResult,
	newTemplateGroupId,
	placeGroupError,
	selectGroup,
	upsertGroup,
} from "@/lib/bulk-generate/template-groups";
import {
	type BulkGenerateConfig,
	emptyTemplateGroup,
	normalizeBulkGenerate,
	selectedGroup,
} from "@/lib/bulk-generate/types";
import { generateInviteToken } from "@/lib/auth/invite-token";
import {
	assertPipelineAccess,
	listPipelineInvites,
	listSharedPipelines,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import {
	EMPTY_PROJECT_SOURCE_KIT,
	effectiveSourceKit,
	parseIdList,
} from "@/lib/source/project-kit";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { foreignTemplateIds } from "@/lib/pipeline/template-refs";
import { memberEmailShown } from "@/lib/share/members";
import {
	type JsonSchemaNode,
	type McpToolContext,
	McpToolError,
	NEXT_STEP_SCHEMA,
	optBool,
	optNumber,
	optString,
	reqString,
	type ToolDef,
} from "../types";
import { revokeOrThrow, shareMcpError } from "@/lib/mcp/share-errors";
import { normalizeClaimStrength } from "@/lib/pipeline/agent/claim-strength";
import { savedRecipesFromSetting, STYLE_RECIPES } from "@/lib/ai-director/style-recipes";
import { pagingProps, readPage, slicePage } from "../paging";
import {
	filterPipelinesByName,
	PIPELINE_LIST_COLUMNS,
	PIPELINE_LIST_DEFAULT,
	PIPELINE_LIST_FULL_DEFAULT,
	PIPELINE_LIST_FULL_MAX,
	PIPELINE_LIST_MAX,
	PIPELINE_SUMMARY_SCHEMA,
	type PipelineListRow,
	summarizePipeline,
} from "../pipeline-list-summary";
import { classifyRevokeTarget, SHARE_SPECS } from "@/lib/share/revoke";

/** A pipeline_configs row as returned by the CRUD tools (loose on extras). */
const PIPELINE_ROW: JsonSchemaNode = {
	type: "object",
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		generation_settings: { type: "object", additionalProperties: true },
		sort_order: { type: "number" },
		created_at: { type: "string" },
		updated_at: { type: "string" },
		shared: { type: "boolean" },
		role: { type: "string" },
	},
};

/** The shared brand-guide schema, described in one line; field shapes are in the publish-workflow skill. */
const BRAND_GUIDE_PROP: JsonSchemaNode = {
	...BRAND_GUIDE_FIELD_SCHEMA,
	description:
		"colors.primary|secondary|accent|accent2 (#rrggbb), fonts.heading|body, logo, watermark, brandName, tagline, website, voiceNotes, visualNotes; null clears a field. Shapes: publish-workflow skill.",
};

async function assertOr(
	ctx: McpToolContext,
	pipelineId: string,
	role: "owner" | "editor" | "viewer",
) {
	try {
		return await assertPipelineAccess(
			ctx.supabase,
			pipelineId,
			ctx.userId,
			role,
		);
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			throw new McpToolError(e.message, e.status);
		}
		throw e;
	}
}

/**
 * Settings name templates that everyone on the pipeline can then open and that
 * ratio adapt rewrites: a write may add only templates the caller can already
 * reach (as PATCH /api/pipeline-configs checks).
 */
async function assertTemplateRefs(
	ctx: McpToolContext,
	membership: { ownerId: string },
	pipelineId: string,
	prevSettings: unknown,
	nextSettings: unknown,
): Promise<void> {
	const foreign = await foreignTemplateIds(ctx.supabase, {
		userId: ctx.userId,
		pipelineOwnerId: membership.ownerId,
		pipelineId,
		prevSettings,
		nextSettings,
	});
	if (foreign.length > 0) {
		throw new McpToolError(`Template not found: ${foreign.join(", ")}`, 403);
	}
}

/**
 * What the share dialog shows (GET /api/pipeline-configs/shares + /invites):
 * each collaborator as name (falling back to email), email, role and when they
 * were added, then the open invites — email invites and shareable links.
 */
async function listPipelineSharesForOwner(ctx: McpToolContext, pipelineId: string) {
	const { data: shares, error } = await ctx.supabase
		.from("pipeline_shares")
		.select(
			"id, user_id, role, via_team, created_at, user:users!pipeline_shares_user_id_fkey(name, email)",
		)
		.eq("pipeline_id", pipelineId)
		.order("created_at", { ascending: true });
	if (error) throw new McpToolError(error.message, 500);
	const invites = await listPipelineInvites(ctx.supabase, pipelineId).catch(() => []);
	const emailOf = await memberEmailShown(ctx.supabase, ctx.userId);
	return {
		shares: (shares ?? []).map((s) => {
			const u = (Array.isArray(s.user) ? s.user[0] : s.user) as
				| { name?: string | null; email?: string | null }
				| null
				| undefined;
			const email = emailOf(s.user_id as string, u?.email);
			return {
				id: s.id as string,
				userId: s.user_id as string,
				name: u?.name ?? email ?? "Unknown",
				email,
				role: s.role as string,
				viaTeam: s.via_team === true,
				createdAt: s.created_at as string,
			};
		}),
		invites: invites.map((i) => ({
			id: i.id,
			kind: i.email ? "email" : "link",
			email: i.email,
			role: i.role,
			createdAt: i.created_at,
			expiresAt: i.expires_at,
			...(i.email ? {} : { path: `/app/media/pipeline-invite/${i.token}` }),
		})),
	};
}


export const pipelineTools: ToolDef[] = [
	{
		name: "pipeline_list",
		description:
			"List pipelines the caller owns plus pipelines shared with them (`shared: true`, `role`), paged (25 a page): when hasMore is true, call again with cursor set to the reply's nextCursor for the next page; limit sets the page size, total counts all; query filters by name. Each row is a summary to pick one: id, name, updated_at, groups, templates, selectedGroup { id, name, ratios }, sources, afterVideos (review = Leave in review), autoGenerate. Settings come from pipeline_get_settings; detail: \"full\" returns rows with generation_settings (small pages).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Only pipelines whose name contains this (case-insensitive)." },
				detail: { type: "string", enum: ["summary", "full"], default: "summary" },
				...pagingProps(PIPELINE_LIST_DEFAULT, PIPELINE_LIST_MAX),
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				pipelines: { type: "array", items: PIPELINE_SUMMARY_SCHEMA },
				scope: { type: "string" },
				total: { type: "number" },
				hasMore: { type: "boolean" },
				nextCursor: { type: ["string", "null"] },
				nextPage: { type: "string" },
			},
			required: ["pipelines"],
		},
		async handler(args, ctx) {
			const full = optString(args, "detail") === "full";
			const page = full
				? readPage(args, PIPELINE_LIST_FULL_DEFAULT, PIPELINE_LIST_FULL_MAX)
				: readPage(args, PIPELINE_LIST_DEFAULT, PIPELINE_LIST_MAX);
			// Page over the light columns first; generation_settings is read for
			// the page only (one account's settings came to 387 KB).
			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.select(PIPELINE_LIST_COLUMNS)
				.eq("user_id", ctx.userId)
				.order("sort_order", { ascending: true });
			if (error) throw new McpToolError(error.message, 500);
			const owned: PipelineListRow[] = ((data ?? []) as Array<Omit<PipelineListRow, "shared" | "role">>).map((p) => ({
				...p,
				shared: false,
				role: "owner",
			}));
			const ownedIds = new Set(owned.map((p) => p.id));
			let sharedRows: PipelineListRow[] = [];
			try {
				const shared = await listSharedPipelines(ctx.supabase, ctx.userId);
				const sharedIds = shared
					.filter((s) => !ownedIds.has(s.id))
					.map((s) => s.id);
				if (sharedIds.length > 0) {
					const { data: extra, error: extraErr } = await ctx.supabase
						.from("pipeline_configs")
						.select(PIPELINE_LIST_COLUMNS)
						.in("id", sharedIds)
						.order("sort_order", { ascending: true });
					if (extraErr) throw new McpToolError(extraErr.message, 500);
					const roleById = new Map(shared.map((s) => [s.id, s.role]));
					sharedRows = ((extra ?? []) as Array<Omit<PipelineListRow, "shared" | "role">>).map((p) => ({
						...p,
						shared: true,
						role: roleById.get(p.id) ?? "viewer",
					}));
				}
			} catch (e) {
				if (e instanceof PipelineAccessError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
			const rows = filterPipelinesByName(
				[...owned, ...sharedRows],
				optString(args, "query"),
			);
			const { items, ...paging } = slicePage(rows, page);
			const settingsById = new Map<string, unknown>();
			if (items.length > 0) {
				const { data: gens, error: genErr } = await ctx.supabase
					.from("pipeline_configs")
					.select("id, generation_settings")
					.in(
						"id",
						items.map((p) => p.id),
					);
				if (genErr) throw new McpToolError(genErr.message, 500);
				for (const g of gens ?? []) {
					settingsById.set(g.id as string, g.generation_settings);
				}
			}
			// Below editor, ingest tokens would let a collaborator post rows anyway.
			const pipelines = items.map((p) =>
				full
					? {
							...p,
							generation_settings:
								p.role === "viewer"
									? withoutIngestTokens(settingsById.get(p.id) ?? {})
									: (settingsById.get(p.id) ?? {}),
						}
					: summarizePipeline(p, settingsById.get(p.id)),
			);
			const left = Math.max(0, (paging.total ?? 0) - page.offset - pipelines.length);
			return {
				pipelines,
				scope: "user",
				...paging,
				// Said in the reply too: a client can hold an old copy of this
				// tool's description and not know about cursor (QA 2026-11-09).
				...(paging.hasMore && paging.nextCursor
					? {
							nextPage: `${left} more: call pipeline_list again with cursor "${paging.nextCursor}"${
								optString(args, "query") ? " and the same query" : ""
							}.`,
						}
					: {}),
			};
		},
	},
	{
		name: "pipeline_get",
		description:
			"Get a single pipeline by id, including its generation settings.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				...VERBOSE_PROP, pipelineId: { type: "string" } },
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: { pipeline: PIPELINE_ROW },
			required: ["pipeline"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const membership = await assertOr(ctx, pipelineId, "viewer");
			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.select(
					"id, name, generation_settings, sort_order, created_at, updated_at",
				)
				.eq("id", pipelineId)
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			if (!data) throw new McpToolError("Pipeline not found", 404);
			// Below editor, ingest tokens would let a collaborator post rows anyway.
			const pipeline =
				membership.role === "viewer"
					? { ...data, generation_settings: withoutIngestTokens(data.generation_settings) }
					: data;
			return wantsVerbose(args)
				? { pipeline }
				: { pipeline: compactValue(pipeline, { maxItems: 5 }), trimmed: true };
		},
	},
	{
		name: "pipeline_create",
		description:
			"Create a new content pipeline. Starts empty (Default group). Pass brandGuide to write this pipeline's guide at creation (colors, fonts, logo, watermark, notes). Pass the returned pipeline.id on editor_begin and editor_save_template so the next video lands on this pipeline — do not create a pipeline and then author without that id.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Pipeline name" },
				brandGuide: BRAND_GUIDE_PROP,
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				pipeline: PIPELINE_ROW,
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["pipeline"],
		},
		async handler(args, ctx) {
			const name = optString(args, "name") ?? "Untitled Pipeline";
			const brandGuide =
				args.brandGuide === undefined
					? undefined
					: brandGuideToJson(parseBrandGuide(args.brandGuide));

			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("sort_order")
				.eq("user_id", ctx.userId)
				.order("sort_order", { ascending: false })
				.limit(1);
			const nextOrder = ((existing?.[0]?.sort_order as number) ?? -1) + 1;

			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.insert(
					{
						user_id: ctx.userId,
						name,
						generation_settings: brandGuide ? { brandGuide } : {},
						sort_order: nextOrder,
					},
				)
				.select("id, name, generation_settings, sort_order")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			const { nextStepAfterApplyPreset } = await import("../workflow");
			const bulk = (
				data?.generation_settings as { bulkGenerate?: BulkGenerateConfig }
			)?.bulkGenerate;
			return {
				pipeline: data,
				nextStep: data?.id
					? nextStepAfterApplyPreset(data.id, bulk)
					: undefined,
			};
		},
	},
	{
		name: "pipeline_update",
		description: "Rename a pipeline. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				name: { type: "string" },
			},
			required: ["pipelineId", "name"],
		},
		outputSchema: {
			type: "object",
			properties: {
				pipeline: {
					type: "object",
					properties: { id: { type: "string" }, name: { type: "string" } },
				},
			},
			required: ["pipeline"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const name = reqString(args, "name");
			await assertOr(ctx, pipelineId, "editor");
			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.update({ name, updated_at: new Date().toISOString() })
				.eq("id", pipelineId)
				.select("id, name")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			return { pipeline: data };
		},
	},
	{
		name: "pipeline_delete",
		description: "Delete a pipeline. Requires owner access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { pipelineId: { type: "string" } },
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "owner");
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.delete()
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true };
		},
	},
	{
		name: "pipeline_duplicate",
		description:
			"Copy a pipeline you own into a second pipeline that is switched off: Auto generation off, After videos on Leave in review, RSS feeds paused. Settings, template groups (the same templates unless copyTemplates), selected files, brand guide, rules, publishing profiles and schedule times are copied; collaborators, the review queue, the plan link and per-row template forks are not. Change what should differ on the copy, then turn it on with pipeline_set_agent. Use this instead of rebuilding a similar pipeline by hand.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string", description: "The pipeline to copy. Owner only." },
				name: { type: "string", description: "Name for the copy. Default: '<name> copy'." },
				copyTemplates: {
					type: "boolean",
					description:
						"true gives the copy its own copy of each group template. Default false: both pipelines use the same templates, so a design edit shows in both.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				pipeline: {
					type: "object",
					properties: {
						id: { type: "string" },
						name: { type: "string" },
					},
				},
				sourcePipelineId: { type: "string" },
				was: {
					type: "object",
					description: "What the original had on, to restore on the copy when asked.",
					properties: {
						autoGeneration: { type: "boolean" },
						afterVideos: { type: "string" },
					},
				},
				copied: { type: "object", additionalProperties: { type: "number" } },
				droppedFeedFiles: {
					type: "number",
					description:
						"Selected RSS and website files left behind; they return when the copied feed is resumed or the site refreshed.",
				},
				notes: { type: "array", items: { type: "string" } },
				toTurnOn: { type: "string" },
			},
			required: ["pipeline"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const { duplicatePipeline, PipelineDuplicateError } = await import(
				"@/lib/pipeline/duplicate"
			);
			try {
				const result = await duplicatePipeline(ctx.supabase, {
					pipelineId,
					actorUserId: ctx.userId,
					name: optString(args, "name"),
					copyTemplates: optBool(args, "copyTemplates") === true,
				});
				return {
					...result,
					toTurnOn:
						"The copy is off. After the changes the user wants, call pipeline_set_agent on the copy to turn Auto generation on and set After videos; resume its RSS feeds if it has any.",
				};
			} catch (e) {
				if (e instanceof PipelineDuplicateError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
		},
	},
	{
		name: "pipeline_get_settings",
		description:
			"Read a pipeline's generation settings, source kit, template groups and brand guide. Read brandGuide before editor_generate_image / editor_add_text / editor_add_media so stills and type match the brand. Leftover videoTemplate.* / whiteboard JSON is ignored by live generate. videoStyles[] lists the styles a video can be made in ({ id, name, family, summary, slots }; saved: true for ones kept on this pipeline): set one with pipeline_update_setting path agent.style, or auto to let the Director choose. Returns { generationSettings, changeablePaths, effective (the kit generate uses: selectedFiles, avatarIds, objectIds, voiceIds, setIds), groups[] { id, kind video|folder, parentId, sortOrder, templatesByRatio }, selectedGroupId, hasMergeFields, brandGuide }. Read action-editor://skills/publish-workflow",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { pipelineId: { type: "string" } },
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				generationSettings: { type: "object", additionalProperties: true },
				changeablePaths: { type: "array", items: { type: "string" } },
				effective: { type: "object", additionalProperties: true },
				groups: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				selectedGroupId: { type: "string" },
				hasMergeFields: {
					type: "object",
					additionalProperties: { type: "boolean" },
				},
				brandGuide: { type: "object", additionalProperties: true },
				videoStyles: { type: "array", items: { type: "object", additionalProperties: true } },
				suggestedNext: NEXT_STEP_SCHEMA,
			},
			required: ["generationSettings", "changeablePaths"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const membership = await assertOr(ctx, pipelineId, "viewer");
			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			if (!data) throw new McpToolError("Pipeline not found", 404);

			const absorbed = absorbDeprecatedPreset(
				(data.generation_settings as Record<string, unknown>) ?? {},
			);
			if (absorbed.dirty) {
				await ctx.supabase
					.from("pipeline_configs")
					.update({
						generation_settings: absorbed.gen,
						updated_at: new Date().toISOString(),
					})
					.eq("id", pipelineId);
			}
			// Below editor, ingest tokens would let a collaborator post rows anyway.
			const generationSettings =
				membership.role === "viewer"
					? (withoutIngestTokens(absorbed.gen) as Record<string, unknown>)
					: absorbed.gen;
			const bulk = normalizeBulkGenerate(
				generationSettings.bulkGenerate as BulkGenerateConfig | undefined,
			);
			const templateIds = [
				...new Set(
					(bulk.groups ?? []).flatMap((g) =>
						Object.values(g.templatesByRatio).filter((id) => id?.trim()),
					),
				),
			];
			const bound: Record<string, string[]> = {};
			if (templateIds.length > 0) {
				const { data: trows } = await ctx.supabase
					.from("shotstack_templates")
					.select("id, edit")
					.in("id", templateIds);
				for (const row of trows ?? []) {
					const merge = (row.edit as { merge?: unknown[] } | null)?.merge;
					bound[row.id as string] = Array.isArray(merge)
						? merge
								.map((e) =>
									e && typeof e === "object" && "find" in e
										? String((e as { find: unknown }).find)
										: "",
								)
								.filter(Boolean)
						: [];
				}
			}
			const hasMergeFields: Record<string, boolean> = {};
			for (const g of bulk.groups ?? []) {
				hasMergeFields[g.id] = groupHasMergeFields(g, bound);
			}
			const { nextStepAfterApplyPreset } = await import("../workflow");
			return {
				generationSettings,
				// The allowlist the AI can change, so a client knows what's settable.
				changeablePaths: Object.keys(PIPELINE_SETTING_ALLOWLIST),
				effective: effectiveSourceKit(generationSettings),
				groups: bulk.groups,
				selectedGroupId: bulk.selectedGroupId,
				hasMergeFields,
				brandGuide: parseBrandGuide(generationSettings.brandGuide),
				videoStyles: videoStyleList(generationSettings),
				suggestedNext: nextStepAfterApplyPreset(pipelineId, bulk),
			};
		},
	},
	{
		name: "pipeline_set_brand_guide",
		description:
			"Set this pipeline's brand guide. brandGuide is a patch: omit a field to leave it as it is, pass null to clear that field. clear:true empties the whole guide. Then pipeline_get_settings reads brandGuide. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				clear: {
					type: "boolean",
					description:
						"Empty this pipeline's brand guide.",
				},
				brandGuide: BRAND_GUIDE_PROP,
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				brandGuide: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "editor");

			const { data: row, error: readErr } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.maybeSingle();
			if (readErr) throw new McpToolError(readErr.message, 500);
			if (!row) throw new McpToolError("Pipeline not found", 404);

			const gen = (row.generation_settings as Record<string, unknown>) ?? {};
			const clear = optBool(args, "clear") === true;
			if (clear) {
				const { error } = await ctx.supabase
					.from("pipeline_configs")
					.update({
						generation_settings: { ...gen, brandGuide: {} },
						updated_at: new Date().toISOString(),
					})
					.eq("id", pipelineId);
				if (error) throw new McpToolError(error.message, 500);
			} else {
				if (args.brandGuide === undefined) {
					throw new McpToolError("Provide brandGuide or clear:true", 400);
				}
				const incoming = parseBrandGuidePatch(args.brandGuide);
				if (isBrandGuidePatchEmpty(incoming)) {
					throw new McpToolError("brandGuide patch was empty", 400);
				}
				const next = brandGuideToJson(
					mergeBrandGuide(parseBrandGuide(gen.brandGuide), incoming),
				);
				const { error } = await ctx.supabase
					.from("pipeline_configs")
					.update({
						generation_settings: {
							...gen,
							brandGuide: next,
						},
						updated_at: new Date().toISOString(),
					})
					.eq("id", pipelineId);
				if (error) throw new McpToolError(error.message, 500);
			}

			const kit = await loadPipelineSourceKit(ctx.supabase, pipelineId);
			return {
				ok: true,
				brandGuide: kit?.effectiveBrandGuide ?? {},
			};
		},
	},
	{
		name: "pipeline_set_kit_ids",
		description:
			"Replace this pipeline's object / voice / set membership. Each list you pass is the FULL desired set — read the current values with pipeline_get_settings first. Avatars and objects have their own tools (pipeline_set_avatars / pipeline_set_objects) when you also need require-in-every-video policy; this tool still sets object membership. Prefer pipeline_attach_sets for Sets. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				objectIds: { type: "array", items: { type: "string" } },
				setIds: { type: "array", items: { type: "string" } },
				voiceIds: {
					type: "array",
					items: { type: "string" },
					description: "Kokoro ids or clone:{uuid} ids from ai_list_voices.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				effective: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "editor");

			const { data: row, error: readErr } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.maybeSingle();
			if (readErr) throw new McpToolError(readErr.message, 500);
			if (!row) throw new McpToolError("Pipeline not found", 404);

			const patch: Record<string, unknown> = {};
			if (args.objectIds !== undefined) {
				patch.objectIds = parseIdList(args.objectIds);
			}
			if (args.setIds !== undefined) {
				patch.setIds = parseIdList(args.setIds);
			}
			if (args.voiceIds !== undefined) {
				patch.voiceIds = parseIdList(args.voiceIds);
			}
			const gen = {
				...((row.generation_settings as Record<string, unknown>) ?? {}),
			};
			if (Object.keys(patch).length === 0) {
				throw new McpToolError("Provide at least one of objectIds, setIds, voiceIds", 400);
			}

			{
				const { error } = await ctx.supabase
					.from("pipeline_configs")
					.update({
						generation_settings: { ...gen, ...patch },
						updated_at: new Date().toISOString(),
					})
					.eq("id", pipelineId);
				if (error) throw new McpToolError(error.message, 500);
			}

			const kit = await loadPipelineSourceKit(ctx.supabase, pipelineId);
			return {
				ok: true,
				effective: kit?.kit ?? EMPTY_PROJECT_SOURCE_KIT,
			};
		},
	},
	{
		name: "pipeline_update_setting",
		description:
			"Change one allowlisted pipeline generation setting by dot-path (affects future clips). Use pipeline_get_settings to see changeable paths. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				path: {
					type: "string",
					description:
						"Dot-path into generation_settings, e.g. bulkGenerate.reframe.outputQuality or aiSettings.tone. Slideshow / videoTemplate.* and whiteboard.* are not changeable.",
				},
				value: {
					description: "New value (coerced to the setting's type)",
				},
			},
			required: ["pipelineId", "path", "value"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				path: { type: "string" },
				value: {},
				generationSettings: { type: "object", additionalProperties: true },
			},
			required: ["ok", "path", "value"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const path = reqString(args, "path");
			const membership = await assertOr(ctx, pipelineId, "editor");

			const coerced = coercePipelineSetting(path, args.value);
			if (!coerced.ok) throw new McpToolError(coerced.error, 400);

			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const prev =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			let next = deepSetPath(prev, coerced.path, coerced.value);
			if (path === "bulkGenerate.exportRatios") {
				const bulk =
					(next.bulkGenerate as Record<string, unknown> | undefined) ?? {};
				next = {
					...next,
					bulkGenerate: applyExportRatiosAliasToBulk(bulk, true),
				};
			}
			next = absorbDeprecatedPreset(next).gen;
			if (path.startsWith("agent.")) {
				const { normalizePipelineAgent } = await import("@/lib/pipeline/agent/settings");
				const prevAgent = normalizePipelineAgent(
					(prev.agent as Record<string, unknown>) ?? {},
				);
				if (path === "agent.ideasPerRun" && typeof coerced.value === "number") {
					const mapped = { brandIdeasPerRun: coerced.value };
					next = {
						...next,
						agent: normalizePipelineAgent({
							...prevAgent,
							...(next.agent as object),
							...mapped,
						}),
					};
				} else {
					next = {
						...next,
						agent: normalizePipelineAgent({
							...prevAgent,
							...(next.agent as object),
						}),
					};
				}
			}

			await assertTemplateRefs(ctx, membership, pipelineId, prev, next);

			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: next,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId)
				.select("id, generation_settings")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			// Nudge the user's open pipeline tab(s) to re-hydrate live so the
			// change is visible immediately (not just on next reload).
			return {
				ok: true,
				path: coerced.path,
				value: coerced.value,
				generationSettings: data?.generation_settings,
			};
		},
	},
	{
		name: "pipeline_set_template_group",
		description:
			"Create or replace one template group on a pipeline. A video group is one video in every size (at most one template per ratio). Pass kind:'folder' to create an optional organizer (no templates / merge table). parentId nests under another folder; omit it for root (create) or to keep the current parent (update). Invalid parentId, nesting deeper than 4, or turning the last video into a folder returns 400. Folders are optional — most pipelines never use them. Omit groupId to create. Updating a folder without kind keeps it a folder. Does not delete templates when replacing slots. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: { type: "string" },
				name: { type: "string" },
				kind: {
					type: "string",
					enum: ["video", "folder"],
					description:
						"folder organizes children. Default video (or keep existing).",
				},
				parentId: {
					type: "string",
					description:
						"Nest under this folder id. Omit or empty for root. Video groups may sit at root beside folders.",
				},
				templatesByRatio: {
					type: "object",
					additionalProperties: { type: "string" },
					description:
						"Ratio id → template id, e.g. {'9:16':'tpl_abc'}. Ignored on folders.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				group: { type: "object", additionalProperties: true },
				selectedGroupId: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const membership = await assertOr(ctx, pipelineId, "editor");
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const prev = normalizeBulkGenerate(
				gen.bulkGenerate as BulkGenerateConfig | undefined,
			);
			const groupId = optString(args, "groupId") || newTemplateGroupId();
			const isNew = !(prev.groups ?? []).some((g) => g.id === groupId);
			// findGroup falls back to the selected group for an unknown id. A new
			// group must not inherit that group's templates or name.
			const prevGroup = isNew ? emptyTemplateGroup({ id: groupId }) : findGroup(prev, groupId);
			const name = optString(args, "name");
			const map = args.templatesByRatio;
			const templatesByRatio =
				map && typeof map === "object" && !Array.isArray(map)
					? (map as Record<string, string>)
					: prevGroup.templatesByRatio;
			const kindRaw = optString(args, "kind");
			const kind =
				kindRaw === "folder" || kindRaw === "video"
					? kindRaw
					: isNew
						? "video"
						: prevGroup.kind === "folder"
							? "folder"
							: "video";
			const parentRaw = args.parentId;
			const parentId =
				parentRaw === null || parentRaw === ""
					? undefined
					: typeof parentRaw === "string"
						? parentRaw.trim() || undefined
						: isNew
							? undefined
							: prevGroup.parentId;
			if (kind === "folder" && map && typeof map === "object") {
				/* templates ignored */
			}
			const group = emptyTemplateGroup({
				...(isNew ? {} : prevGroup),
				id: groupId,
				name: name ?? prevGroup.name ?? "Untitled",
				kind,
				parentId,
				templatesByRatio: kind === "folder" ? {} : templatesByRatio,
			});
			const placed = placeGroupError(prev, group);
			if (placed) throw new McpToolError(placed, 400);
			const next = upsertGroup(
				prev,
				group,
				isNew || prev.selectedGroupId === groupId,
			);
			const nextGen = absorbDeprecatedPreset({ ...gen, bulkGenerate: next }).gen;
			await assertTemplateRefs(ctx, membership, pipelineId, gen, nextGen);
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: nextGen,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			const { nextStepAfterSetGenerateSection } = await import("../workflow");
			return {
				ok: true,
				group: findGroup(next, groupId),
				selectedGroupId: next.selectedGroupId,
				nextStep: nextStepAfterSetGenerateSection(pipelineId),
			};
		},
	},
	{
		name: "pipeline_adapt_ratio",
		description:
			"Create or rebuild one template-group size from a sibling using template-component zones (9:16 → 16:9 side-by-side, not a squeezed clone). Pass ratio to fill an empty slot (fromRatio optional; custom ids like 2:3 are ok). sourceTemplateId if the group map is stale. Output pixels follow pipeline bulkGenerate.reframe.outputQuality (auto ≈ 1080p). Recompose of an existing sibling PATCHes that template id. Does not run when you write templatesByRatio yourself via pipeline_set_generate_section. Idea groups without componentScenes are skipped. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: {
					type: "string",
					description: "Which group. Default: the selected group.",
				},
				ratio: {
					type: "string",
					description: 'Size to create or rebuild, e.g. "16:9".',
				},
				fromRatio: {
					type: "string",
					description:
						"Source size to infer content from. Default: first assigned size.",
				},
				sourceTemplateId: {
					type: "string",
					description:
						"Source template id when the group's templatesByRatio is missing that assignment.",
				},
				mode: {
					type: "string",
					enum: ["fill-missing", "make", "recompose-from"],
					default: "fill-missing",
					description:
						"fill-missing: empty slots only. make: one empty ratio. recompose-from: rebuild other auto-update sizes from fromRatio.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				templatesByRatio: {
					type: "object",
					additionalProperties: { type: "string" },
				},
				adapted: {
					type: "array",
					items: {
						type: "object",
						properties: {
							ratio: { type: "string" },
							templateId: { type: "string" },
						},
					},
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "editor");
			const modeRaw = optString(args, "mode");
			const mode =
				modeRaw === "make" ||
				modeRaw === "recompose-from" ||
				modeRaw === "fill-missing"
					? modeRaw
					: "fill-missing";
			try {
				const { adaptPipelineRatios } = await import(
					"@/lib/template/components/adapt-ratio"
				);
				const result = await adaptPipelineRatios({
					userId: ctx.userId,
					pipelineId,
					groupId: optString(args, "groupId"),
					mode,
					ratio: optString(args, "ratio"),
					fromRatio: optString(args, "fromRatio"),
					skipRatio:
						mode === "recompose-from"
							? optString(args, "fromRatio")
							: undefined,
					sourceTemplateId: optString(args, "sourceTemplateId"),
				});
				const { nextStepAfterSetGenerateSection } = await import("../workflow");
				return {
					ok: true,
					templatesByRatio: result.templatesByRatio,
					adapted: result.adapted,
					confidence: result.confidence,
					nextStep: nextStepAfterSetGenerateSection(pipelineId),
				};
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : String(e), 400);
			}
		},
	},
	{
		name: "pipeline_select_template_group",
		description:
			"Set which template group generate and the Generate tab edit. Folders are allowed (nest-under / generate every descendant video). Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: { type: "string" },
			},
			required: ["pipelineId", "groupId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				selectedGroupId: { type: "string" },
				group: { type: "object", additionalProperties: true },
			},
			required: ["ok", "selectedGroupId"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const groupId = reqString(args, "groupId");
			await assertOr(ctx, pipelineId, "editor");
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const prev = normalizeBulkGenerate(
				gen.bulkGenerate as BulkGenerateConfig | undefined,
			);
			if (!(prev.groups ?? []).some((g) => g.id === groupId)) {
				throw new McpToolError(`Unknown group "${groupId}"`, 404);
			}
			const next = selectGroup(prev, groupId);
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: absorbDeprecatedPreset({
						...gen,
						bulkGenerate: next,
					}).gen,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				selectedGroupId: next.selectedGroupId,
				group: selectedGroup(next),
			};
		},
	},
	{
		name: "pipeline_move_template_group",
		description:
			"Reorder or nest a template group (video or folder). Omit parentId to keep the current parent (reorder in place). Pass parentId null to move to root. index is the sibling position under that parent (0-based). Same helper as the Generate tab drag-and-drop. Refuses cycles and nesting deeper than 4. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: { type: "string" },
				parentId: {
					type: ["string", "null"],
					description:
						"Folder id to nest under. Omit to keep the current parent. null or empty = root.",
				},
				index: {
					type: "number",
					description: "Sibling index under the parent. Default: last.",
				},
			},
			required: ["pipelineId", "groupId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				group: { type: "object", additionalProperties: true },
				selectedGroupId: { type: "string" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const groupId = reqString(args, "groupId");
			await assertOr(ctx, pipelineId, "editor");
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const prev = normalizeBulkGenerate(
				gen.bulkGenerate as BulkGenerateConfig | undefined,
			);
			const parentRaw = args.parentId;
			const current = findGroup(prev, groupId);
			const parentId =
				parentRaw === undefined
					? current.parentId?.trim() || null
					: parentRaw === null || parentRaw === ""
						? null
						: typeof parentRaw === "string"
							? parentRaw.trim() || null
							: current.parentId?.trim() || null;
			const index =
				typeof args.index === "number" && Number.isFinite(args.index)
					? args.index
					: undefined;
			const moved = moveGroupResult(prev, groupId, { parentId, index });
			if (!moved.ok) throw new McpToolError(moved.error, 400);
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: absorbDeprecatedPreset({
						...gen,
						bulkGenerate: moved.config,
					}).gen,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				group: findGroup(moved.config, groupId),
				selectedGroupId: moved.config.selectedGroupId,
			};
		},
	},
	{
		name: "pipeline_delete_template_group",
		description:
			"Delete a template group. A folder's children are promoted to its parent (lessons are kept). Refuses deleting the last video group. Does not delete Shotstack templates. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: { type: "string" },
			},
			required: ["pipelineId", "groupId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				selectedGroupId: { type: "string" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const groupId = reqString(args, "groupId");
			await assertOr(ctx, pipelineId, "editor");
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const prev = normalizeBulkGenerate(
				gen.bulkGenerate as BulkGenerateConfig | undefined,
			);
			const err = deleteGroupError(prev, groupId);
			if (err) throw new McpToolError(err, 400);
			const next = deleteGroup(prev, groupId);
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: absorbDeprecatedPreset({
						...gen,
						bulkGenerate: next,
					}).gen,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				selectedGroupId: next.selectedGroupId,
			};
		},
	},
	{
		name: "pipeline_fork_row",
		description:
			"Give one Merge Data row its own templates (a copy of each group master with that row's values as fallbacks; {{KEY}} bindings stay). Idempotent if the row is already forked. groupId defaults to selected. Returns editor_open for the first ratio. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: { type: "string" },
				rowId: { type: "string" },
			},
			required: ["pipelineId", "rowId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				rowId: { type: "string" },
				templatesByRatio: {
					type: "object",
					additionalProperties: { type: "string" },
				},
				lineage: { type: ["object", "null"], additionalProperties: true },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "rowId"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const rowId = reqString(args, "rowId");
			await assertOr(ctx, pipelineId, "editor");
			const { forkPipelineRowInDb } = await import(
				"@/lib/bulk-generate/fork-row-db"
			);
			try {
				const result = await forkPipelineRowInDb({
					supabase: ctx.supabase,
					userId: ctx.userId,
					pipelineId,
					groupId: optString(args, "groupId"),
					rowId,
				});
				const first = Object.values(result.templatesByRatio)[0];
				return {
					ok: true,
					rowId: result.rowId,
					templatesByRatio: result.templatesByRatio,
					lineage: result.lineage,
					nextStep: first
						? {
								workflow: "editor-authoring",
								step: 1,
								label: "Open this row's template",
								tool: "editor_open",
								args: { templateId: first },
								remaining:
									"edit → editor_save_template → generate_run (do not assign as master)",
							}
						: undefined,
				};
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : String(e), 400);
			}
		},
	},
	{
		name: "pipeline_unfork_row",
		description:
			"Clear a row's template override so generate uses the group masters again. Does not delete the fork templates. groupId defaults to selected. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: { type: "string" },
				rowId: { type: "string" },
			},
			required: ["pipelineId", "rowId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				rowId: { type: "string" },
			},
			required: ["ok", "rowId"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const rowId = reqString(args, "rowId");
			await assertOr(ctx, pipelineId, "editor");
			const { unforkPipelineRowInDb } = await import(
				"@/lib/bulk-generate/fork-row-db"
			);
			try {
				const result = await unforkPipelineRowInDb({
					supabase: ctx.supabase,
					pipelineId,
					groupId: optString(args, "groupId"),
					rowId,
				});
				return { ok: true, rowId: result.rowId };
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : String(e), 400);
			}
		},
	},
	{
		name: "pipeline_set_generate_section",
		description:
			"Assign templates to aspect ratios and write the Merge Data table for one video group (groupId; folders are refused). Root templatesByRatio / mergeData fold into that group. The group's templatesByRatio keys are the run: reframe.targetRatios is ignored, reframe.outputQuality stays pipeline-wide. Each mergeData row is one video; a blank cell keeps the template's authored fallback. slides / inputMode / trackCount are rejected. Captions and presenters belong on the template. Requires editor access. Returns { ok, pipelineId, bulkGenerate, nextStep }. Read action-editor://skills/publish-workflow",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				groupId: {
					type: "string",
					description:
						"Which group to write. Default: the pipeline's selectedGroupId.",
				},
				bulkGenerate: {
					type: "object",
					description:
						"Merged into the group: templatesByRatio {'9:16':'tplId'} (needed to run), mergeData {rows:[{id, values:{KEY:'text'}}]}, clipMatch. Other keys: publish-workflow skill.",
					additionalProperties: true,
				},
			},
			required: ["pipelineId", "bulkGenerate"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				pipelineId: { type: "string" },
				bulkGenerate: { type: "object", additionalProperties: true },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "pipelineId"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const bulkGenerate = args.bulkGenerate;
			if (!bulkGenerate || typeof bulkGenerate !== "object") {
				throw new McpToolError("bulkGenerate object is required", 400);
			}
			const membership = await assertOr(ctx, pipelineId, "editor");

			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const prevBulk = (gen.bulkGenerate as Record<string, unknown>) ?? {};
			const patch = bulkGenerate as Record<string, unknown>;

			// Refuse the retired planner's keys instead of storing them. Writing
			// `slides` would look like it worked and then generate nothing, which is
			// worse than being told the shape changed.
			const retired = ["slides", "inputMode", "trackCount"].filter(
				(key) => patch[key] !== undefined,
			);
			if (retired.length > 0) {
				throw new McpToolError(
					`${retired.join(", ")} belonged to the retired slide planner and no longer generate anything. A pipeline now renders one template per aspect ratio (bulkGenerate.templatesByRatio) filled from the Merge Data table (bulkGenerate.mergeData) — put the intro, footage and outro in that one template as clips.`,
					400,
				);
			}
			const aliased = applyExportRatiosAliasToBulk(
				{ ...patch },
				patchIncludesExportRatios(patch),
			);
			const target = findGroup(
				normalizeBulkGenerate(prevBulk as BulkGenerateConfig),
				optString(args, "groupId"),
			);
			const folderErr = folderWriteError(target);
			if (folderErr) throw new McpToolError(folderErr, 400);
			const next = {
				...gen,
				bulkGenerate: mergeBulkGeneratePatch(
					prevBulk,
					aliased,
					optString(args, "groupId"),
				),
			};

			await assertTemplateRefs(ctx, membership, pipelineId, gen, next);

			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: next,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId)
				.select("id, generation_settings")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			const { nextStepAfterSetGenerateSection } = await import("../workflow");
			return {
				ok: true,
				pipelineId,
				bulkGenerate: (data?.generation_settings as Record<string, unknown>)
					?.bulkGenerate,
				nextStep: nextStepAfterSetGenerateSection(pipelineId),
			};
		},
	},
	{
		name: "pipeline_set_ai_platform_override",
		description:
			"Set (merge) a per-platform social-copy override on a pipeline, so social_meta generation writes platform-tuned copy that overrides the base aiSettings for that platform only. Only the fields you pass are changed; omit a field to inherit the base. Pass clear:true to remove the platform's override entirely. The pipeline's window shows it on that platform's card. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				platform: {
					type: "string",
					enum: [
						"facebook",
						"instagram",
						"youtube",
						"tiktok",
						"linkedin",
						"pinterest",
						"google_business",
					],
				},
				tone: { type: "string" },
				length: { type: "string", enum: ["short", "medium", "long"] },
				language: { type: "string" },
				hashtagCount: { type: "number" },
				minChars: { type: "number" },
				maxChars: { type: "number" },
				includeEmojis: { type: "boolean" },
				includeCTA: { type: "boolean" },
				clear: {
					type: "boolean",
					description: "Remove this platform's override entirely.",
				},
			},
			required: ["pipelineId", "platform"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				aiSettings: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const platform = reqString(args, "platform");
			await assertOr(ctx, pipelineId, "editor");

			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const aiSettings = {
				...((gen.aiSettings as Record<string, unknown>) ?? {}),
			};
			const overrides = {
				...((aiSettings.platformOverrides as Record<string, unknown>) ?? {}),
			};

			if (args.clear === true) {
				delete overrides[platform];
			} else {
				const prev = (overrides[platform] as Record<string, unknown>) ?? {};
				const patch: Record<string, unknown> = { ...prev };
				const tone = optString(args, "tone");
				const length = optString(args, "length");
				const hashtagCount = optNumber(args, "hashtagCount");
				const minChars = optNumber(args, "minChars");
				const maxChars = optNumber(args, "maxChars");
				const includeEmojis = optBool(args, "includeEmojis");
				const includeCTA = optBool(args, "includeCTA");
				const language = optString(args, "language");
				if (tone !== undefined) patch.tone = tone;
				if (length !== undefined) patch.length = length;
				if (language !== undefined) patch.language = language;
				if (hashtagCount !== undefined) patch.hashtagCount = hashtagCount;
				if (minChars !== undefined) patch.minChars = minChars;
				if (maxChars !== undefined) patch.maxChars = maxChars;
				if (includeEmojis !== undefined) patch.includeEmojis = includeEmojis;
				if (includeCTA !== undefined) patch.includeCTA = includeCTA;
				overrides[platform] = patch;
			}
			aiSettings.platformOverrides = overrides;
			const next: Record<string, unknown> = { ...gen, aiSettings };
			// The window keeps a platform's own on its card.
			if (args.clear === true && Array.isArray(gen.publishingProfiles)) {
				next.publishingProfiles = gen.publishingProfiles.map((card: Record<string, unknown> | null) =>
					card?.scope === "platform" && card.platform === platform ? { ...card, aiCopy: undefined } : card,
				);
			}

			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: next,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId)
				.select("id, generation_settings")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				aiSettings: (data?.generation_settings as Record<string, unknown>)
					?.aiSettings,
			};
		},
	},
	{
		name: "pipeline_set_required_text_rules",
		description:
			"Replace a pipeline's required-text rules — mandatory text merged into (or replacing) generated social copy per platform/account, e.g. a legal disclaimer or affiliate link that MUST appear. Pass the FULL desired list of rules (read the current list first with pipeline_get_settings → generation_settings.requiredText.rules, then send the complete updated array). Pass an empty array to clear all rules. Each rule's text appears exactly once per post, only in its field (title, description, or hashtags; never the CTA) and platform/account. The text is added after generation and is not shown to the model. 'replace' rules skip AI for that field. Saves and posting put removed rule text back. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				rules: {
					type: "array",
					description: "The FULL list; it replaces the current rules. [] clears them.",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							scopeMode: { type: "string", enum: ["platform", "account"] },
							platform: { type: "string", description: "Platform id, or 'all'." },
							accountId: { type: "string", description: "Account scope only." },
							field: { type: "string", enum: ["title", "description", "hashtags"] },
							mode: { type: "string", enum: ["merge", "replace"], default: "merge" },
							position: { type: "string", enum: ["prepend", "append"] },
							text: { type: "string" },
						},
						required: ["scopeMode", "platform", "field", "position", "text"],
					},
				},
			},
			required: ["pipelineId", "rules"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				requiredText: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			if (!Array.isArray(args.rules)) {
				throw new McpToolError("rules must be an array", 400);
			}
			await assertOr(ctx, pipelineId, "editor");

			const rules = (args.rules as Array<Record<string, unknown>>).map(
				(r, i) => {
					const scopeMode = String(r.scopeMode ?? "platform");
					const field = String(r.field ?? "");
					const position = String(r.position ?? "append");
					const text = String(r.text ?? "");
					if (!field || !text) {
						throw new McpToolError(
							`rule[${i}]: field and text are required`,
							400,
						);
					}
					return {
						id: r.id ? String(r.id) : `rule_${Date.now()}_${i}`,
						scopeMode: scopeMode === "account" ? "account" : "platform",
						platform: String(r.platform ?? "all"),
						...(r.accountId ? { accountId: String(r.accountId) } : {}),
						field,
						mode: String(r.mode ?? "merge") === "replace" ? "replace" : "merge",
						position: position === "prepend" ? "prepend" : "append",
						text,
					};
				},
			);

			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			// requiredText.rules is the one home for these lines: a stale copy in
			// the publishing profiles would come back through the drawer.
			const next = {
				...gen,
				requiredText: { rules },
				...(Array.isArray(gen.publishingProfiles)
					? { publishingProfiles: stripProfileTextRules(gen.publishingProfiles as Array<Record<string, unknown>>) }
					: {}),
			};

			const { data, error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: next,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId)
				.select("id, generation_settings")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				requiredText: (data?.generation_settings as Record<string, unknown>)
					?.requiredText,
			};
		},
	},
	{
		name: "pipeline_set_publishing_profiles",
		description:
			"Replace generation_settings.publishingProfiles — the drawer source of truth for per-account / per-platform publish settings and AI copy. Also derives defaultPublishingProfiles so Review still sees account defaults. Do not use this for captions (template-authored). textRules are moved into requiredText.rules (pipeline_set_required_text_rules), the one place required text is stored; a line already there is not added twice.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				profiles: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							scope: { type: "string", enum: ["account", "platform", "all"] },
							accountId: { type: "string" },
							accountName: { type: "string" },
							platform: { type: "string" },
							settings: {
								type: "object",
								additionalProperties: true,
								description:
									"What every post to this account (or platform) goes out with unless the post itself says otherwise: the keys of queue_set_platform_settings. youtube: type, privacyLevel 'public'|'unlisted'|'private'. tiktok: privacyLevel 'PUBLIC_TO_EVERYONE'|'MUTUAL_FOLLOW_FRIENDS'|'SELF_ONLY', enableComment. facebook/instagram: type. instagram: trialReel, trialReelShare. An account's own win over its platform's.",
							},
							textRules: {
								type: "array",
								items: { type: "object", additionalProperties: true },
							},
							aiCopy: { type: "object", additionalProperties: true },
							post: {
								type: "boolean",
								description:
									"Account profiles only. When true, unattended posting may send to this connected account. Ignored on all / platform profiles (those are text and publish rules).",
							},
						},
						required: ["scope"],
					},
				},
			},
			required: ["pipelineId", "profiles"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				publishingProfiles: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				requiredText: { type: "object", additionalProperties: true },
				note: { type: "string" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			if (!Array.isArray(args.profiles)) {
				throw new McpToolError("profiles must be an array", 400);
			}
			await assertOr(ctx, pipelineId, "editor");
			const profiles = args.profiles.map((raw, i) => {
				const p = raw as Record<string, unknown>;
				const scope =
					p.scope === "account" || p.scope === "platform" || p.scope === "all"
						? p.scope
						: null;
				if (!scope) {
					throw new McpToolError(
						`profiles[${i}].scope must be account|platform|all`,
						400,
					);
				}
				if (typeof p.platform === "string" && p.settings && typeof p.settings === "object") {
					const problem = privacyProblem(p.platform, p.settings as Record<string, unknown>) ?? trialReelProblem(p.platform, p.settings as Record<string, unknown>);
					if (problem) throw new McpToolError(`profiles[${i}]: ${problem}`, 400);
				}
				return {
					id:
						typeof p.id === "string" && p.id.trim()
							? p.id.trim()
							: `pp_${Date.now()}_${i}`,
					scope,
					...(typeof p.accountId === "string"
						? { accountId: p.accountId }
						: {}),
					...(typeof p.accountName === "string"
						? { accountName: p.accountName }
						: {}),
					...(typeof p.platform === "string" ? { platform: p.platform } : {}),
					settings:
						p.settings &&
						typeof p.settings === "object" &&
						!Array.isArray(p.settings)
							? withTrialReelType(p.settings as Record<string, unknown>)
							: {},
					textRules: Array.isArray(p.textRules) ? p.textRules : [],
					...(p.aiCopy && typeof p.aiCopy === "object"
						? { aiCopy: p.aiCopy }
						: {}),
					...(typeof p.post === "boolean" ? { post: p.post } : {}),
					...(typeof p.generate === "boolean" ? { generate: p.generate } : {}),
				};
			});
			const defaultPublishingProfiles = profiles
				.filter((p) => p.scope === "account" && typeof p.accountId === "string")
				.map((p) => ({
					accountId: p.accountId,
					accountName: p.accountName,
					platform: p.platform,
					settings: p.settings,
				}));
			const platformPublishingDefaults: Record<string, unknown> = {};
			for (const p of profiles) {
				if (p.scope === "platform" && typeof p.platform === "string") {
					platformPublishingDefaults[p.platform] = p.settings;
				}
			}
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			// Text rules live once, in requiredText.rules: fold any passed here
			// into it (a line already there is not added again) and store the
			// profiles without them.
			const folded = foldProfileTextRules(pipelineRulesFromSettings(gen), profiles);
			const next = {
				...gen,
				publishingProfiles: folded.profiles,
				defaultPublishingProfiles,
				platformPublishingDefaults,
				aiSettings: aiSettingsForCards(folded.profiles, gen.aiSettings),
				...(folded.moved.length ? { requiredText: { rules: folded.rules } } : {}),
			};
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: next,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			const lines = (rules: RequiredTextRule[]) => rules.map((r) => r.text.trim());
			return {
				ok: true,
				publishingProfiles: folded.profiles,
				...(folded.moved.length || folded.duplicates.length
					? {
							requiredText: { rules: folded.rules },
							note: `textRules are kept in requiredText.rules only.${folded.moved.length ? ` Moved: ${lines(folded.moved).join(" | ")}.` : ""}${folded.duplicates.length ? ` Already there: ${lines(folded.duplicates).join(" | ")}.` : ""}`,
						}
					: {}),
			};
		},
	},
	{
		name: "pipeline_share",
		description:
			"Owner: add/remove a collaborator or mint an invite link for a pipeline. Role viewer (review) or editor (generate/approve/schedule). list: true returns shares (id, name, email, role) and open invites. removeShareId (or removeEmail) removes a collaborator by share id, user id or email; an email also revokes its pending invites. revokeInviteId revokes an invite. team: true shares with every seat on your Team plan at role; team: false stops.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				list: { type: "boolean" },
				userIdentifier: { type: "string" },
				role: { type: "string", enum: ["viewer", "editor"] },
				removeShareId: { type: "string", description: "Share id, user id, or email." },
				removeEmail: { type: "string" },
				revokeInviteId: { type: "string", description: "Invite id or email." },
				mintLink: { type: "boolean" },
				team: {
					type: "boolean",
					description: "true: share with your whole team at role (Team plan). false: stop sharing with the team.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "owner");
			if (args.list === true) {
				return listPipelineSharesForOwner(ctx, pipelineId);
			}
			if (typeof args.removeShareId === "string" || typeof args.removeEmail === "string") {
				const target = typeof args.removeEmail === "string" ? args.removeEmail : args.removeShareId;
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.pipeline, pipelineId, target);
				if (out.matchedBy === "shareId") return { ok: true, removed: true, shareId: target };
				return {
					ok: true,
					removed: out.removedShares.length > 0,
					removedShares: out.removedShares,
					revokedInvites: out.revokedInvites,
				};
			}
			if (typeof args.revokeInviteId === "string") {
				if (classifyRevokeTarget(args.revokeInviteId).kind === "email") {
					const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.pipeline, pipelineId, args.revokeInviteId);
					return { ok: true, revoked: true, revokedInvites: out.revokedInvites, removedShares: out.removedShares };
				}
				const { data, error } = await ctx.supabase
					.from("pipeline_invites")
					.update({ revoked_at: new Date().toISOString() })
					.eq("id", args.revokeInviteId)
					.eq("pipeline_id", pipelineId)
					.is("revoked_at", null)
					.select("id");
				if (error) throw shareMcpError(error, "pipeline", "id");
				if (!data?.length) throw new McpToolError("Open invite not found on this pipeline", 404);
				return { ok: true, revoked: true, inviteId: args.revokeInviteId };
			}
			const role = args.role === "editor" ? "editor" : "viewer";
			if (typeof args.team === "boolean") {
				const { hasFeature } = await import("@/lib/plan/entitlements-read");
				if (args.team && !(await hasFeature(ctx.userId, "team_share").catch(() => false))) {
					throw new McpToolError(
						"Sharing with a whole team needs the Team plan. Tell the user they can upgrade, or share with each person by userIdentifier.",
						402,
					);
				}
				const { setPipelineTeamShare } = await import("@/lib/pipeline/team-share");
				const result = await setPipelineTeamShare(ctx.supabase, {
					pipelineId,
					ownerId: ctx.userId,
					role: args.team ? role : null,
				});
				return { ok: true, team: args.team, role: args.team ? role : null, ...result };
			}
			if (args.mintLink === true) {
				const { data, error } = await ctx.supabase
					.from("pipeline_invites")
					.insert({
						pipeline_id: pipelineId,
						role,
						token: generateInviteToken(),
						created_by: ctx.userId,
						expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
					})
					.select("id, token")
					.single();
				if (error) throw shareMcpError(error, "pipeline");
				return {
					ok: true,
					inviteId: data.id,
					path: `/app/media/pipeline-invite/${data.token}`,
				};
			}
			const ident = optString(args, "userIdentifier");
			if (!ident)
				throw new McpToolError("userIdentifier or mintLink is required", 400);
			const { resolveUserIdentifier } = await import("@/lib/share/members");
			const resolved = await resolveUserIdentifier(ctx.supabase, ident);
			if (!resolved.ok) throw new McpToolError(resolved.error, resolved.status);
			const { closeForeignNames } = await import("@/lib/pipeline/selection-names");
			await closeForeignNames(ctx.supabase, [pipelineId]);
			const { error } = await ctx.supabase.from("pipeline_shares").upsert(
				{
					pipeline_id: pipelineId,
					user_id: resolved.userId,
					role,
					added_by: ctx.userId,
					via_team: false,
				},
				{ onConflict: "pipeline_id,user_id" },
			);
			if (error) throw shareMcpError(error, "pipeline");
			return { ok: true };
		},
	},
	{
		name: "pipeline_set_agent",
		description:
			"Enable or update Auto generation (timeSlots / activeDays / timezone / ideasPerRun / brandIdeasPerRun / narrateSlides / karaokeCaptions + karaoke style) and Auto posting (postingEnabled / postingTimeSlots / postingTimezone / postingActiveDays plus publish policy review | post_now | next_slot | scheduled_for). Generation and posting each have their own hour slots and days. Same hour may be chosen by many pipelines — they serialize FCFS by who first saved that hour. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				enabled: { type: "boolean" },
				ideasPerRun: {
					type: "number",
					description:
						"Legacy alias of brandIdeasPerRun (1–20).",
				},
				brandIdeasPerRun: {
					type: "number",
					description:
						"Own-brand ideas per wake (0–20). Documents and RSS use this budget first; leftover footage is brand clips.",
				},
				timezone: { type: "string" },
				hours: {
					type: "array",
					items: { type: "number" },
					description: "Legacy hour list (treated as HH:00). Prefer timeSlots.",
				},
				timeSlots: {
					type: "array",
					items: { type: "string" },
					description:
						"Whole hours as HH:00, e.g. ['09:00','15:00']. Minutes are ignored.",
				},
				activeDays: {
					type: "array",
					items: { type: "number" },
					description: "Weekdays 0=Sunday … 6=Saturday. Omit to keep current.",
				},
				postingEnabled: { type: "boolean" },
				postingTimezone: { type: "string" },
				postingTimeSlots: {
					type: "array",
					items: { type: "string" },
					description: "Auto-posting hours as HH:00.",
				},
				postingActiveDays: {
					type: "array",
					items: { type: "number" },
					description: "Auto-posting weekdays 0=Sunday … 6=Saturday.",
				},
				publish: {
					type: "string",
					enum: ["review", "post_now", "next_slot", "scheduled_for"],
					description:
						"After videos. review: the user approves each video. The others let a video that passed its check go out with nobody approving it: set one only when the user asks.",
				},
				autoApprove: { type: "boolean" },
				accountIds: { type: "array", items: { type: "string" } },
				delayDays: {
					type: "number",
					description:
						"Days to wait after a posting wake when publish is scheduled_for.",
				},
				delayHours: {
					type: "number",
					description:
						"Hours to wait after a posting wake (0–23) when publish is scheduled_for.",
				},
				notes: { type: "string" },
				avatarLooks: {
					type: "object",
					description:
						"Daily avatar looks. Omit to keep the saved value; passing it replaces the whole object. varyClothes false keeps one outfit all day.",
					properties: {
						enabled: { type: "boolean", default: false },
						imagesPerRun: { type: "number" },
						videosPerRun: { type: "number" },
						videoMode: { type: "string", enum: ["i2v", "talking"] },
						talkingPoints: { type: "string" },
						varyClothes: { type: "boolean", default: false },
					},
					additionalProperties: true,
				},
				photoTimeOfDay: {
					type: "object",
					description:
						"Light for generated photos. source generated follows the pipeline clock when the photo is made; source set always uses value.",
					properties: {
						enabled: { type: "boolean", default: false },
						source: { type: "string", enum: ["generated", "set"], default: "generated" },
						value: {
							type: "string",
							default: "morning",
							enum: [
								"sunrise",
								"morning",
								"midday",
								"afternoon",
								"evening",
								"sunset",
								"night",
							],
						},
					},
					additionalProperties: false,
				},
				documentTreatment: {
					type: "string",
					enum: ["slideshow", "storyline"],
				},
				narrateSlides: { type: "boolean" },
				claimStrength: {
					type: "integer",
					minimum: 1,
					maximum: 5,
					description:
						"How strongly titles, hooks and social copy put things: 1 most careful (the speaker's words, no figures or promised results), 3 standard, 5 boldest (still true to the footage). On-screen captions are unaffected.",
				},
				karaokeCaptions: {
					type: "boolean",
					description:
						"Burn karaoke word highlighting when a clip or generated voice has audio.",
				},
				karaoke: {
					type: "object",
					description:
						"Karaoke caption style (preset, animation, colors, font). Used when karaokeCaptions is on.",
					properties: {
						enabled: { type: "boolean" },
						presetId: { type: "string" },
						animationStyle: { type: "string" },
						textColor: { type: "string" },
						highlightColor: { type: "string" },
						backgroundColor: { type: "string" },
						backgroundOpacity: { type: "number" },
						fontScale: { type: "number" },
						fontFamily: { type: "string" },
					},
				},
				generateLeadMinutes: { type: "number" },
				ctaKind: {
					type: "string",
					enum: [
						"visit_website",
						"comment",
						"like",
						"share",
						"buy",
						"subscribe",
						"join",
						"follow",
						"save",
						"custom",
					],
				},
				ctaUrl: { type: "string" },
				ctaMessage: { type: "string" },
				ctaCommentWord: { type: "string" },
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				agent: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "editor");
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const {
				mergeSlotClaims,
				normalizePipelineAgent,
				slotsFarEnough,
			} = await import("@/lib/pipeline/agent/settings");
			const prev = normalizePipelineAgent(gen.agent);
			const timeSlots = Array.isArray(args.timeSlots)
				? args.timeSlots
				: Array.isArray(args.hours)
					? args.hours.map((h) => Number(h)).filter((h) => Number.isInteger(h))
					: prev.slots;
			const mergedSlots = mergeSlotClaims(prev.slots, timeSlots);
			const postingSlotsRaw = Array.isArray(args.postingTimeSlots)
				? args.postingTimeSlots
				: prev.posting.slots;
			const mergedPostingSlots = mergeSlotClaims(
				prev.posting.slots,
				postingSlotsRaw,
			);
			const publish = optString(args, "publish") ?? prev.posting.publish;
			const autoApprove =
				optBool(args, "autoApprove") ??
				// Choosing what happens After videos is the switch, as in Publish settings.
				(optString(args, "publish") ? publish !== "review" : prev.posting.autoApprove);
			const brandIdeasPerRun: number =
				typeof args.brandIdeasPerRun === "number"
					? Number(args.brandIdeasPerRun)
					: typeof args.ideasPerRun === "number"
						? Number(args.ideasPerRun)
						: prev.brandIdeasPerRun;
			const next = normalizePipelineAgent({
				...prev,
				enabled: optBool(args, "enabled") ?? prev.enabled,
				brandIdeasPerRun,
				timezone: optString(args, "timezone") ?? prev.timezone,
				slots: slotsFarEnough(mergedSlots) ? mergedSlots : prev.slots,
				activeDays: Array.isArray(args.activeDays)
					? args.activeDays
					: prev.activeDays,
				publish,
				autoApprove,
				accountIds: Array.isArray(args.accountIds)
					? args.accountIds
					: prev.posting.accountIds,
				delayDays:
					typeof args.delayDays === "number"
						? args.delayDays
						: prev.posting.delayDays,
				delayHours:
					typeof args.delayHours === "number"
						? args.delayHours
						: prev.posting.delayHours,
				notes: optString(args, "notes") ?? prev.notes,
				documentTreatment:
					optString(args, "documentTreatment") ?? prev.documentTreatment,
				narrateSlides: optBool(args, "narrateSlides") ?? prev.narrateSlides,
				claimStrength:
					args.claimStrength !== undefined
						? normalizeClaimStrength(args.claimStrength)
						: prev.claimStrength,
				avatarLooks:
					args.avatarLooks !== undefined ? args.avatarLooks : prev.avatarLooks,
				photoTimeOfDay:
					args.photoTimeOfDay !== undefined
						? args.photoTimeOfDay
						: prev.photoTimeOfDay,
				karaokeCaptions:
					optBool(args, "karaokeCaptions") ?? prev.karaokeCaptions,
				karaoke:
					args.karaoke && typeof args.karaoke === "object"
						? { ...prev.karaoke, ...(args.karaoke as object) }
						: prev.karaoke,
				generateLeadMinutes:
					typeof args.generateLeadMinutes === "number"
						? args.generateLeadMinutes
						: prev.generateLeadMinutes,
				cta: {
					...prev.cta,
					kind: optString(args, "ctaKind") ?? prev.cta?.kind,
					url: optString(args, "ctaUrl") ?? prev.cta?.url,
					message: optString(args, "ctaMessage") ?? prev.cta?.message,
					commentWord:
						optString(args, "ctaCommentWord") ?? prev.cta?.commentWord,
				},
				posting: {
					...prev.posting,
					enabled: optBool(args, "postingEnabled") ?? prev.posting.enabled,
					timezone: optString(args, "postingTimezone") ?? prev.posting.timezone,
					slots: slotsFarEnough(mergedPostingSlots)
						? mergedPostingSlots
						: prev.posting.slots,
					activeDays: Array.isArray(args.postingActiveDays)
						? args.postingActiveDays
						: prev.posting.activeDays,
					publish,
					autoApprove,
					accountIds: Array.isArray(args.accountIds)
						? args.accountIds
						: prev.posting.accountIds,
					delayDays:
						typeof args.delayDays === "number"
							? args.delayDays
							: prev.posting.delayDays,
					delayHours:
						typeof args.delayHours === "number"
							? args.delayHours
							: prev.posting.delayHours,
				},
			});
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: { ...gen, agent: next },
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true, agent: next };
		},
	},
	{
		name: "pipeline_plan_from_sources",
		description:
			"Run the Qwen 3.8 planner on a pipeline now: read selected PDFs/text, RSS article body_text, and footage, emit a JSON plan, apply template groups + merge rows, and enqueue sibling jobs (OCR / SVG / T2V / generate_run). Does not wait for Wan. Requires editor access. Long-running when a GPU box completes the 27B pass.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				notes: { type: "string" },
				applyOnly: {
					type: "boolean",
					description:
						"Skip llama-server; apply a heuristic plan from sources.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				plan: { type: "object", additionalProperties: true },
				jobIds: { type: "array", items: { type: "string" } },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertOr(ctx, pipelineId, "editor");
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const { normalizePipelineAgent } = await import(
				"@/lib/pipeline/agent/settings"
			);
			const { planPipeline } = await import("@/lib/pipeline/agent/dispatch");
			let agent = normalizePipelineAgent(gen.agent);
			if (optString(args, "notes"))
				agent = { ...agent, notes: optString(args, "notes") };
			const planned = await planPipeline({
				userId: ctx.userId,
				pipelineId,
				agent,
				gen,
				applyOnly: optBool(args, "applyOnly") === true,
			});
			const { commitPipelineSettings } = await import(
				"@/lib/pipeline/agent/look-compose-sync"
			);
			const saved = await commitPipelineSettings(
				ctx.supabase,
				pipelineId,
				planned.gen as Record<string, unknown>,
			);
			if (!saved) throw new McpToolError("Could not save the plan", 500);
			return {
				ok: true,
				plan: planned.plan,
				jobIds: planned.agent.workGraph?.jobIds ?? [],
				nextStep: {
					workflow: "publish",
					step: 1,
					label: "Poll enqueued jobs, then generate_run if it was not queued",
					tool: "mcp_job_list",
					args: {},
				},
			};
		},
	},
];

/** The styles a video can be made in on this pipeline: the built-in ones and the ones saved on it. */
function videoStyleList(generationSettings: Record<string, unknown>): Array<Record<string, unknown>> {
	const agent = (generationSettings.agent ?? {}) as Record<string, unknown>;
	const saved = savedRecipesFromSetting(agent.savedStyles);
	const row = (r: (typeof STYLE_RECIPES)[number], isSaved: boolean) => ({
		id: r.id,
		name: r.name,
		family: r.family,
		summary: r.summary,
		slots: r.slots.map((s) => `${s.role}${s.optional ? "?" : ""}`),
		...(isSaved ? { saved: true } : {}),
	});
	return [...saved.map((r) => row(r, true)), ...STYLE_RECIPES.map((r) => row(r, false))];
}
