/**
 * opfs-staging.ts — Reclaiming staged files that outlived the run that made them.
 *
 * Two features copy a whole source into the origin private file system before
 * working on it: splitting a source into parts, and transcribing a multi-gigabyte
 * video. Both delete their staged copy when they finish or throw, but neither can
 * do anything about the ending that is actually most common — the tab is closed,
 * reloaded, or killed partway through. Nothing else in the app ever removed those,
 * so a couple of interrupted runs silently pinned gigabytes of the same quota the
 * next run needs, and the next attempt got refused for space an abandoned file was
 * holding.
 *
 * Both stagers put a start timestamp in the filename, so age needs no bookkeeping
 * and a sweep needs no index.
 */

/** Where a caller staged its files, and how to read an age out of the name. */
export interface StagingArea {
	/** Subdirectory of the OPFS root; omit to sweep the root itself. */
	readonly directory?: string;
	/** Only names with this prefix are considered. */
	readonly prefix?: string;
	/** Epoch ms the file was created, or null when the name does not say. */
	readonly parseStartedAt: (filename: string) => number | null;
}

export interface SweepResult {
	readonly removed: number;
	readonly bytesFreed: number;
}

/**
 * Default grace period. Long enough that a genuinely slow run in another tab is
 * never harmed, short enough that abandoned files do not accumulate for days.
 */
export const DEFAULT_STAGING_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function opfsSupported(): boolean {
	return (
		typeof navigator !== "undefined" &&
		!!navigator.storage &&
		typeof navigator.storage.getDirectory === "function"
	);
}

/**
 * Delete staged files older than `maxAgeMs` and report what was reclaimed.
 *
 * Never throws: housekeeping must not be the reason the operation that called it
 * fails to start. A file whose name yields no timestamp is left alone — an
 * unreadable name is not evidence of abandonment, and these files are large
 * enough that a wrong delete costs the user real work.
 */
export async function sweepStaleOpfsFiles(
	area: StagingArea,
	maxAgeMs: number = DEFAULT_STAGING_MAX_AGE_MS,
): Promise<SweepResult> {
	if (!opfsSupported()) return { removed: 0, bytesFreed: 0 };
	let removed = 0;
	let bytesFreed = 0;
	try {
		const root = await navigator.storage.getDirectory();
		const dir = area.directory
			? await root
					.getDirectoryHandle(area.directory, { create: false })
					.catch(() => null)
			: root;
		if (!dir) return { removed: 0, bytesFreed: 0 };
		const iterable = dir as unknown as {
			entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
		};
		if (typeof iterable.entries !== "function") {
			return { removed: 0, bytesFreed: 0 };
		}

		const cutoff = Date.now() - maxAgeMs;
		// Collected first: removing entries while iterating the same directory is
		// not safe across implementations.
		const stale: { name: string; size: number }[] = [];
		for await (const [name, handle] of iterable.entries()) {
			if (handle.kind !== "file") continue;
			if (area.prefix && !name.startsWith(area.prefix)) continue;
			const startedAt = area.parseStartedAt(name);
			if (startedAt === null || !Number.isFinite(startedAt)) continue;
			if (startedAt > cutoff) continue;
			let size = 0;
			try {
				size = (await (handle as FileSystemFileHandle).getFile()).size;
			} catch {
				/* size only feeds the report */
			}
			stale.push({ name, size });
		}

		for (const entry of stale) {
			try {
				await dir.removeEntry(entry.name);
				removed++;
				bytesFreed += entry.size;
			} catch {
				/* another tab may hold it open; the next sweep gets it */
			}
		}
	} catch {
		return { removed, bytesFreed };
	}
	return { removed, bytesFreed };
}

/** Reads the leading epoch-ms of names shaped `<prefix><ms>_...` or `<ms>-...`. */
export function parseLeadingTimestamp(
	filename: string,
	prefix = "",
): number | null {
	const rest = prefix ? filename.slice(prefix.length) : filename;
	const match = rest.match(/^(\d{10,})/);
	if (!match) return null;
	const value = Number(match[1]);
	return Number.isFinite(value) ? value : null;
}
