/**
 * "Are you sure?" asked in the page, in place of `window.confirm`.
 *
 * The browser's own confirm, alert and prompt do not work everywhere the
 * editor runs: a Claude artifact's frame has them blocked, so `confirm`
 * answered "no" at once and nothing could be deleted there
 * (test/web-confirm.test.ts keeps them out of the editor).
 *
 * One question at a time, over any open dialog. Cancel has the focus, and
 * Escape is Cancel. Where nobody can see the page (a machine's tab, a hidden
 * editor session) the answer is no, as an unattended browser dialog's is.
 */
import { askInPage } from "@/lib/desktop/page-dialog";
import { libraryTextText } from "@/lib/i18n/page-text";

/** What the button that agrees says: "ok" for a message that itself names OK and Cancel. */
export type ConfirmAction = "ok" | "delete" | "remove" | "disconnect" | "replace";

type PageFlags = { __isSaladWorker?: boolean; __editorRealmRole?: string; __askRemotePerson?: boolean };

/** True where no person is in front of the page to answer. */
export function nobodyToAnswer(page: PageFlags | undefined): boolean {
	return !page || page.__isSaladWorker === true || page.__askRemotePerson === true || page.__editorRealmRole === "session";
}

let asking: Promise<unknown> = Promise.resolve();

/** `detail` is what somebody has to know to answer, under the question itself. */
export function askConfirm(message: string, action: ConfirmAction = "ok", detail = ""): Promise<boolean> {
	if (nobodyToAnswer(typeof window === "undefined" ? undefined : (window as unknown as PageFlags))) {
		console.info(`[confirm] nobody to answer it here, taken as no: ${message}`);
		return Promise.resolve(false);
	}
	const turn = asking.then(() =>
		askInPage({ message, detail, buttons: [libraryTextText("confirm.cancel"), libraryTextText(`confirm.${action}`)] }),
	);
	asking = turn.catch(() => undefined);
	return turn;
}
