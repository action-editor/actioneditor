/**
 * The AI accounts panel's calls to the server, one function per route. The shapes are the ones
 * the routes answer with (`/api/user/provider-credentials`, `/api/providers/<id>/…`,
 * `/api/providers/jobs/<jobId>`); the person's key never comes back in any of them.
 *
 * `fetchImpl` is injectable so tests answer with their own payloads.
 */

import type { ImportedProviderFile } from "@/lib/generators/import";
import type { ProviderBrowsePage, ProviderDescriptor, ProviderModel } from "@/lib/generators/types";
import type { ProviderConnectionInfo } from "@/lib/credentials/provider-credentials";

export type { ImportedProviderFile, ProviderConnectionInfo };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A provider as the list route sends it. */
export interface ListedProvider {
	id: string;
	label: string;
	summary: string;
	descriptor: ProviderDescriptor;
	connection: ProviderConnectionInfo | null;
}

/** A refusal from one of the routes: the HTTP status, the server's `code` and its sentence. */
export class ProviderApiError extends Error {
	readonly status: number;
	readonly code: string | null;
	constructor(status: number, code: string | null, message: string) {
		super(message);
		this.name = "ProviderApiError";
		this.status = status;
		this.code = code;
	}
	/** The person has no working key for this provider (or it was removed since the list loaded). */
	get notConnected(): boolean {
		return this.code === "not_connected" || this.status === 409;
	}
	get signedOut(): boolean {
		return this.status === 401;
	}
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
	try {
		const body: unknown = await res.json();
		return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * The route's JSON, or a ProviderApiError. A body that says `ok: false` is a refusal whatever
 * its status (the start and import results carry `code` and `message` that way).
 */
async function call(fetchImpl: Fetch, url: string, init?: RequestInit): Promise<Record<string, unknown>> {
	let res: Response;
	try {
		res = await fetchImpl(url, { credentials: "same-origin", cache: "no-store", ...init });
	} catch (err) {
		throw new ProviderApiError(0, "network", err instanceof Error ? err.message : "The request did not go through.");
	}
	const body = await readJson(res);
	if (!res.ok || body.ok === false) {
		const message = str(body.error) || str(body.message) || `The server answered ${res.status}.`;
		throw new ProviderApiError(res.status, str(body.code) || null, message);
	}
	return body;
}

function post(body: unknown): RequestInit {
	return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const base = (providerId: string) => `/api/providers/${encodeURIComponent(providerId)}`;

export async function fetchProviders(fetchImpl: Fetch = fetch): Promise<ListedProvider[]> {
	const body = await call(fetchImpl, "/api/user/provider-credentials");
	const list = Array.isArray(body.providers) ? (body.providers as ListedProvider[]) : [];
	return list.filter((p) => p && typeof p.id === "string" && p.descriptor && Array.isArray(p.descriptor.browse));
}

export interface BrowseQuery {
	kind: string;
	cursor?: string;
	parentId?: string;
	q?: string;
	limit?: number;
}

export function browseUrl(providerId: string, query: BrowseQuery): string {
	const params = new URLSearchParams({ kind: query.kind });
	if (query.cursor) params.set("cursor", query.cursor);
	if (query.parentId) params.set("parentId", query.parentId);
	if (query.q?.trim()) params.set("q", query.q.trim());
	if (query.limit) params.set("limit", String(query.limit));
	return `${base(providerId)}/browse?${params.toString()}`;
}

export async function fetchBrowsePage(
	providerId: string,
	query: BrowseQuery,
	opts: { signal?: AbortSignal; fetchImpl?: Fetch } = {},
): Promise<ProviderBrowsePage> {
	const body = await call(opts.fetchImpl ?? fetch, browseUrl(providerId, query), { signal: opts.signal });
	const items = Array.isArray(body.items) ? (body.items as ProviderBrowsePage["items"]) : [];
	const nextCursor = str(body.nextCursor);
	return { items: items.filter((i) => i && typeof i.id === "string"), ...(nextCursor ? { nextCursor } : {}) };
}

/** Copy one entry into the person's library. The file is theirs afterwards, at an address of ours. */
export async function importProviderEntry(
	providerId: string,
	entry: { kind: string; id: string; folderId?: string },
	fetchImpl: Fetch = fetch,
): Promise<{ file: ImportedProviderFile; alreadyImported: boolean }> {
	const body = await call(fetchImpl, `${base(providerId)}/import`, post(entry));
	const file = body.file as ImportedProviderFile | undefined;
	if (!file || typeof file.url !== "string") throw new ProviderApiError(200, "failed", "The file was not added.");
	return { file, alreadyImported: body.alreadyImported === true };
}

export async function fetchModels(providerId: string, opts: { signal?: AbortSignal; fetchImpl?: Fetch } = {}): Promise<ProviderModel[]> {
	const body = await call(opts.fetchImpl ?? fetch, `${base(providerId)}/models`, { signal: opts.signal });
	return Array.isArray(body.models) ? (body.models as ProviderModel[]) : [];
}

export interface ProviderEstimate {
	amount: number;
	unit: string;
}

/** The vendor's own price for a request, or null when it gives none. Nothing is submitted. */
export async function fetchEstimate(
	providerId: string,
	request: { model: string; input: Record<string, unknown> },
	fetchImpl: Fetch = fetch,
): Promise<ProviderEstimate | null> {
	const body = await call(fetchImpl, `${base(providerId)}/generate?estimate=1`, post(request));
	const estimate = body.estimate as Partial<ProviderEstimate> | null | undefined;
	if (!estimate || typeof estimate.amount !== "number" || !Number.isFinite(estimate.amount)) return null;
	return { amount: estimate.amount, unit: str(estimate.unit) };
}

/** Start a generation on the person's own account. A repeat with the same key returns the job already started. */
export async function startGeneration(
	providerId: string,
	request: { model: string; input: Record<string, unknown>; idempotencyKey?: string },
	fetchImpl: Fetch = fetch,
): Promise<{ jobId: string }> {
	const body = await call(fetchImpl, `${base(providerId)}/generate`, post(request));
	const jobId = str(body.jobId);
	if (!jobId) throw new ProviderApiError(200, "failed", "The job was not started.");
	return { jobId };
}

export interface ProviderJobStatus {
	status: "running" | "done" | "error";
	/** 0 to 1 or 0 to 100, as the vendor reports it. */
	progress?: number;
	files?: ImportedProviderFile[];
	error?: string;
}

export async function fetchJobStatus(jobId: string, fetchImpl: Fetch = fetch): Promise<ProviderJobStatus> {
	const body = await call(fetchImpl, `/api/providers/jobs/${encodeURIComponent(jobId)}`);
	const status = body.status === "done" || body.status === "error" ? body.status : "running";
	const files = Array.isArray(body.files) ? (body.files as ImportedProviderFile[]).filter((f) => f && typeof f.url === "string") : undefined;
	return {
		status,
		...(typeof body.progress === "number" && Number.isFinite(body.progress) ? { progress: body.progress } : {}),
		...(files ? { files } : {}),
		...(str(body.error) ? { error: str(body.error) } : {}),
	};
}
