/**
 * What the template converter could not take as it stood (ClipNotice in
 * lib/template/converter.ts), said in the editor: every notice in the console,
 * and a toast the first time a clip raises one in this tab, so an autosave or
 * a reload does not raise it again for the same clip.
 */

import type { ClipNotice } from "@/lib/template/converter";
import { useNotificationStore } from "../stores/notification-store";

const told = new Set<string>();

const TITLES: Record<ClipNotice["kind"], string> = {
	"title-without-text": "A title was saved with no text",
	"media-restored": "A file saved as a shape is back",
	"media-own-row": "A clip was saved on a row of its own",
};

/** Long enough to read two sentences; these are not confirmations. */
const NOTICE_TOAST_MS = 12_000;

export function reportClipNotices(notices: readonly ClipNotice[]): void {
	if (notices.length === 0) return;
	const fresh: ClipNotice[] = [];
	for (const notice of notices) {
		console.warn(`[template] ${notice.message}`, { clipId: notice.clipId, kind: notice.kind });
		const key = `${notice.kind}:${notice.clipId}`;
		if (told.has(key)) continue;
		told.add(key);
		fresh.push(notice);
	}
	if (fresh.length === 0) return;
	const [first] = fresh;
	useNotificationStore.getState().addNotification({
		type: "warning",
		title: fresh.length === 1 ? TITLES[first.kind] : `${fresh.length} clips in this template need a look`,
		message:
			fresh.length === 1
				? first.message
				: `${first.message} ${fresh.length - 1} more are listed in the console.`,
		duration: NOTICE_TOAST_MS,
		key: "template-clip-notices",
	});
}
