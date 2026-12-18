/**
 * device-activity.ts — Tab-global "what is this device currently doing".
 *
 * A tiny pub/sub holding a single human-readable activity label (e.g.
 * "Rendering a video", "Transcribing") for the current tab/device. Feature code
 * (clip generation, video template generation, transcription, …) calls
 * `reportDeviceActivity()` as work starts/stops, and the page's presence
 * (use-page-presence.ts) subscribes so it can post the label to /api/presence
 * when it changes, not just on the periodic heartbeat.
 *
 * `null` means idle. Kept separate from use-page-presence.ts so shared
 * components (e.g. the TranscribeButton) can report activity without importing a
 * page-scoped module.
 */

type ActivityListener = (activity: string | null) => void;

let current: string | null = null;
const listeners = new Set<ActivityListener>();

/** The current activity label for this device, or null when idle. */
export function getDeviceActivity(): string | null {
	return current;
}

/**
 * Set (or clear, with null) what this device is currently doing. No-ops if the
 * value is unchanged so subscribers only fire on real transitions.
 */
export function reportDeviceActivity(activity: string | null): void {
	const next = activity && activity.trim() ? activity : null;
	if (next === current) return;
	current = next;
	for (const listener of listeners) {
		try {
			listener(next);
		} catch {
			// ignore a misbehaving subscriber
		}
	}
}

/** Subscribe to activity changes. Returns an unsubscribe function. */
export function subscribeDeviceActivity(listener: ActivityListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
