/**
 * File a generated still into the My Files folder the user picked.
 *
 * The Generate Image panel used to copy the result into its "Save to" folder
 * itself, which only happened when the job finished while the panel was still
 * open. The job now carries the pick (`args.saveTo`) and the server files it.
 *
 * HighLevel will not move a file: `POST /medias/{id}` and
 * `PUT /medias/update-files` both answer "updated" and leave `parentId` alone.
 * So filing is a second upload into the folder, kept beside the usual copy at
 * the top of My Files until HighLevel lists the new one in that folder. Only
 * then does the top copy go. Any failure keeps the top copy, so nothing is
 * lost, and the outcome is recorded on the job for a later retry
 * (`/api/ai-content/file-generated`).
 *
 * Only My Files is handled here. A connected HighLevel location is filed
 * by the panel when it sees the result.
 *
 * When My Files is not HighLevel (the person chose a folder in their own
 * storage for uploads, or the install keeps My Files elsewhere),
 * {@link fileGeneratedIntoOtherMyFiles} puts a copy in the picked folder
 * there; the first copy stays where what they make is saved.
 */

export type GeneratedSaveTo = {
	provider: "SharedStorage";
	/** A folder inside the user's My Files tree; empty is its root. */
	folderId: string;
};

/** What became of one still's filing. Stored on the job as `savedTo`. */
export type SaveToOutcome =
	| {
			status: "filed";
			folderId: string;
			url: string;
			ghlMediaId: string;
			/** The top-of-My-Files copy could not be deleted; it is a harmless duplicate. */
			leftover?: string;
	  }
	| { status: "failed"; folderId: string; error: string };

/** The pick a job was started with, when it is one the server can file into. */
export function parseGeneratedSaveTo(raw: unknown): GeneratedSaveTo | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const { provider, folderId } = raw as { provider?: unknown; folderId?: unknown };
	if (provider !== "SharedStorage") return null;
	const folder = typeof folderId === "string" ? folderId.trim() : "";
	if (!folder || folder === "0") return null;
	return { provider, folderId: folder };
}

/**
 * Put one persisted still into `saveTo`.
 *
 * `url`/`ghlMediaId` are the copy at the top of My Files. On "filed" the caller
 * points the result at the returned url, which is the copy in the folder.
 */
export async function fileGeneratedIntoMyFiles(opts: {
	userId: string;
	saveTo: GeneratedSaveTo;
	url: string;
	ghlMediaId: string;
	locationId: string | null;
	name: string;
	contentType: string;
	/** Storage ledger kind of the original, so the folder copy counts the same. */
	ledgerKind: string;
	/**
	 * `ghlMediaId` is of an upload this server made a moment ago, which HighLevel
	 * may not list yet. Any other id can be anybody's (a job's result is written by
	 * the tab that ran the job), and filing deletes that file: it is looked for in
	 * the person's own folder first.
	 */
	justUploaded?: boolean;
}): Promise<SaveToOutcome> {
	// HighLevel's own (integrations/highlevel/file-generated.ts): only that plugin lists or uploads HighLevel media.
	const { fileGeneratedIntoHighLevelMyFiles } = await import("@/integrations/highlevel");
	return fileGeneratedIntoHighLevelMyFiles(opts);
}

/** The most read back of one generated still to file it in a folder. */
export const GENERATED_STILL_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Put one generated still into `saveTo` when My Files is not HighLevel: a copy
 * uploaded into that folder of the person's My Files store (a My Files
 * upload, so it follows their uploads destination). The still's first copy is
 * left where it was saved, as what they make.
 */

