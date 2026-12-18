"use client";

/**
 * use-mcp-relay-activity.ts — React binding for the MCP relay's live activity.
 *
 * Lets UI (e.g. the Generate section) react to browser-runtime jobs running in
 * this tab — mainly to warn the user to keep the tab open/foregrounded while a
 * remote MCP render is in progress (locking a phone or switching apps suspends
 * the render).
 */

import { useSyncExternalStore } from "react";
import {
	getMcpCurrentJob,
	getMcpPendingCount,
	getMcpRelayActiveCount,
	type McpCurrentJob,
	subscribeMcpCurrentJob,
	subscribeMcpPending,
	subscribeMcpRelayActivity,
} from "./mcp-relay-client";

export type { McpCurrentJob } from "./mcp-relay-client";
import {
	getMcpAvailability,
	type McpAvailability,
	subscribeMcpAvailability,
} from "./mcp-relay-availability";

/** Number of relay jobs currently running locally in this tab (live). */
export function useMcpRelayActiveCount(): number {
	return useSyncExternalStore(
		subscribeMcpRelayActivity,
		getMcpRelayActiveCount,
		() => 0, // server snapshot: never active during SSR
	);
}

/** Convenience: true while at least one relay job is running in this tab. */
export function useMcpRelayActive(): boolean {
	return useMcpRelayActiveCount() > 0;
}

/** The user's per-device availability for automated work (live). */
export function useMcpAvailability(): McpAvailability {
	return useSyncExternalStore(
		subscribeMcpAvailability,
		getMcpAvailability,
		() => "available" as const, // server snapshot: assume available during SSR
	);
}

/** The relay job currently running in this tab (null when idle). */
export function useMcpCurrentJob(): McpCurrentJob | null {
	return useSyncExternalStore(
		subscribeMcpCurrentJob,
		getMcpCurrentJob,
		() => null,
	);
}

/** Number of jobs waiting to run (from the last drain fetch). */
export function useMcpPendingCount(): number {
	return useSyncExternalStore(subscribeMcpPending, getMcpPendingCount, () => 0);
}
