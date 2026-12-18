/**
 * persistent-device-id.ts — Stable, durable device identifier.
 *
 * Unlike the per-tab `ec_device_id` in sessionStorage (used by clip claiming),
 * this ID is stored in localStorage and persists across tabs, sessions, and
 * browser restarts on the same device. It is used exclusively for syncing
 * per-device AI model preferences to the backend.
 */

const STORAGE_KEY = "ec_persistent_device_id";

let cached: string | null = null;

/**
 * Get (or generate) a stable device identifier persisted in localStorage.
 * Returns a fallback ephemeral ID when storage is unavailable.
 */
export function getPersistentDeviceId(): string {
	if (cached) return cached;
	try {
		const existing = localStorage.getItem(STORAGE_KEY);
		if (existing) {
			cached = existing;
			return existing;
		}
		const id = `pdev_${crypto.randomUUID()}`;
		localStorage.setItem(STORAGE_KEY, id);
		cached = id;
		return id;
	} catch {
		// Fallback for SSR or environments without localStorage.
		cached = `pdev_${Math.random().toString(36).slice(2, 14)}`;
		return cached;
	}
}