export async function fileGeneratedIntoOtherMyFiles(opts: {
	userId: string;
	saveTo: GeneratedSaveTo;
	url: string;
	name: string;
	contentType: string;
}): Promise<SaveToOutcome> {
	const folderId = opts.saveTo.folderId;
	try {
		// The address can come from a job's result, which the tab that ran the job
		// writes: our own storage as our own, anything else only at a public
		// address, each redirect checked (lib/util/url-bytes.ts).
		const { readStoredOrPublicUrlBytes, UrlReadError } = await import("@/lib/util/url-bytes");
		let bytes: ArrayBuffer;
		try {
			bytes = (await readStoredOrPublicUrlBytes(opts.url, { cap: GENERATED_STILL_MAX_BYTES, timeoutMs: 90_000 })).bytes;
		} catch (err) {
			if (!(err instanceof UrlReadError)) throw err;
			return { status: "failed", folderId, error: `Could not read the picture back (${err.status ?? err.message})` };
		}
		const { uploadToSharedMyFiles } = await import("@/lib/my-files/upload");
		const copy = await uploadToSharedMyFiles({
			internalUserId: opts.userId,
			filename: opts.name,
			contentType: opts.contentType,
			bytes,
			parentFolderId: folderId,
		});
		// No HighLevel id: the copy is known by its address.
		return { status: "filed", folderId, url: copy.url, ghlMediaId: copy.ghl?.mediaId ?? "" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.warn("[generated-save-to] could not file the generated still:", message);
		return { status: "failed", folderId, error: message };
	}
}

/** The job-level `savedTo`: "filed" only when every still reached the folder. */
export type SavedToSummary = {
	provider: "SharedStorage";
	folderId: string;
	status: "filed" | "failed";
	/** Why the first failed still did not get there. */
	error?: string;
};

export function summarizeSaveTo(
	saveTo: GeneratedSaveTo,
	outcomes: readonly SaveToOutcome[],
): SavedToSummary {
	const failure = outcomes.find((o) => o.status === "failed");
	if (outcomes.length === 0 || failure) {
		return {
			provider: "SharedStorage",
			folderId: saveTo.folderId,
			status: "failed",
			error:
				failure?.status === "failed"
					? failure.error
					: "Nothing was saved, so nothing could be filed",
		};
	}
	return { provider: "SharedStorage", folderId: saveTo.folderId, status: "filed" };
}

/**
 * The location a kept picture is in, for results that did not record it. The
 * filesafe address carries it (`…/filesafe.space/{location}/media/…`); the
 * newer `files.leadconnectorhq.com/file/{id}/{name}` does not, so that one is
 * read from the ledger row its upload wrote.
 */
async function locationOfKeptUrl(url: string): Promise<string | null> {
	const match = /filesafe\.space\/([^/]+)\/media\//.exec(url);
	if (match) return match[1];
	const { ledgerLocationsByUrl } = await import("@/lib/storage/object-ledger");
	return (await ledgerLocationsByUrl([url])).get(url) ?? null;
}

const REFILE_TOOLS = new Set(["editor_generate_image", "editor_compose_image"]);

/**
 * File a finished job's stills into a My Files folder after the fact.
 *
 * For when the first try failed (a dropped connection, HighLevel slow to list
 * the copy) or the user wants them somewhere else. Same copy, confirm, delete
 * order as the first try, so a failure here leaves every picture where it was.
 */
export async function refileGeneratedJob(opts: {
	supabase: import("@/lib/mcp/types").SupabaseService;
	userId: string;
	jobId: string;
	/** Defaults to the folder the job was started with. */
	folderId?: string | null;
}): Promise<{ savedTo: SavedToSummary; kept: Array<{ url: string; mediaId: string | null }> }> {
	const { data: job, error } = await opts.supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, status, args, result")
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!job || !REFILE_TOOLS.has(String(job.tool))) {
		throw new Error("That image job was not found");
	}
	if (job.status !== "done") throw new Error("That image job has not finished");
	const args = (job.args ?? {}) as Record<string, unknown>;
	const result = { ...((job.result ?? {}) as Record<string, unknown>) };
	const saveTo = parseGeneratedSaveTo({
		provider: "SharedStorage",
		folderId:
			opts.folderId ??
			(args.saveTo as { folderId?: unknown } | undefined)?.folderId,
	});
	if (!saveTo) throw new Error("Pick a folder in My Files to put it in");

	const kept = Array.isArray(result.kept)
		? (result.kept as Array<Record<string, unknown>>).map((k) => ({ ...k }))
		: [];
	const outcomes: SaveToOutcome[] = [];
	for (const [i, k] of kept.entries()) {
		const url = typeof k.url === "string" ? k.url : "";
		// Older results kept the HighLevel id as mediaId when no project row was made.
		const ghlMediaId =
			typeof k.ghlMediaId === "string"
				? k.ghlMediaId
				: !result.projectId && typeof k.mediaId === "string"
					? k.mediaId
					: "";
		if (!url || !ghlMediaId) {
			outcomes.push({
				status: "failed",
				folderId: saveTo.folderId,
				error: "This picture has no My Files id to file from",
			});
			continue;
		}
		const outcome = await fileGeneratedIntoMyFiles({
			userId: opts.userId,
			saveTo,
			url,
			ghlMediaId,
			locationId:
				typeof k.ghlLocationId === "string" ? k.ghlLocationId : await locationOfKeptUrl(url),
			name: `generated-${Date.now()}-${i + 1}.jpg`,
			contentType: "image/jpeg",
			ledgerKind: "generated",
		});
		outcomes.push(outcome);
		if (outcome.status !== "filed" || outcome.url === url) continue;
		const projectRowId =
			typeof k.mediaId === "string" && k.mediaId !== ghlMediaId ? k.mediaId : null;
		if (projectRowId) {
			await opts.supabase
				.from("library_items")
				.update({ url: outcome.url, source_id: outcome.ghlMediaId })
				.eq("id", projectRowId)
				.eq("user_id", opts.userId);
		}
		k.url = outcome.url;
		k.ghlMediaId = outcome.ghlMediaId;
		if (!projectRowId) k.mediaId = outcome.ghlMediaId;
		if (i === 0) {
			result.url = outcome.url;
			result.mediaId = k.mediaId;
		}
	}

	const summary = summarizeSaveTo(saveTo, outcomes);
	result.kept = kept;
	result.savedTo = summary;
	await opts.supabase.from("mcp_jobs").update({ result }).eq("id", job.id);
	return {
		savedTo: summary,
		kept: kept.map((k) => ({
			url: String(k.url ?? ""),
			mediaId: typeof k.mediaId === "string" ? k.mediaId : null,
		})),
	};
}
