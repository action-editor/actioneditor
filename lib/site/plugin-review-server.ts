/**
 * Submitting to a site's plugin directory and reviewing what was submitted.
 *
 * A submission comes in two steps, because a plugin may be up to 50 MB and a
 * request body may not: {@link startSubmission} hands the browser a signed
 * address under `incoming/` in the private `plugins` bucket, and
 * {@link finishSubmission} reads the file back, checks it exactly as the
 * desktop app does (lib/desktop/node/plugin-package.ts), moves it to its
 * place and writes the version row. What the site's owner submits is
 * approved at once; everyone else's waits in the owner's queue.
 *
 * Runs on Node and on Workers with Node compatibility (AI Studio): the package
 * check uses Buffer and JSZip's own chunked reader, no Node streams.
 */

import { createHash, randomUUID } from "node:crypto";
import { inspectPluginPackage, PLUGIN_PACKAGE_LIMITS } from "@/lib/desktop/node/plugin-package";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { getServiceSupabase } from "@/lib/supabase/service";
import { pluginStoragePath, type PluginSubmissions } from "./plugin-directory";
import { PLUGINS_BUCKET } from "./plugin-directory-server";
import {
	actsOnVersion,
	PLUGIN_QUEUE_MAX,
	PLUGIN_REVIEW_NOTE_MAX,
	type PluginSubmitter,
	type ReviewAction,
	siteBlocklist,
	submissionRefusal,
	type VersionDiff,
	versionDiff,
} from "./plugin-review";
import type { PluginBlocklist } from "../desktop/plugin-blocklist";

const INCOMING = "incoming";
const INCOMING_PATH = /^incoming\/[0-9a-f-]{36}\.aeplugin$/;
/** A staged file older than this was never finished: it is removed when the next one is staged. */
const INCOMING_MAX_AGE_MS = 60 * 60 * 1000;
const REVIEW_FILE_SECONDS = 300;

/**
 * A Worker (AI Studio sites run on Cloudflare Workers) has 128 MB of memory,
 * and the check holds the package and, in turn, each whole file it unpacks.
 * There a plugin may unpack to 64 MB, not the app's 200 MB; the refusal names
 * the limit.
 */
const ON_WORKERS = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === "Cloudflare-Workers";
export const WORKERS_MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

/** A refusal meant for the person: shown as it is. */
export class PluginSubmissionError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const bucket = () => supabaseBucket(PLUGINS_BUCKET, getServiceSupabase());

async function waiting(): Promise<number> {
	const { count, error } = await getServiceSupabase().from("site_plugin_versions").select("plugin_id", { count: "exact", head: true }).eq("review", "submitted");
	if (error) throw new Error(`plugin queue: ${error.message}`);
	return count ?? 0;
}

function refuseUnless(mode: PluginSubmissions, who: PluginSubmitter): void {
	const refusal = submissionRefusal(mode, who);
	if (refusal === "closed") throw new PluginSubmissionError("This site does not take plugin submissions.", 403);
	if (refusal === "signIn") throw new PluginSubmissionError("Sign in to this site to submit a plugin.", 401);
}

/** Remove staged files nobody finished. Best effort. */
async function sweepIncoming(): Promise<void> {
	try {
		const entries = await bucket().list(INCOMING, { limit: 100, sortBy: { column: "created_at", order: "asc" } });
		const cutoff = Date.now() - INCOMING_MAX_AGE_MS;
		const old = entries.filter((e) => e.created_at && Date.parse(e.created_at) < cutoff).map((e) => `${INCOMING}/${e.name}`);
		if (old.length) await bucket().remove(old);
	} catch (err) {
		console.warn("[plugins] could not clear old uploads:", err instanceof Error ? err.message : err);
	}
}

