/**
 * Adding one file by its URL, pulled by the person's own computer.
 *
 * The person's open tab (or the desktop app, which reads any public address)
 * downloads it and uploads it to My Files like any file they picked. No server
 * of ours opens a connection to the other site, on any plan, and there is no
 * size cap of ours on the download. When it cannot be done (no tab open and
 * idle, or the site does not let a browser read the file) the call fails and
 * says what to open (urlPullError). A document is also checked there: the
 * computer that downloaded it reads its text before storing it.
 *
 * The tab's half is `source_pull_url` in
 * packages/actioneditor-editor/services/mcp-relay-handlers.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type CheckedDocument, emptyDocumentWarning, FORMAT_TYPE } from "@/lib/doc-parse/check-document";
import { WORKFLOW_SAVE_ARG } from "@/lib/fleet/workflow-stamp";
import { MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";
import { hasIdleOwnerTab } from "@/lib/rss/poll";

export const SOURCE_PULL_TOOL = "source_pull_url";

/** How long a tool call waits for the tab: a download and an upload, inside one function run. */
export const SOURCE_PULL_WAIT_MS = 150_000;

/** What the tab hands back once the file is in the person's storage. */
export interface PulledSource {
	url: string;
	/** The stored file's id in its provider (HighLevel media id), when there is one. */
	fileId: string | null;
	contentType: string | null;
	sizeBytes: number | null;
	via: "desktop" | "direct";
	/** A document only: what the computer that downloaded it found in it. */
	document?: CheckedDocument;
}

function checkedDocumentFrom(raw: unknown): CheckedDocument | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const format = typeof r.format === "string" && Object.hasOwn(FORMAT_TYPE, r.format) ? (r.format as CheckedDocument["format"]) : null;
	if (!format || typeof r.filename !== "string" || !r.filename.trim()) return null;
	const charCount = typeof r.charCount === "number" && Number.isFinite(r.charCount) && r.charCount > 0 ? Math.floor(r.charCount) : 0;
	const warning = emptyDocumentWarning(format, charCount);
	return { filename: r.filename.replace(/[/\\]/g, "-").slice(0, 255), contentType: FORMAT_TYPE[format], format, charCount, ...(warning ? { warning } : {}) };
}

export function pulledSourceFrom(raw: unknown): PulledSource | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.url !== "string" || !/^https?:\/\//.test(r.url)) return null;
	const document = checkedDocumentFrom(r.document);
	return {
		url: r.url,
		fileId: typeof r.fileId === "string" && r.fileId ? r.fileId : null,
		contentType: typeof r.contentType === "string" && r.contentType ? r.contentType : null,
		sizeBytes: typeof r.sizeBytes === "number" && r.sizeBytes > 0 ? r.sizeBytes : null,
		via: r.via === "desktop" ? "desktop" : "direct",
		...(document ? { document } : {}),
	};
}

export interface PullAttempt {
	/** The stored file, or null when the tab did not bring it in. */
	pulled: PulledSource | null;
	/** Whether a tab was asked at all. */
	tabTried: boolean;
	/** Why the tab did not bring it in, in its words. */
	reason: string | null;
}

/** What the caller is told when the person's computer did not bring the file in. The same on every plan. */
export function urlPullError(local: PullAttempt): string {
	const why = local.tabTried
		? `Your computer could not download it (${local.reason ?? "the site does not let a browser read it"}).`
		: "No open, idle Action Editor tab or desktop app was there to download it.";
	return `${why} A file on another site is downloaded by your own computer, never by our servers: open Action Editor in the desktop app, which can read any public address, and try again, or download the file yourself and upload it (account_upload_link).`;
}

/**
 * Ask the owner's idle tab to pull `url` into their storage, and wait. A tab
 * still working when the wait ends is told to stop, so a second try does not
 * store the file twice.
 */
export async function pullUrlInOwnerTab(
	supabase: SupabaseClient,
	userId: string,
	file: { url: string; name: string; mediaType: string },
	opts: {
		waitMs?: number;
		pollMs?: number;
		idleTab?: (supabase: SupabaseClient, userId: string) => Promise<boolean>;
		/** The calling tool's raw `__workflowSave` argument, when it carries one. */
		save?: unknown;
	} = {},
): Promise<PullAttempt> {
	if (!(await (opts.idleTab ?? hasIdleOwnerTab)(supabase, userId))) return { pulled: null, tabTried: false, reason: null };
	const { data, error } = await supabase
		.from("mcp_jobs")
		// The owner's own tab or desktop app, or nothing: no box of ours is shown it (as lib/rss/poll.ts).
		// A HighLevel workflow's call: its save stamp rides on the job, so the tab's upload goes where it says (lib/storage/workflow-save.ts).
		.insert({ user_id: userId, tool: SOURCE_PULL_TOOL, args: { ...file, __tabOnly: true, ...(opts.save !== undefined ? { [WORKFLOW_SAVE_ARG]: opts.save } : {}) }, status: "pending" })
		.select("id")
		.single();
	if (error || !data) return { pulled: null, tabTried: false, reason: null };
	const jobId = data.id as string;

	const deadline = Date.now() + (opts.waitMs ?? SOURCE_PULL_WAIT_MS);
	while (Date.now() < deadline) {
		const { data: row } = await supabase.from("mcp_jobs").select("status, error, result").eq("id", jobId).maybeSingle();
		if (row?.status === "done") {
			const pulled = pulledSourceFrom(row.result);
			return { pulled, tabTried: true, reason: pulled ? null : "the tab gave no stored file" };
		}
		if (row?.status === "error") return { pulled: null, tabTried: true, reason: (row.error as string) || "the tab could not read the file" };
		await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
	}
	// Not finished: stop it, unless it finished in this instant.
	const { data: stopped } = await supabase
		.from("mcp_jobs")
		.update({ status: "error", error: MCP_JOB_CANCELLED })
		.eq("id", jobId)
		.in("status", ["pending", "running"])
		.select("id");
	if (!stopped?.length) {
		const { data: row } = await supabase.from("mcp_jobs").select("status, result").eq("id", jobId).maybeSingle();
		const pulled = row?.status === "done" ? pulledSourceFrom(row.result) : null;
		if (pulled) return { pulled, tabTried: true, reason: null };
	}
	return { pulled: null, tabTried: true, reason: "the tab did not finish in time" };
}
