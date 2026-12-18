"use client";

/**
 * One page asks for work on behalf of every editor realm in this browser.
 *
 * A hidden session iframe is its own realm, so if each one polled as often as
 * the top window a user with five open templates would send five times the
 * requests. The top window (and, on a worker box, the primary page) is the
 * only one that polls often. When a poll shows a job it has not seen it tells
 * the others over a BroadcastChannel that same-origin realms share. Session
 * realms listen here and poll rarely.
 */

const NUDGE_CHANNEL = "editor-session-mcp-nudge";

/** How often a session realm polls when it missed a nudge. */
export const SESSION_REALM_POLL_MS = 120_000;

type NudgeMessage = { kind: "job"; userId: string };

function channel(): BroadcastChannel | null {
	if (typeof BroadcastChannel === "undefined") return null;
	return new BroadcastChannel(NUDGE_CHANNEL);
}

/** Primary realm: a poll just showed a new job. Tell the other realms. */
export function publishMcpJobNudge(userId: string): void {
	if (!userId) return;
	const bus = channel();
	if (!bus) return;
	bus.postMessage({ kind: "job", userId } satisfies NudgeMessage);
	bus.close();
}

/**
 * Session realm: drain when the primary realm says a job landed.
 * Returns an unsubscribe. No-ops where BroadcastChannel is missing.
 */
export function subscribeMcpJobNudges(
	userId: string,
	onJob: () => void,
): () => void {
	const bus = channel();
	if (!bus) return () => {};
	const onMessage = (ev: MessageEvent<NudgeMessage>) => {
		if (ev.data?.kind === "job" && ev.data.userId === userId) onJob();
	};
	bus.addEventListener("message", onMessage);
	return () => {
		bus.removeEventListener("message", onMessage);
		bus.close();
	};
}
