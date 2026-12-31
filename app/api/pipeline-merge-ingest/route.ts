import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import {
	exampleIngestBody,
	importJsonIntoMergeData,
	MAX_MERGE_INGEST_ROWS,
} from "@/lib/bulk-generate/merge-data";
import {
	groupIngestToken,
	ingestTokensEqual,
	mergeIngestPath,
	newIngestToken,
} from "@/lib/bulk-generate/merge-ingest";
import {
	addMergeImport,
	createMergeImport,
	ensureGroupMergeImports,
} from "@/lib/bulk-generate/merge-imports";
import {
	boundKeysForGroup,
	normalizeBulkGenerate,
	patchGroup,
} from "@/lib/bulk-generate/template-groups";
import type { BulkGenerateConfig } from "@/lib/bulk-generate/types";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { shownOrigin } from "@/lib/site/app-origin";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Per-group merge ingest.
 *
 * GET  (session)  mint/return the group's ingest URL + field list
 * POST (token)    add a new merge import from JSON rows
 * ?replace=1      select only the new import (history stays)
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function queryIds(request: AppRequest): { pipelineId: string; groupId: string } {
	const { searchParams } = request.nextUrl;
	return {
		pipelineId: (searchParams.get("pipelineId") ?? "").trim(),
		groupId: (searchParams.get("groupId") ?? "").trim(),
	};
}

async function loadPipeline(pipelineId: string) {
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("pipeline_configs")
		.select("id, user_id, name, generation_settings")
		.eq("id", pipelineId)
		.single();
	if (error || !data) return { supabase, row: null as null };
	return { supabase, row: data };
}

function bulkFromRow(row: { generation_settings?: unknown }): BulkGenerateConfig {
	const gen =
		(row.generation_settings as Record<string, unknown> | null | undefined) ?? {};
	return normalizeBulkGenerate(gen.bulkGenerate as BulkGenerateConfig | undefined);
}

function tokenFromRequest(request: AppRequest, body: Record<string, unknown> | null): string {
	const q = request.nextUrl.searchParams.get("token")?.trim() ?? "";
	if (q) return q;
	const auth = request.headers.get("authorization") ?? "";
	const bearer = auth.replace(/^Bearer\s+/i, "").trim();
	if (bearer) return bearer;
	const fromBody = body && typeof body.token === "string" ? body.token.trim() : "";
	return fromBody;
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { pipelineId, groupId } = queryIds(request);
	if (!pipelineId || !groupId) {
		return Response.json({ error: "pipelineId and groupId are required" }, { status: 400 });
	}

	const { supabase, row } = await loadPipeline(pipelineId);
	if (!row) return Response.json({ error: "Pipeline not found" }, { status: 404 });

	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const bulk = bulkFromRow(row);
	const group = (bulk.groups ?? []).find((g) => g.id === groupId);
	if (!group) {
		return Response.json({ error: "Template group not found" }, { status: 404 });
	}
	if (group.kind === "folder") {
		return Response.json(
			{ error: "That id is a folder. Assign templates and merge rows on a video group." },
			{ status: 400 },
		);
	}

	const regenerate = request.nextUrl.searchParams.get("regenerate") === "1";
	let token = groupIngestToken(group);
	if (!token || regenerate) {
		token = newIngestToken();
		const nextBulk = patchGroup(bulk, group.id, { ingestToken: token });
		const gen =
			(row.generation_settings as Record<string, unknown> | null | undefined) ?? {};
		const { error } = await supabase
			.from("pipeline_configs")
			.update({
				generation_settings: { ...gen, bulkGenerate: nextBulk },
				updated_at: new Date().toISOString(),
			})
			.eq("id", pipelineId);
		if (error) return Response.json({ error: error.message }, { status: 500 });
	}

	const fields = boundKeysForGroup(group);
	const path = mergeIngestPath({ pipelineId, groupId: group.id, token });
	return Response.json({
		ok: true,
		path,
		url: new URL(path, shownOrigin(request)).toString(),
		fields,
		example: exampleIngestBody(fields),
		groupId: group.id,
		groupName: group.name,
		maxRows: MAX_MERGE_INGEST_ROWS,
	});
}

export async function POST(request: AppRequest) {
	const { pipelineId, groupId } = queryIds(request);
	if (!pipelineId || !groupId) {
		return Response.json({ error: "pipelineId and groupId are required" }, { status: 400 });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const bodyObj =
		body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	const token = tokenFromRequest(request, bodyObj);
	if (!token) return Response.json({ error: "token is required" }, { status: 401 });

	const { supabase, row } = await loadPipeline(pipelineId);
	if (!row) return Response.json({ error: "Pipeline not found" }, { status: 404 });

	const bulk = bulkFromRow(row);
	const group = (bulk.groups ?? []).find((g) => g.id === groupId);
	if (!group) return Response.json({ error: "Template group not found" }, { status: 404 });
	if (group.kind === "folder") {
		return Response.json(
			{ error: "That id is a folder. Assign templates and merge rows on a video group." },
			{ status: 400 },
		);
	}

	const expected = groupIngestToken(group);
	if (!expected || !ingestTokensEqual(token, expected)) {
		return Response.json({ error: "Invalid token" }, { status: 401 });
	}

	const replace =
		request.nextUrl.searchParams.get("replace") === "1" ||
		(bodyObj && bodyObj.replace === true);

	let imported;
	try {
		imported = importJsonIntoMergeData(body, boundKeysForGroup(group));
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not parse rows" },
			{ status: 400 },
		);
	}

	let nextImports;
	try {
		nextImports = addMergeImport(
			ensureGroupMergeImports(group),
			createMergeImport({
				source: "ingest",
				label: "Ingest",
				selected: true,
				data: imported.data,
			}),
			replace ? { selectOnly: true } : undefined,
		);
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not add import" },
			{ status: 400 },
		);
	}

	const nextBulk = patchGroup(bulk, group.id, { mergeImports: nextImports });
	const gen =
		(row.generation_settings as Record<string, unknown> | null | undefined) ?? {};
	const { error } = await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, bulkGenerate: nextBulk },
			updated_at: new Date().toISOString(),
		})
		.eq("id", pipelineId);
	if (error) return Response.json({ error: error.message }, { status: 500 });


	return Response.json({
		ok: true,
		appended: imported.rowCount,
		totalRows: nextBulk.groups?.find((g) => g.id === group.id)?.mergeData?.rows.length ??
			imported.data.rows.length,
		replaced: !!replace,
		unknownColumns: imported.unknownColumns,
		missingColumns: imported.missingColumns,
	});
}
