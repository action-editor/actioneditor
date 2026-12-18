/**
 * disk-headroom.ts — Asking whether there is room *before* writing gigabytes.
 *
 * Two things in this app stage large files on disk: splitting a source into
 * parts streams the whole source into OPFS first, and importing media puts the
 * file in IndexedDB. Both shared a failure mode: no preflight and no
 * QuotaExceededError handling, so on a machine with little free disk a 5 GB
 * source failed partway through with a raw browser error, leaving a partial file
 * behind and no explanation the user could act on.
 *
 * `navigator.storage.estimate()` reports the *origin's* quota and usage, not raw
 * free disk, which is exactly the budget these writes draw from — a browser
 * derives that quota from free disk, so it shrinks as the disk fills.
 *
 * The pure planner is separated from the browser call so the arithmetic and the
 * message can be tested without a browser, and so a dry check and a real check
 * cannot disagree.
 */

/** What the browser will let this origin still write. */
export interface DiskHeadroom {
	/** False when the browser cannot tell us — never a reason to block. */
	readonly supported: boolean;
	readonly usage: number;
	readonly quota: number;
	/** `quota - usage`, floored at 0. */
	readonly available: number;
}

/**
 * Slack kept free on top of what an operation needs.
 *
 * Filling the origin's quota to the last byte breaks the app in ways unrelated to
 * the write that did it: autosave, thumbnails and the project record all need
 * room afterwards. 256 MB is enough for those without meaningfully raising the
 * bar for a legitimate split.
 */
export const HEADROOM_SLACK_BYTES = 256 * 1024 * 1024;

export interface HeadroomCheck {
	readonly ok: boolean;
	/** How many bytes short we are (0 when ok). */
	readonly shortfallBytes: number;
	/** Actionable when not ok; empty when ok. */
	readonly message: string;
}

/** Human-sized bytes for a message a user reads once and acts on. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
	if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
	if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
	return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/**
 * Whether an operation needing `requiredBytes` can proceed.
 *
 * An unsupported estimate returns ok. Refusing to work because the browser
 * declined to answer would break the feature on every engine that does not
 * implement the API, and the mid-write error path still catches the real failure —
 * this check exists to turn the common case into a clear message early, not to be
 * the only line of defence.
 */
export function checkHeadroom(input: {
	requiredBytes: number;
	headroom: DiskHeadroom;
	/** What is being attempted, e.g. 're-chunk this source'. */
	operation: string;
	slackBytes?: number;
}): HeadroomCheck {
	const { requiredBytes, headroom, operation } = input;
	if (!headroom.supported) {
		return { ok: true, shortfallBytes: 0, message: "" };
	}
	const slack = input.slackBytes ?? HEADROOM_SLACK_BYTES;
	const needed = requiredBytes + slack;
	if (headroom.available >= needed) {
		return { ok: true, shortfallBytes: 0, message: "" };
	}
	const shortfallBytes = needed - headroom.available;
	return {
		ok: false,
		shortfallBytes,
		// Says what failed, the two numbers that explain why, and the one action
		// that fixes it. A percentage or a bare "quota exceeded" would say neither.
		message:
			`Not enough browser storage to ${operation}. It needs about ` +
			`${formatBytes(needed)} but only ${formatBytes(headroom.available)} is ` +
			`free, so it would stop partway. Free up about ` +
			`${formatBytes(shortfallBytes)} of disk space — or remove unused projects ` +
			`and media from this editor — and try again.`,
	};
}

/** Read the current headroom. Never throws: an unreadable estimate is "unknown". */
export async function readDiskHeadroom(): Promise<DiskHeadroom> {
	const unknown: DiskHeadroom = {
		supported: false,
		usage: 0,
		quota: 0,
		available: 0,
	};
	if (
		typeof navigator === "undefined" ||
		!navigator.storage ||
		typeof navigator.storage.estimate !== "function"
	) {
		return unknown;
	}
	try {
		const estimate = await navigator.storage.estimate();
		const usage = estimate.usage ?? 0;
		const quota = estimate.quota ?? 0;
		// A zero quota means the browser answered without a number to act on.
		if (!quota) return unknown;
		return {
			supported: true,
			usage,
			quota,
			available: Math.max(0, quota - usage),
		};
	} catch {
		return unknown;
	}
}

/**
 * True for the error a browser raises when a write does not fit.
 *
 * Both spellings occur in the wild: IndexedDB rejects with a `DOMException`
 * named `QuotaExceededError`, while some engines surface the legacy numeric code
 * or wrap the message. Matching the name alone would miss those.
 */
export function isQuotaExceeded(error: unknown): boolean {
	if (!error) return false;
	const e = error as { name?: string; code?: number; message?: string };
	if (e.name === "QuotaExceededError") return true;
	if (e.code === 22) return true;
	return /quota.*exceed|exceed.*quota|insufficient storage|disk.?full/i.test(
		e.message ?? "",
	);
}
