"use client";

/**
 * What is saved under the signed-in account on our server, in the Account
 * Data file: the same records and per-file data "Export my data" reads
 * (services/account-export.ts → GET /api/account/export), each as an entry
 * under `server/` of the zip, so the unzipped export reads like that one:
 *
 *   server/account/<group>/<section>.json   one table's rows
 *   server/files/…                          each cloud file's transcript and vision data
 *   server/manifest.json, server/README.txt what was read, and what was not
 *
 * Import writes the records back to the signed-in account when the person
 * ticks it (POST /api/account/import): only the sections
 * lib/account/import/sections.ts lists, parents first, each row saved as the
 * importing account's. A row of another account's is skipped, never changed.
 *
 * Read only when the editor runs with an account (EditorHost storage.account):
 * a guest, the desktop app and the Claude artifact have nothing on our server.
 */

import {
	ACCOUNT_IMPORT_SPECS,
	IMPORT_BATCH_BYTES,
	IMPORT_BATCH_ROWS,
	type ImportBatchResult,
	isImportableSection,
} from "@/lib/account/import/sections";
import { getEditorHost } from "@/packages/editor-host";
import { AccountSignedOutError, readAccount } from "../account-export";
import type { BinaryReader, BinaryWriter, ServerData } from "./file-format";

/** The folder in the zip holding the server's entries. */
export const SERVER_FOLDER = "server";

export type ServerProgress = (step: { label: string; done: number; total: number }) => void;

/** Whether this editor has an account whose data is on our server. */
export function hasServerData(): boolean {
	return getEditorHost().storage.account;
}

/**
 * Read the account's server data into `binaries`. Null when there is no
 * account (signed out since the window opened); a summary with `error` when
 * the server could not be read, so the rest of the export still saves.
 */
export async function exportServerData(binaries: BinaryWriter, onProgress?: ServerProgress): Promise<ServerData | null> {
	const exportedAt = new Date();
	try {
		const { entries, manifest } = await readAccount({
			includeFileData: true,
			now: exportedAt,
			onProgress: (p) => onProgress?.({ label: p.label, done: p.done, total: p.total }),
		});
		return {
			exportedAt: manifest.exportedAt,
			sections: manifest.sections,
			files: manifest.files,
			entries: entries.map((e) => {
				const path = `${SERVER_FOLDER}/${e.path}`;
				const type = e.path.endsWith(".json") ? "application/json" : e.path.endsWith(".csv") ? "text/csv" : "text/plain";
				// A bundle's binary entries are copied into a plain buffer: a Blob takes an ArrayBuffer-backed view.
				const part = typeof e.content === "string" ? e.content : new Uint8Array(e.content);
				return { path, i: binaries.add(new Blob([part], { type }), path) };
			}),
		};
	} catch (err) {
		if (err instanceof AccountSignedOutError) return null;
		console.error("[AccountData] reading the account's server data failed:", err);
		return {
			exportedAt: exportedAt.toISOString(),
			sections: [],
			files: { listed: 0, exported: 0, empty: 0, gone: 0, failed: 0, included: true },
			entries: [],
			error: "could not be read",
		};
	}
}


/** Records in a file's server part that Import can write back to an account. */
export function importableServerRecords(server: ServerData | undefined): number {
	if (!server || server.error) return 0;
	return server.sections.filter((s) => isImportableSection(s.name)).reduce((n, s) => n + (s.rows || 0), 0);
}

export interface ServerImportReport extends ImportBatchResult {
	/** Sections the server refused or could not save at all. */
	failedSections: string[];
}

export class ServerImportSignedOutError extends Error {}

function entryFor(server: ServerData, section: string): { path: string; i: number } | null {
	return server.entries.find((e) => e.path.startsWith(`${SERVER_FOLDER}/account/`) && e.path.endsWith(`/${section}.json`)) ?? null;
}

/** Rows cut into requests: at most IMPORT_BATCH_ROWS, and IMPORT_BATCH_BYTES of JSON, each (one bigger row goes alone). */
export function importBatches(rows: unknown[]): unknown[][] {
	const out: unknown[][] = [];
	let batch: unknown[] = [];
	let bytes = 0;
	for (const row of rows) {
		const size = JSON.stringify(row).length;
		if (batch.length && (batch.length >= IMPORT_BATCH_ROWS || bytes + size > IMPORT_BATCH_BYTES)) {
			out.push(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(row);
		bytes += size;
	}
	if (batch.length) out.push(batch);
	return out;
}

/**
 * Write a file's server records back to the signed-in account. Throws
 * ServerImportSignedOutError when the server answers that nobody is signed in.
 */
export async function importServerData(
	server: ServerData,
	binary: BinaryReader,
	onProgress?: (section: string) => void,
	doFetch: typeof fetch = fetch,
): Promise<ServerImportReport> {
	const report: ServerImportReport = { imported: 0, skipped: 0, failed: 0, failedSections: [] };
	for (const spec of ACCOUNT_IMPORT_SPECS) {
		const entry = entryFor(server, spec.section);
		if (!entry) continue;
		onProgress?.(spec.section);
		let rows: unknown[];
		try {
			const parsed = JSON.parse(await (await binary(entry.i)).text());
			rows = Array.isArray(parsed) ? parsed : [];
		} catch {
			report.failedSections.push(spec.section);
			continue;
		}
		for (const batch of importBatches(rows)) {
			const res = await doFetch("/api/account/import", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ section: spec.section, rows: batch }),
			});
			if (res.status === 401) throw new ServerImportSignedOutError("Sign in to import into your account.");
			if (!res.ok) {
				report.failed += batch.length;
				if (!report.failedSections.includes(spec.section)) report.failedSections.push(spec.section);
				continue;
			}
			const done = (await res.json()) as Partial<ImportBatchResult>;
			report.imported += done.imported ?? 0;
			report.skipped += done.skipped ?? 0;
			report.failed += done.failed ?? 0;
		}
	}
	return report;
}
