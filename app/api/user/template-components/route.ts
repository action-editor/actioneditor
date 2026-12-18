import { composeTemplateComponents } from "@/lib/template/components/compose";
import {
	compactKind,
	listComponents,
	listKinds,
	upsertUserComponent,
} from "@/lib/template/components/db";
import { KIND_DEFS } from "@/lib/template/components/catalog";
import type { ComponentRatio } from "@/lib/template/components/types";
import { COMPONENT_RATIOS } from "@/lib/template/components/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

async function requireUser() {
	const userId = await getCookieUserId();
	if (!userId) {
		return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
	}
	return { userId, supabase: getServiceSupabase() };
}

export async function GET(request: Request) {
	const ctx = await requireUser();
	if ("error" in ctx) return ctx.error;
	const url = new URL(request.url);
	const ratio = url.searchParams.get("ratio") ?? undefined;
	const role = url.searchParams.get("role") ?? undefined;
	const kinds = await listKinds(ctx.supabase);
	const components = await listComponents(ctx.supabase, {
		ratio,
		role,
		userId: ctx.userId,
	});
	return Response.json({
		kinds: kinds.map(compactKind),
		components: components.map((c) => ({
			id: c.id,
			kindSlug: c.kind_slug,
			ratio: c.ratio,
			width: c.width,
			height: c.height,
			zones: c.zones,
			durationSeconds: c.duration_seconds,
			isBuiltin: c.is_builtin,
			kind: c.kind ? compactKind(c.kind) : undefined,
		})),
	});
}

export async function POST(request: Request) {
	const ctx = await requireUser();
	if ("error" in ctx) return ctx.error;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (body.op === "compose" || Array.isArray(body.scenes)) {
		try {
			const ratios = Array.isArray(body.ratios)
				? (body.ratios as string[])
				: typeof body.ratio === "string"
					? [body.ratio]
					: ["9:16"];
			const result = await composeTemplateComponents({
				userId: ctx.userId,
				ratios,
				name: typeof body.name === "string" ? body.name : undefined,
				projectId: typeof body.projectId === "string" ? body.projectId : undefined,
				scenes: (body.scenes as never) ?? [],
				narration: body.narration as never,
				brandGuide: body.brandGuide as never,
				pipelineId: typeof body.pipelineId === "string" ? body.pipelineId : undefined,
				groupId: typeof body.groupId === "string" ? body.groupId : undefined,
				sceneTransition:
					body.sceneTransition === "crossfade" ||
					body.sceneTransition === "dipToBlack" ||
					body.sceneTransition === "cut"
						? body.sceneTransition
						: undefined,
			});
			return Response.json(result);
		} catch (e) {
			return Response.json(
				{ error: e instanceof Error ? e.message : "Compose failed" },
				{ status: 400 },
			);
		}
	}

	const kindSlug = String(body.kindSlug ?? "");
	const ratio = String(body.ratio ?? "") as ComponentRatio;
	if (!KIND_DEFS.some((k) => k.slug === kindSlug)) {
		return Response.json({ error: "Unknown kind" }, { status: 400 });
	}
	if (!(COMPONENT_RATIOS as readonly string[]).includes(ratio)) {
		return Response.json({ error: "Unsupported ratio" }, { status: 400 });
	}
	const row = await upsertUserComponent(ctx.supabase, ctx.userId, {
		kindSlug,
		ratio,
		width: Number(body.width) || 1080,
		height: Number(body.height) || 1920,
		zones: (body.zones as Record<string, unknown>) ?? {},
		edit: (body.edit as Record<string, unknown>) ?? null,
		durationSeconds: Number(body.durationSeconds) || 5,
	});
	return Response.json({ component: row });
}
