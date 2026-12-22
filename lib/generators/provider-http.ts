/**
 * What the /api/providers/<id>/{browse,import,models,generate} routes do, apart from reading the
 * session cookie: the route files hand in the signed-in user's id (or null) and return the answer.
 *
 * One place finds the adapter, the manifest's descriptor and the person's own key
 * (`providerContext`), and one mapping turns a failed vendor call into a status and a sentence
 * (lib/generators/provider-errors.ts). Every answer is `Cache-Control: no-store`; an error is
 * `{ error, code? }`. A key is never put in an answer: a vendor's own words are quoted only for a
 * refused input, with the stored secrets taken out first.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getIntegration } from "@/integrations/index";
import { startExternalJob, type StartExternalJobResult } from "@/lib/generators/external-job";
import { importProviderItem, type ImportProviderResult } from "@/lib/generators/import";
import { mapProviderError, PROVIDER_ERROR_STATUS } from "@/lib/generators/provider-errors";
import { generatorProvider } from "@/lib/generators/registry";
import type {
	FetchLike,
	GeneratorProvider,
	ProviderBrowseItem,
	ProviderBrowsePage,
	ProviderDescriptor,
	ProviderModel,
	ProviderSecrets,
} from "@/lib/generators/types";
import { getProviderSecrets, markProviderNeedsReconnect } from "@/lib/credentials/provider-credentials";
import { getServiceSupabase } from "@/lib/supabase/service";

const NO_STORE = { "Cache-Control": "no-store" };

/** Entries a browse page carries when the page does not say, and the most it may ask for. */
export const BROWSE_DEFAULT_LIMIT = 24;
export const BROWSE_MAX_LIMIT = 100;

/** The most a generate or import body may be. Media inputs are addresses, never bytes. */
const MAX_BODY_BYTES = 200_000;

/** Stand-ins for everything outside this file, under the names of what they replace. Tests only. */
export interface ProviderRouteDeps {
	supabase?: SupabaseClient;
	generatorProvider?: (id: string) => GeneratorProvider | null;
	/** The provider's manifest facts: its name and what it declares. */
	describe?: (id: string) => { label: string; descriptor: ProviderDescriptor } | null;
	getProviderSecrets?: typeof getProviderSecrets;
	markProviderNeedsReconnect?: typeof markProviderNeedsReconnect;
	importProviderItem?: typeof importProviderItem;
	startExternalJob?: typeof startExternalJob;
	/** Handed to the adapter, so no test calls a vendor. */
	fetchImpl?: FetchLike;
}

