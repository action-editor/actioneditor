import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { withoutIngestTokens } from "@/lib/bulk-generate/merge-ingest";
import { visibleRenderTemplateIds } from "@/lib/bulk-generate/types";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	assertPipelineAccess,
	listSharedPipelines,
	PipelineAccessError,
	resolvePendingPipelineInvites,
} from "@/lib/pipeline/access";
import { withOwnFileNames } from "@/lib/pipeline/selection-names";
import { foreignTemplateIds } from "@/lib/pipeline/template-refs";
import { effectiveSourceKit } from "@/lib/source/project-kit";
import { indexSelectedFiles } from "@/lib/storage/provider-file-index";
import { canImportSocialPlan } from "@/lib/social/pipeline";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Pipeline Configs API
 *
 * CRUD for per-pipeline generation settings (subtitles, video gen, image gen, etc.).
 *
 * GET    /api/pipeline-configs
 * POST   /api/pipeline-configs  (create new pipeline config)
 * PATCH  /api/pipeline-configs  (update name, generation_settings, sort_order,
 *                                or `mergeTable`: a table a run on a machine's
 *                                page imported, lib/bulk-generate/table-write.ts)
 * DELETE /api/pipeline-configs?id=...
 *
 * Listing scope: every pipeline the caller owns, plus the ones shared with
 * them (pipeline_shares). An `experienceId` a stale client still sends is
 * ignored.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET() {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	const { data, error } = await supabase
		.from("pipeline_configs")
		.select("*")
		.eq("user_id", userId)
		.order("sort_order", { ascending: true })
		.order("created_at", { ascending: true });

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	const configs: Record<string, unknown>[] = [...(data ?? [])];
	const seen = new Set(configs.map((c) => String(c.id)));

	// Convert any pending email invites addressed to this user into real
	// shares first, so a freshly-invited collaborator sees the pipeline the
	// moment they open the editor.
	await resolvePendingPipelineInvites(supabase, userId);

	// Augment with pipelines shared *with* this user.
	try {
		const shared = await listSharedPipelines(supabase, userId);
		const sharedIds = shared
			.map((s) => s.id)
			.filter((id) => !seen.has(id));
		if (sharedIds.length > 0) {
			const { data: sharedConfigs } = await supabase
				.from("pipeline_configs")
				.select("*")
				.in("id", sharedIds);
			const roleById = new Map(shared.map((s) => [s.id, s.role]));
			for (const cfg of sharedConfigs ?? []) {
				const id = String(cfg.id);
				if (seen.has(id)) continue;
				seen.add(id);
				const role = roleById.get(id) ?? "viewer";
				configs.push({
					...cfg,
					// Below editor: the ingest tokens would let them post rows anyway.
					...(role === "viewer"
						? { generation_settings: withoutIngestTokens(cfg.generation_settings) }
						: {}),
					shared_role: role,
				});
			}
		}
	} catch (e) {
		console.warn("[pipeline-configs] Failed to load shared pipelines:", e);
	}

	attachEffectiveSourceKits(configs);

	return Response.json({ configs, scope: "user" });
}

/**
 * Stamp each config with `source_kit`: the files, ids and brand guide read from
 * its settings in one normalized shape, which is what social copy, the worker
 * planner and the editor read.
 */
function attachEffectiveSourceKits(configs: Record<string, unknown>[]): void {
	for (const config of configs) {
		config.source_kit = effectiveSourceKit(
			(config.generation_settings as Record<string, unknown>) ?? {},
		);
	}
}

// ─── POST (create) ──────────────────────────────────────────────────────────

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Determine next sort_order
	const { data: existing } = await supabase
		.from("pipeline_configs")
		.select("sort_order")
		.eq("user_id", userId)
		.order("sort_order", { ascending: false })
		.limit(1);

	const nextOrder = (existing?.[0]?.sort_order ?? -1) + 1;

	const foreign = await foreignTemplateIds(supabase, {
		userId,
		pipelineOwnerId: userId,
		pipelineId: null,
		prevSettings: {},
		nextSettings: body.generationSettings,
	});
	if (foreign.length > 0) {
		return Response.json(
			{ error: "Template not found", templateIds: foreign },
			{ status: 403 },
		);
	}

	const row = {
		user_id: userId,
		name: (body.name as string) || "Untitled Pipeline",
		// A file that is somebody else's is chosen by its address, never by its id.
		generation_settings: await withOwnFileNames(supabase, {
			userId,
			ownerId: userId,
			prevSettings: {},
			nextSettings: (body.generationSettings as Record<string, unknown>) || {},
		}),
		sort_order: nextOrder,
	};

	const { data, error } = await supabase
		.from("pipeline_configs")
		.insert(row)
		.select()
		.single();

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ config: data }, { status: 201 });
}

// ─── PATCH (update) ──────────────────────────────────────────────────────────

