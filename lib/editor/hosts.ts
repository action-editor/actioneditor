/**
 * The editor hosts this app installs (packages/editor-host). Each wraps what
 * the code did before the host existed, so installing one changes nothing a
 * person sees.
 */

import { ACCOUNT_EDITOR_HOST, type EditorHost } from "@/packages/editor-host";

export { ACCOUNT_EDITOR_HOST };

/** A guest on the site: no account and no plan; work stays in this browser. */
export function guestEditorHost(): EditorHost {
	return Object.freeze({
		kind: "guest",
		billing: Object.freeze({ hasPlan: false }),
		telemetry: Object.freeze({ guestEvents: true }),
		storage: Object.freeze({ account: false }),
		libraries: Object.freeze({ account: false }),
		compute: Object.freeze({ cloud: false }),
		identity: Object.freeze({ promptForAccount: true }),
		director: Object.freeze({ accountTools: false }),
		sync: Object.freeze({ account: false }),
		// The live site's guest editor can be open in the desktop app's window too.
		machine: Object.freeze({ languageModel: true, captions: true }),
		// A guest still reads the site's courses and boards.
		site: Object.freeze({ api: true }),
	});
}

/**
 * The desktop app's bundled offline copy (`PUBLIC_DESKTOP=1`). Today it
 * answers like a guest with no server to report to, and hands models and
 * captions to the app's own programs. It is its own host so that it can say
 * yes to some groups and no to others once it can sign in to a site
 * without changing the guest's
 * answers.
 */
export function desktopEditorHost(): EditorHost {
	return Object.freeze({
		kind: "desktop",
		billing: Object.freeze({ hasPlan: false }),
		telemetry: Object.freeze({ guestEvents: false }),
		storage: Object.freeze({ account: false }),
		libraries: Object.freeze({ account: false }),
		compute: Object.freeze({ cloud: false }),
		identity: Object.freeze({ promptForAccount: true }),
		director: Object.freeze({ accountTools: false }),
		sync: Object.freeze({ account: false }),
		machine: Object.freeze({ languageModel: true, captions: true }),
		// The app's own server has no /api: Tours is the training it holds itself.
		site: Object.freeze({ api: false }),
	});
}