export function providerJson(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

export function providerErrorJson(status: number, error: string, code?: string, extra: Record<string, unknown> = {}): Response {
	return providerJson({ error, ...(code ? { code } : {}), ...extra }, status);
}

export interface ProviderContext {
	userId: string;
	supabase: SupabaseClient;
	adapter: GeneratorProvider;
	label: string;
	descriptor: ProviderDescriptor;
	/** The person's own key. Never leaves the server. */
	secrets: ProviderSecrets;
}

function describeProvider(id: string): { label: string; descriptor: ProviderDescriptor } | null {
	const manifest = getIntegration(id);
	return manifest?.provider ? { label: manifest.label, descriptor: manifest.provider } : null;
}

/**
 * The signed-in user, the provider and their key for it, or the answer that says which is
 * missing: 401 with no session, 404 for a provider this install does not offer, 409
 * `not_connected` with no key (or one marked to be connected again).
 */
export async function providerContext(
	userId: string | null,
	providerId: string,
	deps: ProviderRouteDeps = {},
): Promise<{ ok: true; ctx: ProviderContext } | { ok: false; response: Response }> {
	if (!userId) return { ok: false, response: providerErrorJson(401, "Unauthorized") };
	const adapter = (deps.generatorProvider ?? generatorProvider)(providerId);
	const described = adapter ? (deps.describe ?? describeProvider)(providerId) : null;
	if (!adapter || !described) {
		return { ok: false, response: providerErrorJson(404, "That AI account is not offered here.", "unknown_provider") };
	}
	const supabase = deps.supabase ?? getServiceSupabase();
	let secrets: ProviderSecrets | null;
	try {
		secrets = await (deps.getProviderSecrets ?? getProviderSecrets)(supabase, userId, providerId);
	} catch (err) {
		console.error("[providers] key read failed:", err instanceof Error ? err.message : err);
		return { ok: false, response: providerErrorJson(500, `Could not read your ${described.label} connection. Try again.`) };
	}
	if (!secrets) {
		return { ok: false, response: providerErrorJson(409, `Connect your ${described.label} account in Settings first.`, "not_connected") };
	}
	return { ok: true, ctx: { userId, supabase, adapter, label: described.label, descriptor: described.descriptor, secrets } };
}

/**
 * The answer for a vendor call that threw. A refused key also marks the connection, so the
 * Settings card says to connect it again and later calls answer `not_connected`.
 */
export async function providerFailure(err: unknown, ctx: ProviderContext, providerId: string, deps: ProviderRouteDeps = {}): Promise<Response> {
	const mapped = mapProviderError(err, ctx.label, ctx.secrets);
	if (mapped.code === "bad_key") {
		await (deps.markProviderNeedsReconnect ?? markProviderNeedsReconnect)(ctx.supabase, ctx.userId, providerId, mapped.message).catch((e) => {
			console.error("[providers] could not mark the connection:", e instanceof Error ? e.message : e);
		});
	}
	if (mapped.code === "provider_error") {
		// Not a ProviderError: an adapter bug. The message may hold anything, so only its name is logged.
		console.error("[providers] adapter threw", providerId, err instanceof Error ? err.name : typeof err);
	}
	return providerErrorJson(mapped.status, mapped.message, mapped.code);
}

const httpsOnly = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	try {
		return new URL(value).protocol === "https:" ? value : undefined;
	} catch {
		return undefined;
	}
};

/** A browse entry as a page gets it: the addresses kept only when they are https, so a tile never loads anything else. */
function pageItem(item: ProviderBrowseItem): ProviderBrowseItem {
	const { thumbnailUrl, previewUrl, mediaUrl, ...rest } = item;
	const thumb = httpsOnly(thumbnailUrl);
	const preview = httpsOnly(previewUrl);
	const media = httpsOnly(mediaUrl);
	return {
		...rest,
		...(thumb ? { thumbnailUrl: thumb } : {}),
		...(preview ? { previewUrl: preview } : {}),
		...(media ? { mediaUrl: media } : {}),
	};
}

const param = (url: URL, name: string, max: number): string | undefined => {
	const value = url.searchParams.get(name)?.trim();
	return value ? value.slice(0, max) : undefined;
};

/** `limit` as asked, held between 1 and {@link BROWSE_MAX_LIMIT}; the default when it is missing or not a number. */
export function browseLimit(raw: string | null): number {
	const n = Number(raw);
	if (!raw || !Number.isFinite(n)) return BROWSE_DEFAULT_LIMIT;
	return Math.min(BROWSE_MAX_LIMIT, Math.max(1, Math.floor(n)));
}

/** GET /api/providers/<id>/browse?kind=&cursor=&parentId=&q=&limit= → ProviderBrowsePage */
export async function handleProviderBrowse(request: Request, providerId: string, userId: string | null, deps: ProviderRouteDeps = {}): Promise<Response> {
	const found = await providerContext(userId, providerId, deps);
	if (!found.ok) return found.response;
	const { ctx } = found;
	const url = new URL(request.url);
	const kind = param(url, "kind", 64) ?? "";
	const declared = ctx.descriptor.browse.find((b) => b.kind === kind);
	if (!declared) {
		return providerErrorJson(400, `${ctx.label} has no list called "${kind.replace(/[^\w-]/g, "")}".`, "unknown_kind");
	}
	const query = declared.searchable ? param(url, "q", 200) : undefined;
	const cursor = param(url, "cursor", 2000);
	const parentId = param(url, "parentId", 500);
	try {
		const page = await ctx.adapter.browse(
			{
				kind,
				limit: browseLimit(url.searchParams.get("limit")),
				...(cursor ? { cursor } : {}),
				...(parentId ? { parentId } : {}),
				...(query ? { query } : {}),
			},
			ctx.secrets,
			deps.fetchImpl,
		);
		const answer: ProviderBrowsePage = {
			items: (Array.isArray(page.items) ? page.items : []).slice(0, BROWSE_MAX_LIMIT).map(pageItem),
			...(typeof page.nextCursor === "string" && page.nextCursor ? { nextCursor: page.nextCursor } : {}),
		};
		return providerJson(answer);
	} catch (err) {
		return providerFailure(err, ctx, providerId, deps);
	}
}

