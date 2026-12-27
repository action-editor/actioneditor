/**
 * lib/mcp/file-job-reach.ts — may this account have work done on the file a
 * job names?
 *
 * A transcription, a re-chunk or a clip-ideas run reads or saves what is kept
 * under the file id in its arguments (its words, its parts, its ideas), and
 * whoever starts one sends that id. It is asked once, where the job row is
 * made: the row's arguments do not change afterwards, and a refusal is said
 * before the work, not after it.
 *
 * Two ways to be refused. The job names a stored file that is somebody else's
 * (lib/media/named-files.ts): "File not found", as every read of it answers.
 * A My Files file our listing has not seen yet is looked for in the person's
 * folder first, for somebody else may have named it before them. Or the id is
 * of the callers' own making (a link's hash, a name an AI app picked) and
 * something of another account's is already kept under it: two people can pick
 * the same one, so the answer says to pick another.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fileStanding, listReadableTranscriptFileIds, reachesSharedStorageFile } from "@/lib/media/access";
import { STORED_FILE_PROVIDERS } from "@/lib/media/named-files";
import { McpToolError } from "./types";

/** Tools that read or save what is kept under `args.fileId`. */
const FILE_JOB_TOOLS: ReadonlySet<string> = new Set(["source_transcribe", "source_rechunk", "clip_generate_ideas"]);
/** Those that leave a file on the person's own computer there. A clip run reads its words here, whatever the file is called. */
const LOCAL_FILE_TOOLS: ReadonlySet<string> = new Set(["source_transcribe", "source_rechunk"]);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Throws McpToolError when `userId` may not have `tool` run on the file `args` names. */
export async function assertFileJob(
	supabase: SupabaseClient,
	userId: string,
	tool: string,
	args: Record<string, unknown> | null | undefined,
): Promise<void> {
	if (!FILE_JOB_TOOLS.has(tool)) return;
	// What is asked about here has to be what the job reads: a list of one id reads as that id where it is made text.
	for (const name of ["provider", "fileId"] as const) {
		if (args?.[name] != null && typeof args[name] !== "string") throw new McpToolError(`${name} must be text`, 400);
	}
	const fileId = text(args?.fileId);
	// A file on the person's own computer is kept there, not under an id here.
	if (!fileId || (args?.provider === "Local" && LOCAL_FILE_TOOLS.has(tool))) return;
	const inUse = () =>
		new McpToolError(
			`The fileId "${fileId.slice(0, 120)}" is already in use for another file. Send one of your own for this file, for example its name with today's date.`,
			409,
		);
	const unread = (why: unknown) => new McpToolError(`The file could not be looked up: ${why instanceof Error ? why.message : String(why)}`, 500);

	const provider = text(args?.provider);
	const standing = await fileStanding(supabase, userId, [fileId]).catch((err: unknown) => {
		throw unread(err);
	});
	if (standing.get(fileId) === "others" && !(provider === "SharedStorage" && (await reachesSharedStorageFile(supabase, userId, fileId)))) {
		throw STORED_FILE_PROVIDERS.has(provider) ? new McpToolError("File not found", 404) : inUse();
	}

	// An id under a provider of the app's own ("Editor") can look like storage's, and the rule leaves those alone:
	// its row is still its first writer's, and nobody else would get the words the job saves there.
	if (!provider || STORED_FILE_PROVIDERS.has(provider)) return;
	const { data: row, error } = await supabase
		.from("external_media_transcripts")
		.select("created_by")
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	if (error) throw unread(error.message);
	if (!text(row?.created_by) || row?.created_by === userId) return;
	if (!(await listReadableTranscriptFileIds(supabase, userId, provider, [fileId])).has(fileId)) throw inUse();
}
