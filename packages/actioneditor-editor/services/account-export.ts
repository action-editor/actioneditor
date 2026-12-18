"use client";

/**
 * account-export.ts — read everything saved under the signed-in account a
 * page at a time (GET /api/account/export), then each cloud file's own data
 * (GET /api/media/export), as the entries lib/account/export/zip-plan.ts lays
 * out. Export → Account Data puts them under `server/` of its file
 * (services/account-data/server-data.ts); the account menu's "Export my data"
 * opens that window with only them ticked.
 */

import {
	ACCOUNT_EXPORT_FORMAT,
	ACCOUNT_EXPORT_VERSION,
	type AccountManifest,
	accountFileFolder,
	accountFiles,
	accountFilesCsv,
	accountReadme,
} from "@/lib/account/export/zip-plan";
import { type BundleEntry, BundleError } from "@/lib/source/bundle/format";
import { buildCloudBundle, cloudSectionsHaveData } from "@/lib/source/export/cloud-bundle";
import { readCloudFileSections } from "./cloud-source-bundle";

type Row = Record<string, unknown>;
type Fetch = typeof fetch;

/** Pages of one section before giving up. */
const MAX_PAGES = 2000;
/** Files read at once. */
const FILES_AT_ONCE = 5;

export interface AccountExportProgress {
	phase: "records" | "files";
	/** The section or file being read. */
	label: string;
	done: number;
	total: number;
}

export class AccountExportError extends Error {}
/** Not signed in: the server answered 401. */
export class AccountSignedOutError extends AccountExportError {}

async function getJson(url: string, doFetch: Fetch): Promise<Row> {
	const res = await doFetch(url, { credentials: "same-origin", cache: "no-store" });
	if (res.status === 401) throw new AccountSignedOutError("Sign in to export your data.");
	if (!res.ok) throw new Error(`${res.status}`);
	return (await res.json()) as Row;
}

async function readSection(name: string, doFetch: Fetch): Promise<Row[]> {
	const rows: Row[] = [];
	let cursor: string | null = "";
	for (let page = 0; cursor !== null && page < MAX_PAGES; page++) {
		const q = new URLSearchParams({ section: name, cursor });
		const answer = await getJson(`/api/account/export?${q}`, doFetch);
		rows.push(...((answer.rows as Row[] | undefined) ?? []));
		cursor = typeof answer.next === "string" && answer.next ? answer.next : null;
	}
	return rows;
}

/** One file of the export: its path in the zip and what it holds. */
export interface AccountEntry {
	path: string;
	content: BundleEntry;
}

export interface AccountRead {
	entries: AccountEntry[];
	manifest: AccountManifest;
}

/**
 * Read everything saved under the signed-in account as the export's entries,
 * for Export → Account Data's file (services/account-data/server-data.ts). Throws an
 * AccountExportError, a sentence for the person, when the person is not
 * signed in or nothing could be read.
 */
export async function readAccount(
	opts: { includeFileData: boolean; onProgress?: (p: AccountExportProgress) => void; fetch?: Fetch; now?: Date } = { includeFileData: true },
): Promise<AccountRead> {
	const doFetch = opts.fetch ?? fetch;
	const now = opts.now ?? new Date();
	let listed: Array<{ name: string; group: string }>;
	try {
		listed = ((await getJson("/api/account/export", doFetch)).sections as Array<{ name: string; group: string }>) ?? [];
	} catch (e) {
		if (e instanceof AccountExportError) throw e;
		throw new AccountExportError("Your data could not be read. Try again in a moment.");
	}
	const entries: AccountEntry[] = [];
	const sections: Record<string, Row[]> = {};
	const manifest: AccountManifest = {
		format: ACCOUNT_EXPORT_FORMAT,
		version: ACCOUNT_EXPORT_VERSION,
		exportedAt: now.toISOString(),
		sections: [],
		files: { listed: 0, exported: 0, empty: 0, gone: 0, failed: 0, included: opts.includeFileData },
	};

	for (const [i, s] of listed.entries()) {
		opts.onProgress?.({ phase: "records", label: s.name, done: i, total: listed.length });
		try {
			const rows = await readSection(s.name, doFetch);
			sections[s.name] = rows;
			manifest.sections.push({ name: s.name, group: s.group, rows: rows.length });
			if (rows.length) entries.push({ path: `account/${s.group}/${s.name}.json`, content: JSON.stringify(rows, null, 1) });
		} catch (e) {
			if (e instanceof AccountExportError) throw e;
			manifest.sections.push({ name: s.name, group: s.group, rows: 0, error: "could not be read" });
		}
	}
	if (!manifest.sections.some((s) => !s.error)) throw new AccountExportError("Your data could not be read. Try again in a moment.");

	const files = accountFiles(sections);
	manifest.files.listed = files.length;
	const outcome = new Map<string, string>();
	if (opts.includeFileData) {
		let next = 0;
		let done = 0;
		const worker = async () => {
			while (next < files.length) {
				const file = files[next++];
				const key = `${file.provider}\u0000${file.fileId}`;
				opts.onProgress?.({ phase: "files", label: file.name, done, total: files.length });
				try {
					const read = await readCloudFileSections(file, { fetch: doFetch });
					if (cloudSectionsHaveData(read)) {
						const folder = accountFileFolder(file);
						const built = buildCloudBundle(read, { name: file.name, size: file.size, type: file.type }, { now });
						for (const [path, entry] of Object.entries(built.entries)) entries.push({ path: `${folder}/${path}`, content: entry });
						outcome.set(key, "exported");
						manifest.files.exported += 1;
					} else {
						outcome.set(key, "nothing saved");
						manifest.files.empty += 1;
					}
				} catch (e) {
					// "Not found" is a file that was deleted or moved, or is no longer shared with this account.
					if (e instanceof BundleError && /could not be found/.test(e.message)) {
						outcome.set(key, "no longer there");
						manifest.files.gone += 1;
					} else {
						outcome.set(key, "could not be read");
						manifest.files.failed += 1;
					}
				}
				done += 1;
			}
		};
		await Promise.all(Array.from({ length: Math.min(FILES_AT_ONCE, files.length) }, worker));
	}
	entries.push({ path: "files/index.csv", content: accountFilesCsv(files, outcome) });
	entries.push({ path: "manifest.json", content: JSON.stringify(manifest, null, 2) });
	entries.push({ path: "README.txt", content: accountReadme(manifest) });
	return { entries, manifest };
}
