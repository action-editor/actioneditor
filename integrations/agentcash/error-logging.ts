import type { RouterPlugin } from "@agentcash/router";

/**
 * What the AgentCash router should and should not shout about.
 *
 * Client-side failures are this API's normal weather. The paid routes are
 * advertised in /openapi.json and /.well-known/x402, so they take a steady stream
 * of unpaid, empty-bodied probes — around 20 a minute in production, each of which
 * used to print `[agentcash] 400 Validation failed` at error level. That is ~29k
 * error lines a day, and it is what hid the 500s that mattered: an SSR crash took
 * `/worker` down for a week inside that noise.
 *
 * So 4xx is counted and summarized, and 5xx is left alone — the router's own
 * logRouterFailure already prints those with route, requestId, wallet and stack,
 * which the one-line version here only obscured. A failure after a settled
 * payment is always logged at error level whatever its status: the caller has been
 * charged, which is the one case that needs a human.
 */
export const CLIENT_ERROR_SUMMARY_MS = 60_000;

export function createLoggingPlugin(
	now: () => number = Date.now,
): RouterPlugin {
	let clientErrorCount = 0;
	let windowStart = 0;

	function noteClientError(error: {
		status: number;
		message: string;
		route?: string;
	}): void {
		const latest = `${error.route ?? "unknown"} ${error.status} ${error.message}`;
		clientErrorCount++;
		const at = now();
		// One line the first time, so a quiet log never implies no traffic. Serverless
		// instances are short-lived, which caps this at about one line per instance.
		if (!windowStart) {
			windowStart = at;
			console.log(
				`[agentcash] client error: ${latest} — further 4xx summarized every ${CLIENT_ERROR_SUMMARY_MS / 1000}s`,
			);
			return;
		}
		if (at - windowStart < CLIENT_ERROR_SUMMARY_MS) return;
		console.log(
			`[agentcash] ${clientErrorCount} client errors (4xx) in ${Math.round(
				(at - windowStart) / 1000,
			)}s, latest ${latest}`,
		);
		windowStart = at;
		clientErrorCount = 0;
	}

	return {
		onAlert(_ctx, alert) {
			(alert.level === "error" ? console.error : console.warn)(
				`[agentcash:${alert.route}] ${alert.message}`,
				alert.meta ?? "",
			);
		},
		onError(_ctx, error) {
			if (error.settled) {
				console.error(
					`[agentcash] ${error.route ?? "unknown"} ${error.status} ${error.message} after a settled payment — the caller was charged`,
					{ requestId: error.requestId, wallet: error.verifiedWallet },
				);
				return;
			}
			if (error.status >= 500) return;
			noteClientError(error);
		},
	};
}
