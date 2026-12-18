/**
 * What to offer when a pasted link needs the person's own connection
 * (a share-links `needs_connection` error). Pure, so the Sources panel can use
 * it in the browser.
 *
 * Given /api/storage/connections' `providers` and the link's provider:
 * - a sign-in this site has set up (Dropbox): that sign-in, in its own tab;
 * - never Google Drive: its connection (scope drive.file) sees only files
 *   this app made, so it cannot read a private link someone pastes;
 * - otherwise keys this site accepts (S3, Hugging Face): Settings, where they
 *   are entered;
 * - nothing set up for that provider: null (the error text already says so).
 *
 * The providers above are examples: the code names none. Which sign-ins and
 * keys exist comes with `providers`, and "cannot read a pasted private link"
 * is the definition's `capabilities.connectionReadsLinks`
 * (lib/storage/providers/definition.ts). A provider that behaves differently
 * sets a capability there; no case is added here.
 */

import { connectTabHref } from "./connect-tab";

export type ConnectOfferProvider = {
	provider: string;
	label: string;
	methods: Array<{ id: string; available: boolean; startPath?: string }>;
	/** From the provider's definition; `connectionReadsLinks: false` means a connection cannot read someone else's private link. */
	capabilities?: { connectionReadsLinks?: boolean };
};

export type ConnectOffer = { kind: "sign_in" | "keys"; label: string; href: string };

/** The editor, with Settings open at Storage. */
export const STORAGE_SETTINGS_PATH = "/app/media?settings=storage";

export function connectOffer(providers: readonly ConnectOfferProvider[], provider: string | null | undefined): ConnectOffer | null {
	if (!provider) return null;
	const p = providers.find((x) => x.provider === provider);
	if (!p || p.capabilities?.connectionReadsLinks === false) return null;
	const oauth = p.methods.find((m) => m.id === "oauth" && m.available && m.startPath);
	if (oauth?.startPath) {
		return {
			kind: "sign_in",
			label: p.label,
			href: connectTabHref(oauth.startPath),
		};
	}
	if (p.methods.some((m) => (m.id === "keys" || m.id === "role") && m.available)) {
		return { kind: "keys", label: p.label, href: STORAGE_SETTINGS_PATH };
	}
	return null;
}