/** Step 1: where the browser PUTs the file. */
export async function startSubmission(mode: PluginSubmissions, who: PluginSubmitter, size: number): Promise<{ path: string; uploadUrl: string }> {
	refuseUnless(mode, who);
	if (!Number.isFinite(size) || size <= 0) throw new PluginSubmissionError("Choose an .aeplugin file.");
	if (size > PLUGIN_PACKAGE_LIMITS.maxPackedBytes) {
		throw new PluginSubmissionError(`The file is larger than ${Math.round(PLUGIN_PACKAGE_LIMITS.maxPackedBytes / 1024 / 1024)} MB.`, 413);
	}
	if (!who.owner && (await waiting()) >= PLUGIN_QUEUE_MAX) {
		throw new PluginSubmissionError("This site has too many plugins waiting for review. Try again later.", 429);
	}
	await sweepIncoming();
	const path = `${INCOMING}/${randomUUID()}.aeplugin`;
	const { signedUrl } = await bucket().signUpload(path);
	return { path, uploadUrl: signedUrl };
}

export interface SubmissionResult {
	id: string;
	name: string;
	version: string;
	review: "submitted" | "approved";
}

/** Step 2: check the uploaded file and put it in the queue (or, for the owner, in the directory). */
export async function finishSubmission(mode: PluginSubmissions, who: PluginSubmitter, path: string, note: string): Promise<SubmissionResult> {
	refuseUnless(mode, who);
	if (!INCOMING_PATH.test(path)) throw new PluginSubmissionError("That upload is not one of this site's.");
	const files = bucket();
	const bytes = await files.read(path);
	if (!bytes) throw new PluginSubmissionError("The upload did not arrive. Try again.");
	try {
		return await submitBytes(who, bytes, note);
	} finally {
		await files.remove([path]).catch(() => {});
	}
}

async function submitBytes(who: PluginSubmitter, bytes: Uint8Array, note: string): Promise<SubmissionResult> {
	const inspected = await inspectPluginPackage(bytes, ON_WORKERS ? { limits: { maxUnpackedBytes: WORKERS_MAX_UNPACKED_BYTES } } : {});
	if (!inspected.ok) throw new PluginSubmissionError(inspected.error);
	const { manifest } = inspected;
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const db = getServiceSupabase();

	const { data: plugin, error: pErr } = await db.from("site_plugins").select("id, status").eq("id", manifest.id).maybeSingle();
	if (pErr) throw new Error(`plugin ${manifest.id}: ${pErr.message}`);
	if (plugin?.status === "blocked" && !who.owner) throw new PluginSubmissionError("This plugin is blocked on this site.", 403);

	const { data: versions, error: vErr } = await db.from("site_plugin_versions").select("version, sha256, submitted_by").eq("plugin_id", manifest.id);
	if (vErr) throw new Error(`plugin ${manifest.id} versions: ${vErr.message}`);
	const earlier = (versions ?? []) as { version: string; sha256: string; submitted_by: string | null }[];
	// A plugin id belongs to whoever first sent it: nobody else may send versions of it, and a person without an account may only send new ids.
	if (!who.owner && earlier.length && !earlier.some((v) => v.submitted_by && v.submitted_by === who.userId)) {
		throw new PluginSubmissionError(`Another person already sent a plugin with the id ${manifest.id}. Use your own id in plugin.json.`, 403);
	}
	const same = earlier.find((v) => v.version === manifest.version);
	if (same) {
		throw new PluginSubmissionError(
			same.sha256 === sha256
				? `Version ${manifest.version} of this plugin was already sent.`
				: `Version ${manifest.version} is already here with another file. Raise the version in plugin.json.`,
			409,
		);
	}

	const storagePath = pluginStoragePath(manifest.id, manifest.version, sha256);
	await bucket().upload(storagePath, bytes, { contentType: "application/zip", upsert: true });

	const now = new Date().toISOString();
	if (!plugin) {
		// New plugins are listed, but nothing shows until a version is approved; the names come from the approved version.
		const { error } = await db.from("site_plugins").insert({ id: manifest.id, name: manifest.name, author: manifest.author, description: manifest.description ?? "", status: "listed" });
		if (error) throw new Error(`plugin row: ${error.message}`);
	}
	const review = who.owner ? "approved" : "submitted";
	const { error } = await db.from("site_plugin_versions").insert({
		plugin_id: manifest.id,
		version: manifest.version,
		sha256,
		size_bytes: bytes.byteLength,
		storage_path: storagePath,
		permissions: manifest.permissions,
		hosts: manifest.permissions.filter((p) => p.startsWith("network:")).map((p) => p.slice("network:".length)),
		api_version: manifest.apiVersion,
		manifest,
		files: inspected.files,
		content_hash: inspected.hash,
		note: note.trim().slice(0, PLUGIN_REVIEW_NOTE_MAX) || null,
		review,
		submitted_by: who.userId,
		submitted_at: now,
		...(who.owner ? { reviewed_by: who.userId, reviewed_at: now, review_notes: "Sent by the site's owner." } : {}),
	});
	if (error) throw new Error(`version row: ${error.message}`);
	if (who.owner) await adoptNames(manifest.id, manifest);
	return { id: manifest.id, name: manifest.name, version: manifest.version, review };
}

