/**
 * Consecutive failures to open the worker page. Reset when a page stays up.
 * The heartbeat reports this so the app can show it on the machine and, after
 * several failures, on the pending job.
 */

/** @type {{ message: string, failures: number, userId: string | null } | null} */
let failure = null;

export function noteChromeOpenFailure(message, userId) {
	const text = String(message ?? "Chrome could not open the worker page")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 300);
	failure = {
		message: text || "Chrome could not open the worker page",
		userId: typeof userId === "string" && userId.trim() ? userId.trim() : null,
		failures: (failure?.failures ?? 0) + 1,
	};
	return failure;
}

export function noteChromeOpenSuccess() {
	failure = null;
}

export function chromeOpenFailure() {
	return failure;
}
