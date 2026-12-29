/**
 * The layout of an account export zip and the files that describe it. Pure:
 * packages/actioneditor-editor/services/account-export.ts reads the data and zips.
 *
 *   README.txt
 *   manifest.json                       what was read, how many rows, what failed
 *   account/<group>/<section>.json      one table's rows
 *   files/index.csv                     every cloud file the account indexed
 *   files/<provider>/<name> [id]/…      that file's own export (lib/source/export)
 */

import { bundleBaseName, toCsv } from "@/lib/source/bundle/format";

export const ACCOUNT_EXPORT_FORMAT = "actioneditor.account-export";
export const ACCOUNT_EXPORT_VERSION = 1;

/** Reference photos are indexed as files of their own; they are exported with the avatar or object, not as source files. */
const NOT_SOURCE_FILES = new Set(["avatar", "object"]);

export interface AccountFile {
	provider: string;
	fileId: string;
	name: string;
	size?: number;
	type?: string;
	url?: string;
}

type Row = Record<string, unknown>;

/**
 * The cloud files whose saved data belongs in the export: every file the
 * account vision-indexed or transcribed, named from its file index.
 */
export function accountFiles(sections: Record<string, Row[]>): AccountFile[] {
	const named = new Map<string, Row>();
	for (const row of sections.provider_file_index ?? []) named.set(`${row.provider}\u0000${row.file_id}`, row);
	const out = new Map<string, AccountFile>();
	const add = (provider: unknown, fileId: unknown, name?: unknown, type?: unknown) => {
		const p = String(provider ?? "");
		const id = String(fileId ?? "");
		if (!p || !id || NOT_SOURCE_FILES.has(p)) return;
		const key = `${p}\u0000${id}`;
		const known = named.get(key);
		const before = out.get(key);
		const size = Number(known?.size_bytes);
		out.set(key, {
			provider: p,
			fileId: id,
			name: String(known?.name || before?.name || name || id),
			...(Number.isFinite(size) && size > 0 ? { size } : {}),
			type: String(known?.content_type || before?.type || type || ""),
			url: String(known?.url || before?.url || ""),
		});
	};
	for (const row of sections.source_vision_index ?? []) add(row.provider, row.provider_file_id);
	for (const row of sections.source_segment_index ?? []) add(row.provider, row.provider_file_id);
	for (const row of sections.transcribed_files ?? []) add(row.provider, row.provider_file_id, row.filename, row.content_type);
	return [...out.values()];
}

/** A file's folder in the zip. The id's tail keeps two files of one name apart. */
export function accountFileFolder(file: AccountFile): string {
	const tail = file.fileId.replace(/[^A-Za-z0-9]+/g, "").slice(-8) || "file";
	const provider = file.provider.replace(/[^A-Za-z0-9_-]+/g, "-") || "files";
	return `files/${provider}/${bundleBaseName(file.name).slice(0, 80)} [${tail}]`;
}

export function accountFilesCsv(files: AccountFile[], outcome: Map<string, string>): string {
	return toCsv(
		["provider", "file_id", "name", "size_bytes", "type", "url", "folder_in_this_export", "note"],
		files.map((f) => {
			const note = outcome.get(`${f.provider}\u0000${f.fileId}`) ?? "";
			return [f.provider, f.fileId, f.name, f.size ?? "", f.type ?? "", f.url ?? "", note === "exported" ? accountFileFolder(f) : "", note];
		}),
	);
}

export interface AccountManifest {
	format: typeof ACCOUNT_EXPORT_FORMAT;
	version: number;
	exportedAt: string;
	sections: Array<{ name: string; group: string; rows: number; error?: string }>;
	files: { listed: number; exported: number; empty: number; gone: number; failed: number; included: boolean };
}

export function accountReadme(manifest: AccountManifest): string {
	const failed = manifest.sections.filter((s) => s.error);
	return [
		"Your Action Editor data",
		`Exported ${manifest.exportedAt}`,
		"",
		"account/     what is saved under your account, one file per kind of record (JSON).",
		"             Grouped: account, projects, pipelines, plans, sources, library, social, links, connections, director.",
		"files/       index.csv lists every cloud file you transcribed or indexed, with its address.",
		manifest.files.included
			? "             Each file has a folder with its transcript (SRT, VTT, text), what the vision models saw (CSV) and a complete copy (JSON)."
			: "             The files' own transcripts and vision data were left out of this export.",
		"manifest.json  how many records each part holds, and anything that could not be read.",
		"",
		"Not in this export:",
		"  - The media files themselves. Their addresses are in files/index.csv and in the records; download them from there or from Sources.",
		"  - Passwords, sign-in tokens, API keys and connection credentials. Connected accounts are listed without them.",
		"  - Face and appearance vectors. The records say where each face is and when.",
		"  - Activity logs: job history, audit trails.",
		"  - Short links. They live in your fRedirect account; export them there.",
		"  - Files kept only on a computer (Sources, This computer). Export those from that browser.",
		"",
		failed.length ? `Could not be read: ${failed.map((s) => s.name).join(", ")}. Try the export again; if it repeats, tell support.` : "Every part was read.",
		"",
	].join("\n");
}