/** The directory shows the names the latest approved version gave. */
async function adoptNames(id: string, manifest: { name?: unknown; author?: unknown; description?: unknown } | null): Promise<void> {
	if (!manifest) return;
	const patch: Record<string, string> = { updated_at: new Date().toISOString() };
	if (typeof manifest.name === "string") patch.name = manifest.name;
	if (typeof manifest.author === "string") patch.author = manifest.author;
	if (typeof manifest.description === "string") patch.description = manifest.description;
	const { error } = await getServiceSupabase().from("site_plugins").update(patch).eq("id", id);
	if (error) throw new Error(`plugin ${id}: ${error.message}`);
}

export interface ReviewVersion {
	version: string;
	review: "submitted" | "approved" | "rejected";
	sha256: string;
	contentHash: string | null;
	sizeBytes: number;
	permissions: string[];
	apiVersion: number;
	/** The manifest's own lists, for the reviewer: AI tools, clip kinds, panels, commands. */
	manifest: Record<string, unknown> | null;
	files: { path: string; size: number }[];
	note: string | null;
	reviewNotes: string | null;
	submittedBy: string | null;
	submittedAt: string;
	reviewedAt: string | null;
	/** Against the newest approved version before this one. Only for versions waiting. */
	diff: VersionDiff | null;
}

export interface ReviewPlugin {
	id: string;
	name: string;
	author: string;
	status: "listed" | "unlisted" | "blocked";
	statusReason: string | null;
	versions: ReviewVersion[];
}

interface VersionRow {
	plugin_id: string;
	version: string;
	review: ReviewVersion["review"];
	sha256: string;
	content_hash: string | null;
	size_bytes: number;
	permissions: unknown;
	api_version: number;
	manifest: Record<string, unknown> | null;
	files: unknown;
	note: string | null;
	review_notes: string | null;
	submitted_by: string | null;
	submitted_at: string;
	reviewed_at: string | null;
}

/** Everything the owner's Plugins section shows: plugins with waiting versions first. */
export async function reviewList(): Promise<{ plugins: ReviewPlugin[]; waiting: number }> {
	const db = getServiceSupabase();
	const [{ data: plugins, error: pErr }, { data: versions, error: vErr }] = await Promise.all([
		db.from("site_plugins").select("id, name, author, status, status_reason").order("name").limit(500),
		db
			.from("site_plugin_versions")
			.select("plugin_id, version, review, sha256, content_hash, size_bytes, permissions, api_version, manifest, files, note, review_notes, submitted_by, submitted_at, reviewed_at")
			.order("submitted_at", { ascending: false })
			.limit(2000),
	]);
	if (pErr) throw new Error(`plugins: ${pErr.message}`);
	if (vErr) throw new Error(`plugin versions: ${vErr.message}`);
	const byPlugin = new Map<string, VersionRow[]>();
	for (const row of (versions ?? []) as VersionRow[]) {
		const list = byPlugin.get(row.plugin_id) ?? [];
		list.push(row);
		byPlugin.set(row.plugin_id, list);
	}
	let waitingCount = 0;
	const out: ReviewPlugin[] = ((plugins ?? []) as { id: string; name: string; author: string; status: ReviewPlugin["status"]; status_reason: string | null }[]).map((p) => {
		const rows = byPlugin.get(p.id) ?? [];
		return {
			id: p.id,
			name: p.name,
			author: p.author,
			status: p.status,
			statusReason: p.status_reason,
			versions: rows.map((row) => {
				if (row.review === "submitted") waitingCount++;
				const before = row.review === "submitted" ? (rows.find((r) => r.review === "approved" && r.submitted_at < row.submitted_at) ?? null) : null;
				return {
					version: row.version,
					review: row.review,
					sha256: row.sha256,
					contentHash: row.content_hash,
					sizeBytes: Number(row.size_bytes),
					permissions: Array.isArray(row.permissions) ? (row.permissions as unknown[]).filter((x): x is string => typeof x === "string") : [],
					apiVersion: row.api_version,
					manifest: row.manifest,
					files: Array.isArray(row.files) ? (row.files as { path: string; size: number }[]) : [],
					note: row.note,
					reviewNotes: row.review_notes,
					submittedBy: row.submitted_by,
					submittedAt: row.submitted_at,
					reviewedAt: row.reviewed_at,
					diff: row.review === "submitted" ? versionDiff(before, row) : null,
				};
			}),
		};
	});
	const waits = (p: ReviewPlugin) => (p.versions.some((v) => v.review === "submitted") ? 0 : 1);
	out.sort((a, b) => waits(a) - waits(b) || a.name.localeCompare(b.name));
	return { plugins: out, waiting: waitingCount };
}