/**
 * A provider's model list, kept for a minute per person. One list can cost many vendor reads
 * (HeyGen: the templates, each template's fields, the languages) and the form asks for it again
 * for every estimate. Kept in this server instance only; a test that injects its own fetch or
 * adapter is never answered from it.
 */
const MODELS_TTL_MS = 60_000;
const MODELS_KEPT = 200;
const modelsKept = new Map<string, { at: number; models: ProviderModel[] }>();

async function providerModels(
	ctx: { adapter: Pick<GeneratorProvider, "models">; secrets: ProviderSecrets },
	userId: string | null,
	providerId: string,
	deps: ProviderRouteDeps,
): Promise<ProviderModel[]> {
	const keep = Boolean(userId) && Object.keys(deps).length === 0;
	const key = `${userId}:${providerId}`;
	if (keep) {
		const hit = modelsKept.get(key);
		if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.models;
	}
	const models = await ctx.adapter.models(ctx.secrets, deps.fetchImpl);
	if (keep) {
		if (modelsKept.size >= MODELS_KEPT) modelsKept.clear();
		modelsKept.set(key, { at: Date.now(), models });
	}
	return models;
}

/** GET /api/providers/<id>/models → { models } */
export async function handleProviderModels(providerId: string, userId: string | null, deps: ProviderRouteDeps = {}): Promise<Response> {
	const found = await providerContext(userId, providerId, deps);
	if (!found.ok) return found.response;
	const { ctx } = found;
	try {
		return providerJson({ models: await providerModels(ctx, userId, providerId, deps) });
	} catch (err) {
		return providerFailure(err, ctx, providerId, deps);
	}
}

