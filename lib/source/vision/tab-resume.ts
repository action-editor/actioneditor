/**
 * The files `args.resume.files` says are already saved
 * (lib/source/vision/saved-resume.ts, added when the job is listed to this
 * page), split off. They come back in the result as `resumed`, which the
 * finish on the server leaves as saved, the way a box reports them
 * (workers/ai-image-video/src/vision-dispatch.mjs splitResumedFiles).
 */
export function splitResumedTabFiles(args: Record<string, unknown>): {
	args: Record<string, unknown>;
	skipped: Array<{ provider: string; fileId: string; resumed: true }>;
} {
	const resume = args.resume as { files?: unknown } | null | undefined;
	const listed = Array.isArray(resume?.files) ? resume.files : [];
	const done = new Set(
		listed.flatMap((f) => {
			const ref = f as { provider?: unknown; fileId?: unknown } | null;
			return typeof ref?.provider === "string" && typeof ref?.fileId === "string"
				? [`${ref.provider}::${ref.fileId}`]
				: [];
		}),
	);
	const files = Array.isArray(args.files) ? (args.files as Array<Record<string, unknown>>) : [];
	if (!done.size || !files.length) return { args, skipped: [] };
	const todo: Array<Record<string, unknown>> = [];
	const skipped: Array<{ provider: string; fileId: string; resumed: true }> = [];
	for (const f of files) {
		const k = `${String(f?.provider ?? "")}::${String(f?.fileId ?? "")}`;
		if (done.has(k)) skipped.push({ provider: String(f.provider), fileId: String(f.fileId), resumed: true });
		else todo.push(f);
	}
	return { args: { ...args, files: todo }, skipped };
}