/** A short-lived address of any version's file, so the owner can read its code before approving it. */
export async function reviewFileUrl(id: string, version: string): Promise<string | null> {
	const { data, error } = await getServiceSupabase().from("site_plugin_versions").select("storage_path").eq("plugin_id", id).eq("version", version).maybeSingle();
	if (error) throw new Error(`plugin ${id} ${version}: ${error.message}`);
	if (!data) return null;
	return bucket().signRead(String(data.storage_path), REVIEW_FILE_SECONDS);
}

/** Approve, Reject, List, Unlist, Block, Unblock. A reason is required to reject or block. */
export async function reviewAction(ownerId: string, input: { id: string; version?: string | null; action: ReviewAction; note?: string | null }): Promise<void> {
	const db = getServiceSupabase();
	const note = (input.note ?? "").trim().slice(0, PLUGIN_REVIEW_NOTE_MAX);
	const now = new Date().toISOString();
	if (input.action === "reject" && !note) throw new PluginSubmissionError("Give a reason. It is kept with the review.");
	if (input.action === "block" && !note) throw new PluginSubmissionError("Give a reason. The app shows it to people who installed the plugin.");
	if (actsOnVersion(input.action)) {
		if (!input.version) throw new PluginSubmissionError("Choose a version.");
		const { data, error } = await db
			.from("site_plugin_versions")
			.update({ review: input.action === "approve" ? "approved" : "rejected", review_notes: note || null, reviewed_by: ownerId, reviewed_at: now })
			.eq("plugin_id", input.id)
			.eq("version", input.version)
			.select("manifest")
			.maybeSingle();
		if (error) throw new Error(`plugin ${input.id} ${input.version}: ${error.message}`);
		if (!data) throw new PluginSubmissionError("No such version.", 404);
		if (input.action === "approve") await adoptNames(input.id, data.manifest as Record<string, unknown> | null);
		return;
	}
	const status = input.action === "block" ? "blocked" : input.action === "unlist" ? "unlisted" : "listed";
	const { data, error } = await db
		.from("site_plugins")
		.update({ status, status_reason: input.action === "block" ? note : null, updated_at: now })
		.eq("id", input.id)
		.select("id")
		.maybeSingle();
	if (error) throw new Error(`plugin ${input.id}: ${error.message}`);
	if (!data) throw new PluginSubmissionError("No such plugin.", 404);
}

/** This site's own block list: the plugins its owner blocked. */
export async function readSiteBlocklist(): Promise<PluginBlocklist> {
	const { data, error } = await getServiceSupabase().from("site_plugins").select("id, status, status_reason, updated_at").eq("status", "blocked").limit(1000);
	if (error) throw new Error(`blocked plugins: ${error.message}`);
	return siteBlocklist((data ?? []) as { id: string; status: string; status_reason: string | null; updated_at: string }[]);
}
