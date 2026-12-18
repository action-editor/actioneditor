"use client";

/**
 * mcp-relay-availability.ts — Per-tab "Available / Busy" mode for automated work.
 *
 * The MCP relay (mcp-relay-client.ts) can "take over" this browser tab to run
 * incoming automated work (remote MCP tools + queued generation) serially. This
 * tiny pub/sub lets the user gate that: while set to "busy", the relay defers
 * light/interactive jobs (keeping them alive) instead of claiming them, so the
 * user's manual editing is never interrupted. Render jobs are not held — they
 * stay pending so the cloud worker can claim them. Flipping back to "available"
 * resumes the interactive queue.
 *
 * State is intentionally per-device (persisted to localStorage). Presence
 * reports it (`capabilities.busy`, use-page-presence.ts), so the relay
 * tells a caller why a render waits and the box scheduler does not hold one
 * back for a Busy tab (lib/mcp/page-runner.ts). A `storage` listener
 * keeps every tab on the device in agreement, so toggling in one tab pauses the
 * relay everywhere it runs on this machine.
 */

export type McpAvailability = "available" | "busy";

const STORAGE_KEY = "mcp:availability";

let availability: McpAvailability = "available";
let initialized = false;
const listeners = new Set<(v: McpAvailability) => void>();

function normalize(raw: string | null | undefined): McpAvailability {
	return raw === "busy" ? "busy" : "available";
}

function emit(): void {
	for (const listener of listeners) {
		try {
			listener(availability);
		} catch {
			// ignore a misbehaving subscriber
		}
	}
}

function ensureInit(): void {
	if (initialized || typeof window === "undefined") return;
	initialized = true;
	try {
		availability = normalize(window.localStorage.getItem(STORAGE_KEY));
	} catch {
		availability = "available";
	}
	// Cross-tab sync: adopt changes another tab on this device made.
	window.addEventListener("storage", (e) => {
		if (e.key !== STORAGE_KEY) return;
		const next = normalize(e.newValue);
		if (next === availability) return;
		availability = next;
		emit();
	});
}

/** Current availability for this device. Defaults to "available". */
export function getMcpAvailability(): McpAvailability {
	ensureInit();
	return availability;
}

/** Set availability and persist it (broadcast to this + other tabs). */
export function setMcpAvailability(next: McpAvailability): void {
	ensureInit();
	const value = normalize(next);
	if (value === availability) return;
	availability = value;
	try {
		window.localStorage.setItem(STORAGE_KEY, value);
	} catch {
		// ignore persistence failure (private mode / disabled storage)
	}
	emit();
}

/** Subscribe to availability changes. Returns an unsubscribe fn. */
export function subscribeMcpAvailability(
	listener: (v: McpAvailability) => void,
): () => void {
	ensureInit();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