export async function PATCH(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const id = body.id as string;
	if (!id) {
		return Response.json({ error: "id required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Authorize: owner or an editor-level collaborator may update settings.
	let pipelineOwnerId: string;
	try {
		pipelineOwnerId = (await assertPipelineAccess(supabase, id, userId, "editor")).ownerId;
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	// If updating generation_settings, merge with existing so partial updates
	// (e.g. only subtitles) don't overwrite other settings (e.g. videoGeneration).
	let mergedSettings: Record<string, unknown> | undefined;
	let storedSettings: Record<string, unknown> = {};
	const { parseMergeTableWrite, writeMergeTable } = await import("@/lib/bulk-generate/table-write");
	const tableWrite = parseMergeTableWrite(body.mergeTable);
	if (body.mergeTable !== undefined && !tableWrite) {
		return Response.json({ error: "mergeTable needs a groupId and an import" }, { status: 400 });
	}
	if (body.generationSettings !== undefined || tableWrite) {
		const { data: existing } = await supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", id)
			.single();

		const prev =
			(existing?.generation_settings as Record<string, unknown>) ?? {};
		storedSettings = prev;
		const patch = (body.generationSettings ?? {}) as Record<string, unknown>;
		mergedSettings = { ...prev, ...patch };

		// `bulkGenerate` merges one level deeper than everything else, because it
		// holds the Merge Data table: dozens of rows a collaborator may be editing
		// on another device. A client that is only saving, say, a reframe toggle
		// omits `mergeData` and must not thereby delete those rows. Same rule the
		// MCP `pipeline_set_generate_section` write already follows.
		if (patch.bulkGenerate && typeof patch.bulkGenerate === "object") {
			const { mergeBulkGeneratePatch } = await import(
				"@/lib/bulk-generate/template-groups"
			);
			const prevBulk = (prev.bulkGenerate as Record<string, unknown>) ?? {};
			const nextBulk = mergeBulkGeneratePatch(
				prevBulk,
				patch.bulkGenerate as Record<string, unknown>,
			);
			const prevVisible = visibleRenderTemplateIds(prevBulk);
			const nextVisible = visibleRenderTemplateIds(nextBulk);
			const visibilityChanged =
				prevVisible.join("\0") !== nextVisible.join("\0");
			if (visibilityChanged && !(await canImportSocialPlan(userId))) {
				nextBulk.visibleRenderTemplateIds = prevVisible;
			}
			mergedSettings.bulkGenerate = nextBulk;
		}
		if (tableWrite) {
			let written: ReturnType<typeof writeMergeTable>;
			try {
				written = writeMergeTable(mergedSettings.bulkGenerate as Record<string, unknown> | undefined, tableWrite);
			} catch (e) {
				return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
			}
			if (!written) {
				return Response.json({ error: "That video group is no longer in this pipeline." }, { status: 409 });
			}
			mergedSettings.bulkGenerate = written;
		}
		const { absorbDeprecatedPreset } = await import(
			"@/lib/bulk-generate/absorb-preset"
		);
		mergedSettings = absorbDeprecatedPreset(mergedSettings).gen;

		// Settings name templates that everyone on the pipeline can then open
		// and that ratio adapt rewrites: only ones the caller can already reach.
		const foreign = await foreignTemplateIds(supabase, {
			userId,
			pipelineOwnerId,
			pipelineId: id,
			prevSettings: prev,
			nextSettings: mergedSettings,
		});
		if (foreign.length > 0) {
			return Response.json(
				{ error: "Template not found", templateIds: foreign },
				{ status: 403 },
			);
		}
		// They link everyone on the pipeline to its files, too: one that is
		// somebody else's is chosen by its address, never by its id.
		mergedSettings = await withOwnFileNames(supabase, { userId, ownerId: pipelineOwnerId, prevSettings: prev, nextSettings: mergedSettings });
	}

	const update: Record<string, unknown> = {
		updated_at: new Date().toISOString(),
	};

	if (body.name !== undefined) update.name = body.name;
	if (mergedSettings !== undefined) update.generation_settings = mergedSettings;
	if (body.sortOrder !== undefined) update.sort_order = body.sortOrder;

	const { data, error } = await supabase
		.from("pipeline_configs")
		.update(update)
		.eq("id", id)
		.select()
		.single();

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	if (!data) {
		return Response.json({ error: "Not found" }, { status: 404 });
	}

	if (mergedSettings?.selectedFiles !== undefined) {
		// Our own record of where each selected HighLevel file lives; only
		// entries this save added or re-addressed are written.
		await indexSelectedFiles(
			supabase,
			userId,
			mergedSettings.selectedFiles,
			storedSettings.selectedFiles,
		);
	}

	return Response.json({ config: data });
}

// ─── DELETE ──────────────────────────────────────────────────────────────────

export async function DELETE(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const id = searchParams.get("id");

	if (!id) {
		return Response.json({ error: "id required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Only the owner may delete a pipeline (not shared collaborators).
	try {
		await assertPipelineAccess(supabase, id, userId, "owner");
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const { error } = await supabase
		.from("pipeline_configs")
		.delete()
		.eq("id", id);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ ok: true });
}
