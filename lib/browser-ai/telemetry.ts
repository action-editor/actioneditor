/**
 * Browser AI telemetry: what loaded, what was evicted, where pressure went,
 * and whether the tab came back from a crash. Batched and posted with
 * `sendBeacon` so a dying page still reports.
 *
 * This is Step 0 of the rollout: the ledger and budget run in observe mode
 * and record the decision they would have taken, and these rows are what
 * moves a device class from observe to soft to enforce.
 */

import type { ModelFamily, PressureLevel } from "./types";

export type TelemetryEventType =
	| "probe"
	| "load"
	| "load-failed"
	| "unload"
	| "evict"
	| "decision"
	| "pressure"
	| "gpu-oom"
	| "device-lost"
	| "unexpected-reload"
	| "held"
	| "staircase";

export interface TelemetryEvent {
	type: TelemetryEventType;
	at: number;
	family?: ModelFamily;
	variant?: string | null;
	bytes?: number;
	durationMs?: number;
	from?: PressureLevel | string;
	to?: PressureLevel | string;
	by?: { family: ModelFamily; reason: string };
	detail?: Record<string, unknown>;
}

export interface TelemetryContext {
	deviceId: string | null;
	/** Random per page load, so one session's rows join up. */
	sessionId: string;
	/** Crowd-prior group key (ram-estimate.ts devicePriorGroup). */
	group: string | null;
}

const ENDPOINT = "/api/browser-ai/telemetry";
const FLUSH_MS = 60_000;
const MAX_BUFFER = 200;

let buffer: TelemetryEvent[] = [];
let context: TelemetryContext = {
	deviceId: null,
	sessionId: randomId(),
	group: null,
};
let timer: ReturnType<typeof setInterval> | null = null;
let pagehideHandler: (() => void) | null = null;
let enabled = true;

function randomId(): string {
	try {
		if (
			typeof crypto !== "undefined" &&
			typeof crypto.randomUUID === "function"
		) {
			return crypto.randomUUID();
		}
	} catch {
		/* fall through */
	}
	return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function setTelemetryContext(patch: Partial<TelemetryContext>): void {
	context = { ...context, ...patch };
}

export function getTelemetryContext(): TelemetryContext {
	return context;
}

export function setTelemetryEnabled(on: boolean): void {
	enabled = on;
}

export function recordBrowserAiEvent(
	event: Omit<TelemetryEvent, "at"> & { at?: number },
): void {
	if (!enabled) return;
	buffer.push({ ...event, at: event.at ?? Date.now() });
	if (buffer.length > MAX_BUFFER)
		buffer = buffer.slice(buffer.length - MAX_BUFFER);
}

/** The buffered events, for the status UI's debug view. */
export function peekTelemetry(): TelemetryEvent[] {
	return buffer.slice();
}

/** Post what is buffered. `final` uses sendBeacon so it survives unload. */
export function flushTelemetry(final = false): void {
	if (typeof window === "undefined" || buffer.length === 0) return;
	const events = buffer;
	buffer = [];
	const body = JSON.stringify({
		deviceId: context.deviceId,
		sessionId: context.sessionId,
		group: context.group,
		userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
		events,
	});
	if (
		final &&
		typeof navigator !== "undefined" &&
		typeof navigator.sendBeacon === "function"
	) {
		try {
			if (
				navigator.sendBeacon(
					ENDPOINT,
					new Blob([body], { type: "application/json" }),
				)
			)
				return;
		} catch {
			/* fall through to fetch */
		}
	}
	fetch(ENDPOINT, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
		credentials: "include",
		keepalive: final,
	}).catch(() => {
		// Keep the events for the next flush rather than lose them, bounded.
		buffer = [...events, ...buffer].slice(-MAX_BUFFER);
	});
}

/** Start the periodic flush. Idempotent; returns a stop function. */
export function startTelemetry(): () => void {
	if (typeof window === "undefined") return () => {};
	if (!timer) {
		timer = setInterval(() => flushTelemetry(false), FLUSH_MS);
		pagehideHandler = () => flushTelemetry(true);
		window.addEventListener("pagehide", pagehideHandler);
	}
	return () => {
		if (timer) clearInterval(timer);
		timer = null;
		if (pagehideHandler)
			window.removeEventListener("pagehide", pagehideHandler);
		pagehideHandler = null;
		flushTelemetry(true);
	};
}