/** A JSON object body up to {@link MAX_BODY_BYTES}, or null. */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
	try {
		const text = await request.text();
		if (text.length > MAX_BODY_BYTES) return null;
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

const IMPORT_STATUS: Record<Extract<ImportProviderResult, { ok: false }>["code"], number> = {
	not_connected: 409,
	unknown_provider: 404,
	not_importable: 400,
	storage_full: 413,
	too_large: 413,
	provider_error: 502,
	failed: 500,
};

/** POST /api/providers/<id>/import { kind, id, folderId? } → ImportProviderResult */
export async function handleProviderImport(request: Request, providerId: string, userId: string | null, deps: ProviderRouteDeps = {}): Promise<Response> {
	const found = await providerContext(userId, providerId, deps);
	if (!found.ok) return found.response;
	const { ctx } = found;
	const body = await readBody(request);
	const kind = typeof body?.kind === "string" ? body.kind.trim() : "";
	const id = typeof body?.id === "string" ? body.id.trim() : "";
	const folderId = typeof body?.folderId === "string" && body.folderId.trim() ? body.folderId.trim().slice(0, 100) : undefined;
	if (!kind || !id || id.length > 500) return providerErrorJson(400, "Say which entry to import: its kind and its id.", "invalid_request");
	const declared = ctx.descriptor.browse.find((b) => b.kind === kind);
	if (!declared) return providerErrorJson(400, `${ctx.label} has no list called "${kind.replace(/[^\w-]/g, "").slice(0, 64)}".`, "unknown_kind");
	if (!declared.importable) return providerErrorJson(400, `${declared.label} from ${ctx.label} cannot be copied into your library.`, "not_importable");

	let result: ImportProviderResult;
	try {
		result = await (deps.importProviderItem ?? importProviderItem)({
			supabase: ctx.supabase,
			userId: ctx.userId,
			provider: providerId,
			kind,
			id,
			...(folderId ? { folderId } : {}),
		});
	} catch (err) {
		console.error("[providers] import threw", providerId, err instanceof Error ? err.message : err);
		return providerErrorJson(500, "Could not import this file. Try again.", "failed");
	}
	if (result.ok) return providerJson(result);
	const status = result.code === "provider_error" && result.providerCode ? PROVIDER_ERROR_STATUS[result.providerCode] : IMPORT_STATUS[result.code];
	return providerJson({ ...result, error: result.message }, status ?? 500);
}

const START_STATUS: Record<Extract<StartExternalJobResult, { ok: false }>["code"], number> = {
	not_connected: 409,
	unknown_provider: 404,
	invalid_request: 400,
	refused: 422,
	provider_error: 502,
};

/**
 * POST /api/providers/<id>/generate { model, input, idempotencyKey? } → StartExternalJobResult.
 * With `?estimate=1` nothing is submitted: the answer is `{ ok: true, estimate }`, where
 * `estimate` is `{ amount, unit }` or null when the vendor gives no price.
 */
/**
 * `filed` is the MCP tool a call is filed under and that tool's own arguments, when a generation
 * tool was pointed at the account (lib/mcp/account-provider.ts). It comes from the server's own
 * caller, never from the request: a route passes none and the row is a `provider_generate`.
 */
export async function handleProviderGenerate(
	request: Request,
	providerId: string,
	userId: string | null,
	deps: ProviderRouteDeps = {},
	filed?: { tool: string; args: Record<string, unknown> },
): Promise<Response> {
	const found = await providerContext(userId, providerId, deps);
	if (!found.ok) return found.response;
	const { ctx } = found;
	const body = await readBody(request);
	const model = typeof body?.model === "string" ? body.model.trim() : "";
	const input = body?.input && typeof body.input === "object" && !Array.isArray(body.input) ? (body.input as Record<string, unknown>) : null;
	if (!model || model.length > 200 || !input) {
		return providerErrorJson(400, "Say what to make: a model and its input.", "invalid_request");
	}
	const idempotencyKey = typeof body?.idempotencyKey === "string" && body.idempotencyKey.trim() ? body.idempotencyKey.trim().slice(0, 200) : undefined;
	const generation = { model, input };

	const url = new URL(request.url);
	const estimateOnly = ["1", "true"].includes(url.searchParams.get("estimate") ?? "");
	if (estimateOnly) {
		try {
			const known = (await providerModels(ctx, userId, providerId, deps)).find((m) => m.id === model);
			if (!known) return providerErrorJson(400, `${ctx.label} has no model called that.`, "invalid_request");
			const problem = ctx.adapter.validate(generation, known);
			if (problem) return providerErrorJson(400, problem, "invalid_request");
			const estimate = ctx.adapter.estimateCost ? await ctx.adapter.estimateCost(generation, ctx.secrets, deps.fetchImpl) : null;
			return providerJson({ ok: true, estimate: estimate ?? null });
		} catch (err) {
			return providerFailure(err, ctx, providerId, deps);
		}
	}

	let result: StartExternalJobResult;
	try {
		result = await (deps.startExternalJob ?? startExternalJob)({
			supabase: ctx.supabase,
			// From the signed session, never from the body.
			userId: ctx.userId,
			provider: providerId,
			request: generation,
			...(filed ? { tool: filed.tool, args: filed.args } : {}),
			...(idempotencyKey ? { idempotencyKey } : {}),
		});
	} catch (err) {
		console.error("[providers] generate threw", providerId, err instanceof Error ? err.message : err);
		return providerErrorJson(500, "Could not start this. Try again.", "failed");
	}
	if (result.ok) return providerJson(result);
	return providerJson({ ...result, error: result.message }, START_STATUS[result.code] ?? 500);
}
