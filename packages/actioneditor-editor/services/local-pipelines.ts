/**
 * Pipelines that live only in this browser: how a guest organizes sources,
 * clip ideas and templates. The same `generation_settings` shape the server
 * keeps, written to IndexedDB (`openreel-local-pipelines`) instead of
 * `/api/pipeline-configs`. After sign-in, `accountPipelineBody` turns one into
 * the POST body that creates it in the account; what cannot leave this
 * browser (files on this computer, templates saved on this device) is left
 * out and named, so the person knows what to re-attach.
 */

import {
	isLocalPipelineId,
	isLocalTemplateId,
	LOCAL_PIPELINE_PREFIX,
	LOCAL_PIPELINES_CHANGED_EVENT,
} from "@/lib/editor/session";

const DB_NAME = "openreel-local-pipelines";
const DB_VERSION = 1;
const STORE = "pipelines";

export interface LocalPipelineRow {
	id: string;
	name: string;
	generation_settings: Record<string, unknown>;
	createdAt: number;
	updatedAt: number;
	/** The account pipeline this was copied to, once it was. The local copy stays. */
	savedToAccountId?: string | null;
}

export function newLocalPipelineId(): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `${LOCAL_PIPELINE_PREFIX}${rand}`;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve) => {
		if (typeof indexedDB === "undefined") {
			resolve(null);
			return;
		}
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.open(DB_NAME, DB_VERSION);
		} catch {
			resolve(null);
			return;
		}
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(STORE)) {
				db.createObjectStore(STORE, { keyPath: "id" }).createIndex("updatedAt", "updatedAt");
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
		request.onblocked = () => resolve(null);
	});
	return dbPromise;
}

function run<T>(
	mode: IDBTransactionMode,
	op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
	return openDb().then(
		(db) =>
			new Promise<T | null>((resolve) => {
				if (!db) {
					resolve(null);
					return;
				}
				try {
					const tx = db.transaction(STORE, mode);
					const req = op(tx.objectStore(STORE));
					req.onsuccess = () => resolve(req.result as T);
					req.onerror = () => resolve(null);
				} catch {
					resolve(null);
				}
			}),
	);
}

function announce(): void {
	if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_PIPELINES_CHANGED_EVENT));
}

