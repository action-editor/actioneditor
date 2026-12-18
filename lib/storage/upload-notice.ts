/**
 * The line an upload's answer carries when the file was saved somewhere other
 * than the account's usual storage ("Your storage is full — saved to <folder>
 * instead.", "HighLevel upload failed — saved to <folder> instead."), shown
 * as a notice in the editor. Pages without the editor's notices (the
 * recorder, the document editors) show the `notice` the upload returns.
 *
 * Browser only; a no-op on the server. One notice per line in a short window,
 * so a file uploaded in parts says it once.
 */

const RECENT_MS = 30_000;
const recent = new Map<string, number>();

export function showUploadNotice(message: string | null | undefined): void {
	if (!message || typeof window === "undefined") return;
	const now = Date.now();
	const last = recent.get(message);
	if (last !== undefined && now - last < RECENT_MS) return;
	recent.set(message, now);
	void import("@/packages/actioneditor-editor/stores/notification-store")
		.then(({ toast }) => {
			toast.warning(message);
		})
		.catch(() => {});
}
