/**
 * A generation that runs on a third-party API with the starter's own key, kept as an mcp_jobs
 * row.
 *
 * The row is inserted as `running`, never `pending`, so no claim, lane wake or pending sweep
 * sees it. A webhook is only a hint: settling always asks the vendor with the starter's key.
 *
 * What is on the row:
 * - `args.__external` (lib/generators/external-marker.ts): the provider, the model, the vendor's
 *   request id, and while outputs are being copied, who holds the copy and what is already in.
 * - `args.__retried` and `args.__noTrial`: every redispatch path leaves a retried row alone, and
 *   no free credit is spent on a job the person's own account pays for.
 * - `external_provider`, `external_request_id`, `external_token` once the migration
 *   20261201210000 is applied. Until then the insert that names them is refused, the row is
 *   written without them and the token rides in the stamp. Nothing here reads the columns of
 *   another job, so a missing column never breaks one.
 * Never a key: the credential is read from user_provider_credentials by the row's `user_id`
 * each time the vendor is asked, and every vendor sentence kept has the stored secrets taken out.
 *
 * Nothing here knows a vendor. Everything vendor-specific is behind `GeneratorProvider`.
 *
 * Server only.
 */
import { appOrigin } from "@/lib/site/app-origin";
import { randomBytes, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getIntegration } from "@/integrations/index";
import { type ExternalStamp, externalStampOf } from "@/lib/generators/external-marker";
import { type ImportedProviderFile, type ImportProviderResult, storeProviderFile } from "@/lib/generators/import";
import { readProviderInput } from "@/lib/generators/input-file";
import { mapProviderError, withoutSecrets } from "@/lib/generators/provider-errors";
import { generatorProvider } from "@/lib/generators/registry";
import {
	type ExternalOutput,
	type ExternalStatus,
	type FetchLike,
	type GeneratorProvider,
	ProviderError,
	type ProviderGenRequest,
	type ProviderModel,
	type ProviderSecrets,
} from "@/lib/generators/types";
import { isChildRelatedPrompt } from "@/lib/image/gen";
import { MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";
import { recordSharedKeyUse } from "@/lib/keys/shares";
import { getProviderSecrets, markProviderNeedsReconnect, workingKeyRef } from "@/lib/credentials/provider-credentials";

/** The tool name external rows carry when no editor tool started them (the generate panel, provider_generate). */
export const PROVIDER_GENERATE_TOOL = "provider_generate";

/**
 * A job the vendor has not finished after this long is failed here. Past it the vendor is still
 * asked once: a job that finished while nobody was looking is saved, not failed.
 */
export const EXTERNAL_JOB_MAX_AGE_MS = 12 * 60 * 60_000;

/**
 * Past this nothing is asked: the job is failed as it stands. Higgsfield keeps a finished
 * request's files 7 days by default, so a later copy could not work anyway.
 */
export const EXTERNAL_JOB_HARD_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * How often the owner's open pages ask the vendor about one running job, by its age: every 10 s
 * for the first two minutes (pictures), every 30 s to ten minutes, then every minute (videos).
 */
export function externalCheckIntervalMs(ageMs: number): number {
	if (ageMs < 2 * 60_000) return 10_000;
	if (ageMs < 10 * 60_000) return 30_000;
	return 60_000;
}

/** A row whose submit never stored a request id is failed after this long. */
export const EXTERNAL_NO_REQUEST_ID_MS = 5 * 60_000;

/**
 * How long one caller may hold the copy of a finished job's files. Longer than any function
 * that settles may run (300 s), so a copy cut off with its function is taken up again.
 */
export const EXTERNAL_COPY_HOLD_MS = 6 * 60_000;

/** The wait after a failed copy: 30 s, doubling, to ten minutes. A full account waits longer. */
const COPY_RETRY_BASE_MS = 30_000;
const COPY_RETRY_MAX_MS = 10 * 60_000;
const STORAGE_FULL_RETRY_MS = 15 * 60_000;

/** A status read settles a running job at most this often (mcp_job_status, the job routes). */
export const EXTERNAL_STATUS_SETTLE_MS = 10_000;

/** A repeat start with the same idempotency key finds the first job for this long. */
const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60_000;

/** How long a refused insert of the new columns is remembered before they are tried again. */
const COLUMNS_RECHECK_MS = 5 * 60_000;

const TABLE = "mcp_jobs";
const ROW_COLUMNS = "id, user_id, tool, args, status, error, progress, created_at, updated_at";

/** Editor tools whose finished result carries one file at the top (lib/mcp/persist-generated.ts generatedPersistSpec). */
const SINGLE_FILE_RESULT_TOOLS = new Set(["editor_generate_image", "editor_compose_image", "editor_animate_image", "editor_animate_scene"]);

export interface StartExternalJobInput {
	supabase: SupabaseClient;
	/** From the signed session or the calling job. Never from a request body. */
	userId: string;
	provider: string;
	request: ProviderGenRequest;
	/** The MCP tool the row is filed under; defaults to PROVIDER_GENERATE_TOOL. */
	tool?: string;
	/** The tool's own args, kept on the row for the result and the replay record. Never a key. */
	args?: Record<string, unknown>;
	/** A repeat with the same key returns the job already started. */
	idempotencyKey?: string;
}

export type StartExternalJobResult =
	| { ok: true; jobId: string; requestId: string; status: "running" }
	| { ok: false; code: "not_connected" | "unknown_provider" | "invalid_request" | "refused" | "provider_error"; message: string };

/** Stand-ins for everything outside this file, under the names of what they replace. Tests only. */
export interface ExternalJobDeps {
	generatorProvider?: (id: string) => GeneratorProvider | null;
	/** The provider's name as a person reads it ("HeyGen"). */
	providerLabel?: (id: string) => string;
	getProviderSecrets?: typeof getProviderSecrets;
	markProviderNeedsReconnect?: typeof markProviderNeedsReconnect;
	storeProviderFile?: typeof storeProviderFile;
	/** Reads one media input the vendor could not fetch itself (lib/generators/input-file.ts). */
	readProviderInput?: typeof readProviderInput;
	/** Fails the domain rows a job held (lib/mcp/job-domain-sync.ts syncDomainOnJobEnd). */
	syncDomainOnJobEnd?: (
		supabase: SupabaseClient,
		row: { id: string; tool: string; user_id: string; args: Record<string, unknown> | null },
		outcome: { status: "error"; error: string },
	) => Promise<void>;
	/** Handed to the adapter, so no test calls a vendor. */
	fetchImpl?: FetchLike;
	now?: () => number;
	/** Where the vendor calls back: the app's public address. */
	baseUrl?: string;
}

/** Why a job ended without a file, as the row's `error` says it. */
export type ExternalJobEnd =
	| "failed"
	| "nsfw"
	| "canceled"
	| "too_old"
	| "not_saved"
	| "no_key"
	| "bad_key"
	| "not_found"
	| "no_output"
	| "unsaveable"
	| "not_accepted";

/**
 * The fixed sentence for each way a job ends without a file. Fixed, and worded so that no retry
 * pattern in lib/mcp/retryable.ts matches one (test/external-job.test.ts checks each): the
 * vendor's own words go in `result.detail`, never in `error`.
 */
export function externalJobError(end: ExternalJobEnd, label: string): string {
	switch (end) {
		case "failed":
			return `${label} could not make this. Nothing was saved.`;
		case "nsfw":
			return `${label} blocked this under its content rules. Nothing was saved.`;
		case "canceled":
			return `This was cancelled at ${label}.`;
		case "too_old":
			return `${label} did not finish this in 12 hours, so it was stopped here. Look in your ${label} account for the result.`;
		case "not_saved":
			return `The file ${label} made could not be saved to your storage in 12 hours. Import it from your ${label} account.`;
		case "no_key":
			return `Your ${label} key is no longer connected, so the result could not be collected. Connect it again in Settings, then import the file from your ${label} account.`;
		case "bad_key":
			return `${label} refused your key. Connect it again in Settings.`;
		case "not_found":
			return `${label} no longer has this request.`;
		case "no_output":
			return `${label} finished without a file.`;
		case "unsaveable":
			return `${label} made a file that cannot be kept here.`;
		case "not_accepted":
			return `${label} never confirmed this request, so it was stopped here.`;
	}
}

interface JobRow {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown> | null;
	status: string;
	error: string | null;
	progress: unknown;
	created_at: string;
	updated_at: string;
}

function labelOf(provider: string, deps: ExternalJobDeps): string {
	return deps.providerLabel?.(provider) ?? getIntegration(provider)?.label ?? provider;
}

function nowOf(deps: ExternalJobDeps): number {
	return (deps.now ?? Date.now)();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// ── The new columns, before and after their migration ──────────────────────────────────────

let columnsAbsentUntil = 0;

/** PostgREST's and Postgres's answers for a column the table does not have. */
function columnMissing(error: { code?: string; message?: string } | null | undefined): boolean {
	if (!error) return false;
	if (error.code === "PGRST204" || error.code === "42703") return true;
	return /external_(provider|request_id|token)/.test(error.message ?? "") && /column|schema cache/i.test(error.message ?? "");
}

function columnsKnownAbsent(now: number): boolean {
	return now < columnsAbsentUntil;
}

/** Tests only: forget what the last insert learned about the columns. */
export function resetExternalColumnsCheck(): void {
	columnsAbsentUntil = 0;
}

// ── Keeping keys out of the row ────────────────────────────────────────────────────────────

/** A copy of `value` with every stored secret taken out of every string in it. */
function scrubbed<T>(value: T, secrets: ProviderSecrets): T {
	const needles = Object.values(secrets).filter((s) => typeof s === "string" && s.length >= 6);
	if (needles.length === 0) return value;
	const walk = (v: unknown): unknown => {
		if (typeof v === "string") {
			let out = v;
			for (const n of needles) out = out.split(n).join("…");
			return out;
		}
		if (Array.isArray(v)) return v.map(walk);
		if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
		return v;
	};
	return walk(value) as T;
}

// ── The prompt check ───────────────────────────────────────────────────────────────────────

/** Field types whose value is a pick or an address, never words a model reads. */
const NOT_WORDS = new Set(["select", "number", "boolean", "image", "audio", "video", "browse"]);

/**
 * Every piece of free text in a request: the value of each text field, and any string the
 * model's form does not describe (a script nested in a scene list). Addresses are left out.
 */
export function promptTextsOf(request: ProviderGenRequest, model: Pick<ProviderModel, "fields">): string[] {
	const typeOf = new Map(model.fields.map((f) => [f.key, f.type]));
	const out: string[] = [];
	const walk = (v: unknown, depth: number): void => {
		if (depth > 6) return;
		if (typeof v === "string") {
			const text = v.trim();
			if (text && !/^(https?:|data:|blob:)/i.test(text)) out.push(text);
		} else if (Array.isArray(v)) {
			for (const x of v) walk(x, depth + 1);
		} else if (isRecord(v)) {
			for (const x of Object.values(v)) walk(x, depth + 1);
		}
	};
	for (const [key, value] of Object.entries(request.input ?? {})) {
		if (NOT_WORDS.has(typeOf.get(key) ?? "")) continue;
		walk(value, 0);
	}
	return out;
}

/** The sentence a refused prompt gets: the check the Comfy and Chrome picture tools run (lib/image/gen.ts). */
export const EXTERNAL_PROMPT_REFUSED = "Child-related prompts are not allowed.";

// ── Start ──────────────────────────────────────────────────────────────────────────────────

function startFailure(err: unknown, label: string, secrets: ProviderSecrets): Extract<StartExternalJobResult, { ok: false }> {
	const mapped = mapProviderError(err, label, secrets);
	switch (mapped.code) {
		case "bad_key":
			return { ok: false, code: "not_connected", message: mapped.message };
		case "invalid_request":
		case "unsupported":
		case "not_found":
			return { ok: false, code: "invalid_request", message: mapped.message };
		case "no_credit":
			return { ok: false, code: "refused", message: mapped.message };
		default:
			return { ok: false, code: "provider_error", message: mapped.message };
	}
}

async function markBadKey(supabase: SupabaseClient, userId: string, provider: string, message: string, deps: ExternalJobDeps, key?: ExternalStamp["key"]): Promise<void> {
	try {
		await (deps.markProviderNeedsReconnect ?? markProviderNeedsReconnect)(supabase, userId, provider, message, "", key);
	} catch (e) {
		console.error("[external-job] could not mark the connection:", e instanceof Error ? e.message : e);
	}
}

function webhookUrlFor(token: string, deps: ExternalJobDeps): string {
	// No known address: no callback (adapters skip an empty one); the owner's open page polls the vendor instead.
	const base = deps.baseUrl?.replace(/\/+$/, "") ?? appOrigin({ httpsOnly: true, forOthers: true });
	return base ? `${base}/api/providers/webhook/${token}` : "";
}

async function findStarted(
	supabase: SupabaseClient,
	opts: { userId: string; tool: string; provider: string; key: string; now: number },
): Promise<{ jobId: string; requestId: string } | null> {
	const { data, error } = await supabase
		.from(TABLE)
		.select("id, status, args")
		.eq("user_id", opts.userId)
		.eq("tool", opts.tool)
		.eq("args->>idempotencyKey", opts.key)
		.gte("created_at", new Date(opts.now - IDEMPOTENCY_WINDOW_MS).toISOString())
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (error || !data) return null;
	const row = data as { id: string; status: string; args: unknown };
	if (row.status === "error") return null;
	const stamp = externalStampOf(row.args);
	if (!stamp || stamp.provider !== opts.provider) return null;
	return { jobId: row.id, requestId: stamp.requestId ?? "" };
}

/** Validate, check the prompt, submit to the vendor with the user's key and file the running row. */
export async function startExternalJob(input: StartExternalJobInput, deps: ExternalJobDeps = {}): Promise<StartExternalJobResult> {
	const { supabase, userId, provider, request } = input;
	const adapter = (deps.generatorProvider ?? generatorProvider)(provider);
	if (!adapter) return { ok: false, code: "unknown_provider", message: "That AI account is not offered here." };
	const label = labelOf(provider, deps);
	if (!userId) return { ok: false, code: "not_connected", message: `Connect your ${label} account in Settings first.` };
	if (!request || typeof request.model !== "string" || !request.model.trim() || !isRecord(request.input)) {
		return { ok: false, code: "invalid_request", message: "Say what to make: a model and its input." };
	}

	let secrets: ProviderSecrets | null;
	let key: ExternalStamp["key"];
	try {
		// Which of the person's keys, first: the job is then sent, asked after and cancelled with that one.
		const ref = deps.getProviderSecrets ? null : await workingKeyRef(supabase, userId, provider);
		if (ref) key = { ownerId: ref.ownerId, connection: ref.connection ?? "" };
		secrets = await (deps.getProviderSecrets ?? getProviderSecrets)(supabase, userId, provider, "", key);
	} catch (err) {
		console.error("[external-job] key read failed:", err instanceof Error ? err.message : err);
		return { ok: false, code: "provider_error", message: `Could not read your ${label} connection. Try again.` };
	}
	if (!secrets) return { ok: false, code: "not_connected", message: `Connect your ${label} account in Settings first.` };

	const tool = input.tool?.trim() || PROVIDER_GENERATE_TOOL;
	const now = nowOf(deps);
	const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim().slice(0, 120) : "";
	if (idempotencyKey) {
		const earlier = await findStarted(supabase, { userId, tool, provider, key: idempotencyKey, now });
		if (earlier) return { ok: true, jobId: earlier.jobId, requestId: earlier.requestId, status: "running" };
	}

	let model: ProviderModel | undefined;
	try {
		model = (await adapter.models(secrets, deps.fetchImpl)).find((m) => m.id === request.model);
	} catch (err) {
		const failure = startFailure(err, label, secrets);
		if (err instanceof ProviderError && err.code === "bad_key") await markBadKey(supabase, userId, provider, failure.message, deps);
		return failure;
	}
	if (!model) return { ok: false, code: "invalid_request", message: `${label} has no model called that.` };
	const problem = adapter.validate(request, model);
	if (problem) return { ok: false, code: "invalid_request", message: withoutSecrets(problem, secrets) };
	if (promptTextsOf(request, model).some((text) => isChildRelatedPrompt(text))) {
		return { ok: false, code: "refused", message: EXTERNAL_PROMPT_REFUSED };
	}

	const jobId = randomUUID();
	const token = randomBytes(24).toString("base64url");
	const stamp: ExternalStamp = { provider, model: model.id, requestId: null, ...(key ? { key } : {}) };
	const baseArgs = scrubbed(
		{
			...(input.args ?? { provider, model: model.id, input: request.input }),
			...(idempotencyKey ? { idempotencyKey } : {}),
		},
		secrets,
	);
	// __retried: every redispatch path leaves the row alone. __noTrial: the person's own account pays.
	const argsWith = (s: ExternalStamp) => ({ ...baseArgs, __external: s, __retried: true, __noTrial: true });
	const startedAt = new Date(now).toISOString();
	const row = {
		id: jobId,
		user_id: userId,
		tool,
		status: "running",
		attempts: 0,
		started_at: startedAt,
		updated_at: startedAt,
		progress: { phase: "external", stage: "queued", message: `Sent to ${label}`, progress: 2 },
	};

	let withColumns = false;
	let insertError: { code?: string; message?: string } | null = null;
	if (!columnsKnownAbsent(now)) {
		const { error } = await supabase.from(TABLE).insert({ ...row, args: argsWith(stamp), external_provider: provider, external_token: token });
		if (!error) withColumns = true;
		else if (columnMissing(error)) columnsAbsentUntil = now + COLUMNS_RECHECK_MS;
		else insertError = error;
	}
	if (!withColumns && !insertError) {
		// The migration is not applied here yet: the stamp alone marks the row, and carries the token.
		stamp.token = token;
		const { error } = await supabase.from(TABLE).insert({ ...row, args: argsWith(stamp) });
		insertError = error;
	}
	if (insertError) {
		console.error("[external-job] could not file the job:", insertError.message);
		return { ok: false, code: "provider_error", message: "Could not start this. Try again." };
	}

	let requestId: string;
	try {
		const submitted = await adapter.submit(
			request,
			secrets,
			{
				webhookUrl: webhookUrlFor(token, deps),
				idempotencyKey: jobId,
				// The starter's own storage and nobody else's: `userId` is the session's.
				readInput: (address, opts) => (deps.readProviderInput ?? readProviderInput)(supabase, userId, address, opts),
			},
			deps.fetchImpl,
		);
		requestId = String(submitted?.requestId ?? "").trim();
		if (!requestId) throw new ProviderError("unavailable", "The vendor gave no request id.");
	} catch (err) {
		const failure = startFailure(err, label, secrets);
		if (err instanceof ProviderError && err.code === "bad_key") await markBadKey(supabase, userId, provider, failure.message, deps);
		if (!(err instanceof ProviderError)) console.error("[external-job] submit threw", provider, err instanceof Error ? err.name : typeof err);
		// No running row is left behind for a request the vendor never took.
		const failedAt = new Date(nowOf(deps)).toISOString();
		const { error } = await supabase
			.from(TABLE)
			.update({ status: "error", error: failure.message, finished_at: failedAt, updated_at: failedAt })
			.eq("id", jobId)
			.eq("status", "running");
		if (error) console.error("[external-job] could not close a job that was never submitted:", jobId, error.message);
		return failure;
	}

	stamp.requestId = requestId;
	await recordSharedKeyUse(supabase, userId, provider, "generate", model.id);
	const storeRequestId = () =>
		supabase
			.from(TABLE)
			.update({
				args: argsWith(stamp),
				updated_at: new Date(nowOf(deps)).toISOString(),
				...(withColumns ? { external_request_id: requestId } : {}),
			})
			.eq("id", jobId)
			.eq("status", "running");
	let stored = await storeRequestId();
	if (stored.error) stored = await storeRequestId();
	if (stored.error) {
		// The vendor has it and the row cannot say which request it is: settling fails the row
		// after EXTERNAL_NO_REQUEST_ID_MS, and the person finds the result in their account.
		console.error("[external-job] could not store the request id:", jobId, stored.error.message);
	}
	return { ok: true, jobId, requestId, status: "running" };
}

// ── Settle ─────────────────────────────────────────────────────────────────────────────────

export type SettleOutcome = "still_running" | "completed" | "failed" | "not_external" | "already_settled";

export interface SettleOptions {
	/** Leave a job alone when it was asked about less than this long ago (a status read). */
	minIntervalMs?: number;
	/** Move a job that is waiting out a copy to the back of the recovery poll's list. */
	touch?: boolean;
	deps?: ExternalJobDeps;
}

async function readRow(supabase: SupabaseClient, jobId: string, userId?: string): Promise<JobRow | null> {
	let query = supabase.from(TABLE).select(ROW_COLUMNS).eq("id", jobId);
	if (userId) query = query.eq("user_id", userId);
	const { data, error } = await query.maybeSingle();
	if (error) throw new Error(error.message);
	return (data as JobRow | null) ?? null;
}

/** A timestamp later than the row's own, so a write always moves `updated_at`. */
function laterIso(row: Pick<JobRow, "updated_at">, now: number): string {
	const prev = Date.parse(row.updated_at);
	return new Date(Number.isFinite(prev) ? Math.max(now, prev + 1) : now).toISOString();
}

/**
 * Write to a running row only if nobody wrote to it since it was read. `updated_at` is the
 * claim, as in redispatchFailedJob: of two callers that read the same row, one write lands.
 * Returns the row's new `updated_at`, or null when the other caller won.
 */
async function writeIfUnchanged(supabase: SupabaseClient, row: JobRow, patch: Record<string, unknown>, now: number): Promise<string | null> {
	const iso = laterIso(row, now);
	const { data, error } = await supabase
		.from(TABLE)
		.update({ ...patch, updated_at: iso })
		.eq("id", row.id)
		.eq("status", "running")
		.eq("updated_at", row.updated_at)
		.select("id")
		.maybeSingle();
	if (error) {
		console.error("[external-job] row write failed:", row.id, error.message);
		return null;
	}
	return data ? iso : null;
}

async function endDomainRows(supabase: SupabaseClient, row: JobRow, error: string, deps: ExternalJobDeps): Promise<void> {
	try {
		const sync = deps.syncDomainOnJobEnd ?? (await import("@/lib/mcp/job-domain-sync")).syncDomainOnJobEnd;
		await sync(supabase, { id: row.id, tool: row.tool, user_id: row.user_id, args: row.args }, { status: "error", error });
	} catch (e) {
		console.warn("[external-job] domain rows not closed:", row.id, e instanceof Error ? e.message : e);
	}
}

/** End a running row with one of the fixed sentences. False when it was no longer running. */
async function failRow(
	supabase: SupabaseClient,
	row: JobRow,
	stamp: ExternalStamp,
	end: ExternalJobEnd,
	label: string,
	deps: ExternalJobDeps,
	detail?: string,
): Promise<boolean> {
	const error = externalJobError(end, label);
	const at = laterIso(row, nowOf(deps));
	const { data, error: dbError } = await supabase
		.from(TABLE)
		.update({
			status: "error",
			error,
			result: { ok: false, provider: stamp.provider, model: stamp.model, reason: end, ...(detail ? { detail } : {}) },
			finished_at: at,
			updated_at: at,
		})
		.eq("id", row.id)
		.eq("status", "running")
		.select("id")
		.maybeSingle();
	if (dbError) {
		console.error("[external-job] could not fail the job:", row.id, dbError.message);
		return false;
	}
	if (!data) return false;
	await endDomainRows(supabase, row, error, deps);
	return true;
}

function percentOf(progress: unknown): number | null {
	if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0) return null;
	// An adapter may report a share of one or a percentage.
	const pct = progress <= 1 ? progress * 100 : progress;
	return Math.max(1, Math.min(95, Math.round(pct)));
}

function waitingProgress(status: Extract<ExternalStatus, { state: "queued" | "running" }>, label: string, prev: unknown): Record<string, unknown> {
	const before = isRecord(prev) && typeof prev.progress === "number" && Number.isFinite(prev.progress) ? prev.progress : 0;
	if (status.state === "queued") {
		return { phase: "external", stage: "queued", message: `Waiting in ${label}'s queue`, progress: Math.max(before, 5) };
	}
	return {
		phase: "external",
		stage: "creating",
		message: `${label} is making it`,
		progress: Math.min(95, Math.max(before, percentOf(status.progress) ?? 10)),
	};
}

function asImportedFile(value: unknown): ImportedProviderFile | null {
	if (!isRecord(value) || typeof value.url !== "string" || !value.url) return null;
	const mediaType = value.mediaType === "image" || value.mediaType === "video" || value.mediaType === "audio" ? value.mediaType : null;
	if (!mediaType) return null;
	return {
		mediaId: typeof value.mediaId === "string" ? value.mediaId : null,
		url: value.url,
		name: typeof value.name === "string" ? value.name : "",
		mediaType,
		mime: typeof value.mime === "string" ? value.mime : "",
	};
}

/** A copied file as the stamp keeps it until the row is done. */
function asStampFile(file: ImportedProviderFile | null): Record<string, unknown> | null {
	return file ? { ...file } : null;
}

/** A name for the stored file: what the caller called it, else the first words of its prompt. */
function outputName(args: Record<string, unknown>, index: number, count: number): string {
	const given = typeof args.name === "string" ? args.name.trim() : "";
	const input = isRecord(args.input) ? args.input : args;
	const words = [input.prompt, input.script, input.text].find((v) => typeof v === "string" && v.trim()) as string | undefined;
	const base = (given || (words ?? "").trim().split(/\s+/).slice(0, 8).join(" ")).slice(0, 80);
	if (!base) return "";
	return count > 1 ? `${base} ${index + 1}` : base;
}

/**
 * What the row's tool answers when it is done. `provider_generate` answers the files; an
 * editor tool also answers its first file the way finalizeGeneratedMediaResult does
 * (`url`, `mediaId`, `kept`, `persisted`), so a status read does not try to copy it again.
 */
export function externalJobResult(
	tool: string,
	stamp: Pick<ExternalStamp, "provider" | "model">,
	files: ImportedProviderFile[],
	outputs: ExternalOutput[] = [],
): Record<string, unknown> {
	const base: Record<string, unknown> = { ok: true, files, provider: stamp.provider, model: stamp.model };
	if (!SINGLE_FILE_RESULT_TOOLS.has(tool)) return base;
	const first = files[0];
	const durationSec = outputs[0]?.durationSec;
	return {
		...base,
		url: first?.url ?? null,
		mediaId: first?.mediaId ?? null,
		kept: files.map((f) => ({ mediaId: f.mediaId, url: f.url, storage: null, face: null, body: null, nsfw: false })),
		persisted: true,
		...(typeof durationSec === "number" && Number.isFinite(durationSec) ? { durationSec } : {}),
	};
}

/** Copy failures that another try cannot fix: the file is not media, or is over the ceiling. */
function permanentCopyFailure(result: Extract<ImportProviderResult, { ok: false }>): boolean {
	return result.code === "not_importable" || result.code === "too_large";
}

/**
 * Ask the vendor where the job stands and act on it: copy finished files into the starter's
 * library and complete the row, or fail it with a fixed message. Safe to call from the webhook,
 * a page's poll and a status read at once: only one caller copies.
 */
export async function settleExternalJob(supabase: SupabaseClient, jobId: string, opts: SettleOptions = {}): Promise<SettleOutcome> {
	const deps = opts.deps ?? {};
	const row = await readRow(supabase, jobId);
	const stamp = row ? externalStampOf(row.args) : null;
	if (!row || !stamp) return "not_external";
	if (row.status === "done" || row.status === "error") return "already_settled";
	if (row.status !== "running") return "still_running";

	const now = nowOf(deps);
	const updatedAt = Date.parse(row.updated_at);
	if (opts.minIntervalMs && Number.isFinite(updatedAt) && now - updatedAt < opts.minIntervalMs) return "still_running";

	// Someone is copying the files, or a copy failed and its wait is not over.
	if (stamp.holdUntil && stamp.holdUntil > now) {
		if (opts.touch) await writeIfUnchanged(supabase, row, {}, now);
		return "still_running";
	}

	const label = labelOf(stamp.provider, deps);
	const args = row.args ?? {};
	const createdAt = Date.parse(row.created_at);
	const age = Number.isFinite(createdAt) ? now - createdAt : 0;

	// Past the hard cap nothing is asked. Between the two caps the vendor is asked once more below,
	// and only a job it has still not finished is ended as too old.
	const pastCap = age > EXTERNAL_JOB_MAX_AGE_MS;
	if (age > EXTERNAL_JOB_HARD_MAX_AGE_MS) {
		const failed = await failRow(supabase, row, stamp, (stamp.copyTries ?? 0) > 0 ? "not_saved" : "too_old", label, deps);
		if (failed) await askVendorToCancel(supabase, row, stamp, deps);
		return failed ? "failed" : "already_settled";
	}
	if (!stamp.requestId) {
		// The submit has not answered yet, or its answer could not be stored.
		if (age <= EXTERNAL_NO_REQUEST_ID_MS) return "still_running";
		return (await failRow(supabase, row, stamp, "not_accepted", label, deps)) ? "failed" : "already_settled";
	}

	const adapter = (deps.generatorProvider ?? generatorProvider)(stamp.provider);
	if (!adapter) {
		// Switched off on this install (AI_PROVIDERS): nobody here can ask. The hard age cap ends it.
		if (opts.touch) await writeIfUnchanged(supabase, row, {}, now);
		return "still_running";
	}

	// The starter's key and no other: read by the row's own user id.
	let secrets: ProviderSecrets | null;
	try {
		secrets = await (deps.getProviderSecrets ?? getProviderSecrets)(supabase, row.user_id, stamp.provider, "", stamp.key);
	} catch (err) {
		console.error("[external-job] key read failed:", err instanceof Error ? err.message : err);
		if (opts.touch) await writeIfUnchanged(supabase, row, {}, now);
		return "still_running";
	}
	if (!secrets) return (await failRow(supabase, row, stamp, "no_key", label, deps)) ? "failed" : "already_settled";

	let status: ExternalStatus;
	try {
		status = await adapter.poll(stamp.requestId, secrets, { model: stamp.model }, deps.fetchImpl);
	} catch (err) {
		if (err instanceof ProviderError && err.code === "bad_key") {
			await markBadKey(supabase, row.user_id, stamp.provider, externalJobError("bad_key", label), deps, stamp.key);
			return (await failRow(supabase, row, stamp, "bad_key", label, deps)) ? "failed" : "already_settled";
		}
		if (err instanceof ProviderError && err.code === "not_found") {
			return (await failRow(supabase, row, stamp, "not_found", label, deps)) ? "failed" : "already_settled";
		}
		// Down, limited or an adapter bug: ask again later. The touch keeps the recovery poll moving.
		if (!(err instanceof ProviderError)) console.error("[external-job] poll threw", stamp.provider, err instanceof Error ? err.name : typeof err);
		await writeIfUnchanged(supabase, row, {}, now);
		return "still_running";
	}

	if (status.state === "queued" || status.state === "running") {
		if (pastCap) {
			const failed = await failRow(supabase, row, stamp, "too_old", label, deps);
			if (failed) await askVendorToCancel(supabase, row, stamp, deps);
			return failed ? "failed" : "already_settled";
		}
		await writeIfUnchanged(supabase, row, { progress: waitingProgress(status, label, row.progress) }, now);
		return "still_running";
	}
	if (status.state === "failed" || status.state === "nsfw" || status.state === "canceled") {
		const detail = status.message ? withoutSecrets(status.message, secrets) : undefined;
		return (await failRow(supabase, row, stamp, status.state, label, deps, detail)) ? "failed" : "already_settled";
	}

	// Every other state returned above; this line is for the compiler.
	if (status.state !== "completed") return "still_running";
	const outputs = (status.outputs ?? []).filter((o) => o && typeof o.url === "string" && o.url);
	if (outputs.length === 0) {
		return (await failRow(supabase, row, stamp, "no_output", label, deps)) ? "failed" : "already_settled";
	}

	// The claim: of a webhook, a page's poll and a status read that all saw "completed", one copies.
	const held: ExternalStamp = { ...stamp, holdUntil: now + EXTERNAL_COPY_HOLD_MS };
	const claimedAt = await writeIfUnchanged(
		supabase,
		row,
		{ args: { ...args, __external: held }, progress: { phase: "external", stage: "saving", message: "Saving to your library", progress: 96 } },
		now,
	);
	if (!claimedAt) return "still_running";
	const claimed: JobRow = { ...row, args: { ...args, __external: held }, updated_at: claimedAt };

	const files: Array<ImportedProviderFile | null> = outputs.map((_, i) => asImportedFile(stamp.files?.[i]));
	let stopped: Extract<ImportProviderResult, { ok: false }> | null = null;
	for (const [i, output] of outputs.entries()) {
		if (files[i]) continue;
		let stored: ImportProviderResult;
		try {
			stored = await (deps.storeProviderFile ?? storeProviderFile)({
				supabase,
				userId: row.user_id,
				provider: stamp.provider,
				file: {
					url: output.url,
					mime: output.mime,
					name: outputName(args, i, outputs.length),
					// Only ever handed to the download: they may carry the key, so they are never written to the row.
					...(output.headers ? { headers: output.headers } : {}),
					...(typeof output.durationSec === "number" ? { durationSec: output.durationSec } : {}),
					...(typeof output.width === "number" ? { width: output.width } : {}),
					...(typeof output.height === "number" ? { height: output.height } : {}),
				},
				model: stamp.model,
				jobId: row.id,
			});
		} catch (err) {
			console.error("[external-job] copy threw:", row.id, err instanceof Error ? err.name : typeof err);
			stored = { ok: false, code: "failed", message: "Could not save this file to your storage. Try again." };
		}
		if (!stored.ok) {
			stopped = stored;
			break;
		}
		files[i] = stored.file;
	}

	if (stopped) {
		if (permanentCopyFailure(stopped)) {
			const failed = await failRow(supabase, claimed, stamp, "unsaveable", label, deps, withoutSecrets(stopped.message, secrets));
			return failed ? "failed" : "already_settled";
		}
		// The vendor's address expires, so nothing of it is kept: the row stays running, what was
		// copied is remembered, and the next try asks the vendor for a fresh address.
		const tries = (stamp.copyTries ?? 0) + 1;
		const wait = stopped.code === "storage_full" ? STORAGE_FULL_RETRY_MS : Math.min(COPY_RETRY_MAX_MS, COPY_RETRY_BASE_MS * 2 ** (tries - 1));
		const after = nowOf(deps);
		const waiting: ExternalStamp = { ...stamp, holdUntil: after + wait, copyTries: tries, files: files.map(asStampFile) };
		await writeIfUnchanged(
			supabase,
			claimed,
			{
				args: { ...args, __external: waiting },
				progress: {
					phase: "external",
					stage: "saving",
					message: stopped.code === "storage_full" ? withoutSecrets(stopped.message, secrets) : "Saving to your library did not work. Trying again shortly.",
					progress: 96,
				},
			},
			after,
		);
		return "still_running";
	}

	const saved = files.filter((f): f is ImportedProviderFile => f !== null);
	const { holdUntil: _hold, copyTries: _tries, files: _files, ...settled } = held;
	const doneAt = laterIso(claimed, nowOf(deps));
	const { data: done, error: doneError } = await supabase
		.from(TABLE)
		.update({
			status: "done",
			result: scrubbed(externalJobResult(row.tool, stamp, saved, outputs), secrets),
			args: { ...args, __external: settled },
			progress: { phase: "done", message: "Saved to your library", progress: 100 },
			finished_at: doneAt,
			updated_at: doneAt,
		})
		.eq("id", row.id)
		.eq("status", "running")
		.eq("updated_at", claimedAt)
		.select("id")
		.maybeSingle();
	if (doneError) {
		// The files are in the library and the row could not say so: remember them, so the next
		// try completes the row without copying again.
		console.error("[external-job] could not complete the job:", row.id, doneError.message);
		await writeIfUnchanged(supabase, claimed, { args: { ...args, __external: { ...stamp, holdUntil: 0, files: files.map(asStampFile) } } }, nowOf(deps));
		return "still_running";
	}
	// Cancelled while the files were copying: they stay in the library, the row stays cancelled.
	return done ? "completed" : "already_settled";
}

/** Find the job a webhook delivery is about from the unguessable token in its URL, and settle it. */
export async function settleExternalJobByToken(supabase: SupabaseClient, token: string, opts: SettleOptions = {}): Promise<SettleOutcome> {
	const value = typeof token === "string" ? token.trim() : "";
	if (value.length < 16 || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) return "not_external";
	const now = nowOf(opts.deps ?? {});
	let jobId: string | null = null;
	if (!columnsKnownAbsent(now)) {
		const { data, error } = await supabase.from(TABLE).select("id").eq("external_token", value).limit(1).maybeSingle();
		if (error && columnMissing(error)) columnsAbsentUntil = now + COLUMNS_RECHECK_MS;
		else if (error) throw new Error(error.message);
		else jobId = ((data as { id?: string } | null)?.id as string | undefined) ?? null;
	}
	if (!jobId && columnsKnownAbsent(now)) {
		// Before the migration the token rides in the stamp. Running rows only: a handful.
		const { data, error } = await supabase.from(TABLE).select("id").eq("status", "running").eq("args->__external->>token", value).limit(1).maybeSingle();
		if (error) throw new Error(error.message);
		jobId = ((data as { id?: string } | null)?.id as string | undefined) ?? null;
	}
	if (!jobId) return "not_external";
	return settleExternalJob(supabase, jobId, opts);
}

// ── Cancel ─────────────────────────────────────────────────────────────────────────────────

async function askVendorToCancel(supabase: SupabaseClient, row: JobRow, stamp: ExternalStamp, deps: ExternalJobDeps): Promise<void> {
	if (!stamp.requestId) return;
	const adapter = (deps.generatorProvider ?? generatorProvider)(stamp.provider);
	if (!adapter?.cancel) return;
	try {
		const secrets = await (deps.getProviderSecrets ?? getProviderSecrets)(supabase, row.user_id, stamp.provider, "", stamp.key);
		if (!secrets) return;
		await adapter.cancel(stamp.requestId, secrets, { model: stamp.model }, deps.fetchImpl);
	} catch (err) {
		// Most vendors cancel only while the request is queued. The row is ended here either way.
		console.warn("[external-job] the vendor did not cancel:", row.id, err instanceof ProviderError ? err.code : "error");
	}
}

/** Ask the vendor to cancel, where it can; the row is failed as cancelled either way. */
export async function cancelExternalJob(supabase: SupabaseClient, jobId: string, userId: string, deps: ExternalJobDeps = {}): Promise<boolean> {
	if (!jobId || !userId) return false;
	const row = await readRow(supabase, jobId, userId);
	const stamp = row ? externalStampOf(row.args) : null;
	if (!row || !stamp) return false;
	const live = row.status === "running" || row.status === "pending" || row.status === "paused";
	let ended = false;
	if (live) {
		const at = laterIso(row, nowOf(deps));
		const { data, error } = await supabase
			.from(TABLE)
			.update({ status: "error", error: MCP_JOB_CANCELLED, finished_at: at, updated_at: at })
			.eq("id", jobId)
			.eq("user_id", userId)
			.in("status", ["pending", "running", "paused"])
			.select("id")
			.maybeSingle();
		if (error) throw new Error(error.message);
		ended = Boolean(data);
		// It finished between the read and the write: there is nothing left to cancel.
		if (!ended) return false;
	} else if (!(row.status === "error" && row.error === MCP_JOB_CANCELLED)) {
		return false;
	}
	// Reached with the row already cancelled when cancelOwnedMcpJob ended it first.
	await askVendorToCancel(supabase, row, stamp, deps);
	if (ended) await endDomainRows(supabase, row, MCP_JOB_CANCELLED, deps);
	return true;
}

// ── The recovery poll ──────────────────────────────────────────────────────────────────────

export interface ExternalSweepResult {
	scanned: number;
	completed: number;
	failed: number;
	stillRunning: number;
	errors: number;
	/** The time budget ran out before every row was asked about. */
	cutShort: boolean;
}

/** A running job on a person's own AI account, as their open pages see it. */
export interface RunningExternalJob {
	id: string;
	provider: string;
	tool: string;
	createdAt: string;
	updatedAt: string;
}

interface RunningExternalRow {
	id: string;
	tool: string;
	external_provider?: string | null;
	args?: Record<string, unknown> | null;
	created_at: string;
	updated_at: string;
}

/**
 * Running external rows, least recently asked first. Found by `external_provider`, which the
 * partial index `idx_mcp_jobs_external_running` covers, so the lookup reads only running external
 * rows however large the table is. Before the migration (no such column) they are found by the
 * stamp in `args` instead, which every external row carries either way.
 */
async function runningExternalRows(
	supabase: SupabaseClient,
	opts: { userId?: string; olderThanIso?: string; limit: number },
	now: number,
): Promise<RunningExternalRow[]> {
	const query = (byColumn: boolean) => {
		let q = supabase
			.from(TABLE)
			.select(byColumn ? "id, tool, external_provider, created_at, updated_at" : "id, tool, args, created_at, updated_at")
			.eq("status", "running")
			.not(byColumn ? "external_provider" : "args->__external", "is", null);
		if (opts.userId) q = q.eq("user_id", opts.userId);
		if (opts.olderThanIso) q = q.lt("updated_at", opts.olderThanIso);
		return q.order("updated_at", { ascending: true }).limit(opts.limit);
	};
	if (!columnsKnownAbsent(now)) {
		const { data, error } = await query(true);
		if (!error) return (data ?? []) as RunningExternalRow[];
		if (!columnMissing(error)) throw new Error(error.message);
		columnsAbsentUntil = now + COLUMNS_RECHECK_MS;
	}
	const { data, error } = await query(false);
	if (error) throw new Error(error.message);
	return (data ?? []) as RunningExternalRow[];
}

function runningJobOf(row: RunningExternalRow): RunningExternalJob {
	return {
		id: row.id,
		provider: row.external_provider ?? externalStampOf(row.args)?.provider ?? "",
		tool: row.tool,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/** When a running job is next due a question to its vendor, on the schedule of `externalCheckIntervalMs`. */
function externalCheckDueAt(job: Pick<RunningExternalJob, "createdAt" | "updatedAt">, now: number): number {
	const created = Date.parse(job.createdAt);
	const updated = Date.parse(job.updatedAt);
	const age = Number.isFinite(created) ? now - created : 0;
	return (Number.isFinite(updated) ? updated : now) + externalCheckIntervalMs(age);
}

/** The person's running external jobs (at most `limit`), least recently asked first. */
export async function listRunningExternalJobs(
	supabase: SupabaseClient,
	userId: string,
	opts: { limit?: number; deps?: ExternalJobDeps } = {},
): Promise<RunningExternalJob[]> {
	const rows = await runningExternalRows(supabase, { userId, limit: opts.limit ?? 20 }, nowOf(opts.deps ?? {}));
	return rows.map(runningJobOf);
}

/**
 * Whether the person has a job running on their own AI account: the one lookup a signed-in page
 * makes on load, so that only someone with such a job ever polls for it.
 */
export async function hasRunningExternalJobs(supabase: SupabaseClient, userId: string, deps: ExternalJobDeps = {}): Promise<boolean> {
	return (await runningExternalRows(supabase, { userId, limit: 1 }, nowOf(deps))).length > 0;
}

/**
 * How long the owner's page should wait before asking again: until the soonest of these jobs is
 * due, kept between 5 s and a minute. Null when nothing is running, which ends the polling.
 */
export function nextExternalCheckMs(jobs: ReadonlyArray<Pick<RunningExternalJob, "createdAt" | "updatedAt">>, now: number): number | null {
	if (jobs.length === 0) return null;
	const soonest = Math.min(...jobs.map((j) => externalCheckDueAt(j, now)));
	return Math.min(60_000, Math.max(5_000, soonest - now));
}

/**
 * Settle running external jobs, least recently asked first.
 *
 * - With `userId` (the owner's open page): that person's jobs only, each when it is due on the
 *   schedule of `externalCheckIntervalMs`, at most `limit` (default 3).
 * - Without (the recovery poll, where an install runs one): anyone's jobs nobody has asked about
 *   for `olderThanMs`, at most `limit` (default 25).
 *
 * This is what finishes a job whose webhook never came, notices one cancelled at the vendor
 * (which sends no webhook), and ends one past the age cap.
 */
export async function sweepExternalJobs(
	supabase: SupabaseClient,
	opts: { userId?: string; olderThanMs?: number; limit?: number; budgetMs?: number; deps?: ExternalJobDeps } = {},
): Promise<ExternalSweepResult> {
	const deps = opts.deps ?? {};
	const started = Date.now();
	const now = nowOf(deps);
	const out: ExternalSweepResult = { scanned: 0, completed: 0, failed: 0, stillRunning: 0, errors: 0, cutShort: false };
	let ids: string[];
	if (opts.userId) {
		const rows = await runningExternalRows(supabase, { userId: opts.userId, limit: 20 }, now);
		ids = rows
			.map(runningJobOf)
			.filter((job) => externalCheckDueAt(job, now) <= now)
			.slice(0, opts.limit ?? 3)
			.map((job) => job.id);
	} else {
		const olderThanIso = new Date(now - (opts.olderThanMs ?? 60_000)).toISOString();
		ids = (await runningExternalRows(supabase, { olderThanIso, limit: opts.limit ?? 25 }, now)).map((row) => row.id);
	}
	const budgetMs = opts.budgetMs ?? 240_000;
	for (const id of ids) {
		if (Date.now() - started > budgetMs) {
			out.cutShort = true;
			break;
		}
		out.scanned++;
		try {
			const outcome = await settleExternalJob(supabase, id, { touch: true, deps });
			if (outcome === "completed") out.completed++;
			else if (outcome === "failed") out.failed++;
			else if (outcome === "still_running") out.stillRunning++;
		} catch (err) {
			out.errors++;
			console.error("[external-job] sweep could not settle", id, err instanceof Error ? err.message : err);
		}
	}
	return out;
}

/** Whether an mcp_jobs row is one of these (set by startExternalJob; read by every redispatch and staleness path). */
export function isExternalJob(row: { external_provider?: string | null; args?: unknown }): boolean {
	if (row.external_provider) return true;
	const a = row.args as { __external?: unknown } | null | undefined;
	return Boolean(a && typeof a === "object" && a.__external);
}