/** Oldest first, the order the rail shows them. */
export async function listLocalPipelines(): Promise<LocalPipelineRow[]> {
	const rows = (await run<LocalPipelineRow[]>("readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function readLocalPipeline(id: string): Promise<LocalPipelineRow | null> {
	if (!isLocalPipelineId(id)) return null;
	return (await run<LocalPipelineRow | undefined>("readonly", (s) => s.get(id))) ?? null;
}

export async function createLocalPipeline(name = "New Pipeline"): Promise<LocalPipelineRow> {
	const now = Date.now();
	const row: LocalPipelineRow = {
		id: newLocalPipelineId(),
		name,
		generation_settings: {},
		createdAt: now,
		updatedAt: now,
		savedToAccountId: null,
	};
	await run("readwrite", (s) => s.put(row));
	announce();
	return row;
}

/**
 * The same merge the server PATCH does: settings shallow, `bulkGenerate` one
 * level deeper, so a partial write never drops the rest.
 */
export function mergeGenerationSettings(
	current: Record<string, unknown>,
	patch: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!patch) return current;
	const next: Record<string, unknown> = { ...current, ...patch };
	const prevBulk = current.bulkGenerate;
	const nextBulk = patch.bulkGenerate;
	if (prevBulk && typeof prevBulk === "object" && nextBulk && typeof nextBulk === "object") {
		next.bulkGenerate = { ...(prevBulk as object), ...(nextBulk as object) };
	}
	return next;
}

export async function patchLocalPipeline(
	id: string,
	patch: { name?: string; generationSettings?: Record<string, unknown>; savedToAccountId?: string | null },
): Promise<LocalPipelineRow | null> {
	const row = await readLocalPipeline(id);
	if (!row) return null;
	const next: LocalPipelineRow = {
		...row,
		name: patch.name?.trim() || row.name,
		generation_settings: mergeGenerationSettings(row.generation_settings, patch.generationSettings),
		savedToAccountId: patch.savedToAccountId === undefined ? row.savedToAccountId : patch.savedToAccountId,
		updatedAt: Date.now(),
	};
	await run("readwrite", (s) => s.put(next));
	announce();
	return next;
}

/**
 * Write a pipeline's whole settings: for a caller that read them, changed them
 * and writes them back (a guest's pipeline tools). A key the change took out
 * stays out, which the merge in patchLocalPipeline cannot do. With the drawer
 * open on this pipeline, call it between beforeLocalPipelineWrite and
 * afterLocalPipelineWrite (local-pipeline-drawer-sync.ts).
 */
export async function replaceLocalPipelineSettings(
	id: string,
	generationSettings: Record<string, unknown>,
): Promise<LocalPipelineRow | null> {
	const row = await readLocalPipeline(id);
	if (!row) return null;
	const next: LocalPipelineRow = { ...row, generation_settings: generationSettings, updatedAt: Date.now() };
	await run("readwrite", (s) => s.put(next));
	announce();
	return next;
}

export async function deleteLocalPipeline(id: string): Promise<void> {
	await run("readwrite", (s) => s.delete(id));
	// Its RSS feeds and websites are in a store of their own (services/local-web-sources.ts).
	void import("./local-web-sources").then((m) => m.deleteWebSourcesOnThisComputer(id)).catch(() => {});
	announce();
}

interface SelectedFileLike {
	provider?: string;
	name?: string;
	sourceId?: string;
}

/** A file ticked from a feed or website kept in this browser (`rss:lrss_…`, `web:lweb_…`): the account has no such feed. */
function fromLocalFeedOrSite(file: SelectedFileLike | undefined): boolean {
	return /^(rss:lrss_|web:lweb_)/.test(file?.sourceId ?? "");
}

interface TemplateGroupLike {
	name?: string;
	templatesByRatio?: Record<string, string>;
}

/**
 * The body that creates this pipeline in an account, and what was left
 * behind: files on this computer have no URL a server can read, an RSS feed
 * or website added here is not one of the account's (add it again there),
 * and templates saved on this device are not in the account yet.
 */
export function accountPipelineBody(
	row: Pick<LocalPipelineRow, "name" | "generation_settings">,
): {
	body: { name: string; generationSettings: Record<string, unknown> };
	leftBehind: { files: string[]; templates: string[] };
} {
	const settings: Record<string, unknown> = { ...row.generation_settings };
	const files: string[] = [];
	const templates: string[] = [];

	const selected = settings.selectedFiles;
	if (selected && typeof selected === "object") {
		const kept: Record<string, unknown> = {};
		for (const [key, file] of Object.entries(selected as Record<string, SelectedFileLike>)) {
			if (file?.provider === "Local" || fromLocalFeedOrSite(file)) files.push(file.name ?? key);
			else kept[key] = file;
		}
		settings.selectedFiles = kept;
	}

	const bulk = settings.bulkGenerate;
	if (bulk && typeof bulk === "object" && Array.isArray((bulk as { groups?: unknown }).groups)) {
		const groups = ((bulk as { groups: TemplateGroupLike[] }).groups ?? []).map((group) => {
			const byRatio: Record<string, string> = {};
			for (const [ratio, templateId] of Object.entries(group.templatesByRatio ?? {})) {
				if (isLocalTemplateId(templateId)) templates.push(`${group.name ?? "group"} (${ratio})`);
				else byRatio[ratio] = templateId;
			}
			return { ...group, templatesByRatio: byRatio };
		});
		settings.bulkGenerate = { ...(bulk as object), groups };
	}

	return {
		body: { name: row.name, generationSettings: settings },
		leftBehind: { files, templates },
	};
}

/**
 * The pipeline a guest is working in: the one open in the editor's rail (lib/editor/active-rail.ts),
 * else the one changed last. Null when the browser has none. The Director's header shows it, and the
 * Director's tools use it when the model names none, so a guest is never asked for an id.
 */
export async function currentLocalPipeline(): Promise<LocalPipelineRow | null> {
	const { readActiveRail } = await import("@/lib/editor/active-rail");
	const open = readActiveRail("pipeline", "guest");
	const rows = await listLocalPipelines();
	return rows.find((r) => r.id === open) ?? [...rows].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/**
 * The pipeline a Director tool works in: the id it was given when this browser has it, else the one
 * the guest is working in, else a new one (named `name`), which becomes the open one. `created` is set
 * when it was made here, so the result can say so.
 */
export async function localPipelineForTool(id: unknown, name = "My videos"): Promise<{ id: string; name: string; created: boolean }> {
	const asked = typeof id === "string" ? id.trim() : "";
	const given = asked ? await readLocalPipeline(asked) : null;
	const row = given ?? (await currentLocalPipeline());
	if (row) return { id: row.id, name: row.name, created: false };
	const made = await createLocalPipeline(name);
	const { writeActiveRail } = await import("@/lib/editor/active-rail");
	writeActiveRail("pipeline", "guest", made.id);
	// Again, now that it is the open one: the Director's header reads which is open.
	window.dispatchEvent(new Event(LOCAL_PIPELINES_CHANGED_EVENT));
	return { id: made.id, name: made.name, created: true };
}
