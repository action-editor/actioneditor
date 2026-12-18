/**
 * Dropbox as core's storage registry lists it (lib/storage/registry.ts; the
 * contract is lib/storage/providers/definition.ts). Server only: the
 * browser-safe half is ./reader.ts.
 */
import { defineStorageProvider } from "@/lib/storage/providers/definition";
import { dropboxMyFiles } from "./account-my-files";
import { DROPBOX_CALLBACK_PATH, DROPBOX_START_PATH, dropboxConnect } from "./connect";
import { dropboxStorage } from "./reader";
import { dropboxWriter } from "./writer";

export const dropboxDefinition = defineStorageProvider({
	id: "dropbox",
	provider: "dropbox",
	label: "Dropbox",
	reader: dropboxStorage,
	writer: dropboxWriter,
	connect: dropboxConnect,
	// Dropbox's API reads a shared link only with a token, and the token is the person's own sign-in.
	share: { access: "connection" },
	myFiles({ location, creds, url, store }) {
		if (!creds.dropbox) return undefined;
		const token = creds.dropbox.token;
		return dropboxMyFiles({ root: location, url, store, token: () => token });
	},
	ui: { oauth: { startPath: DROPBOX_START_PATH, callbackPath: DROPBOX_CALLBACK_PATH } },
	capabilities: { connectionReadsLinks: true, myFilesFolders: "path" },
	listOrder: { connect: 1, writer: 2 },
});
