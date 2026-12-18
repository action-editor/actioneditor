/**
 * Google Drive as core's storage registry lists it (lib/storage/registry.ts;
 * the contract is lib/storage/providers/definition.ts). Server only: the
 * browser-safe half is ./reader.ts.
 */
import { defineStorageProvider } from "@/lib/storage/providers/definition";
import type { ShareCredentials } from "@/lib/storage/providers/types";
import { googleDriveMyFiles } from "./account-my-files";
import { GOOGLE_DRIVE_CALLBACK_PATH, GOOGLE_DRIVE_START_PATH, googleDriveConnect } from "./connect";
import { googleDriveStorage } from "./reader";
import { googleDriveWriter } from "./writer";

/**
 * The server's Drive credential: the API key and the Referer a site-restricted key needs. Null
 * when no key is set, and the reader then falls back to Google's public pages (no-app mode).
 */
export function googleDriveServerCredentials(
	env: Record<string, string | undefined> = process.env,
): NonNullable<ShareCredentials["googleDrive"]> | null {
	const apiKey = env.GOOGLE_DRIVE_API_KEY?.trim();
	if (!apiKey) return null;
	return { apiKey, referer: env.GOOGLE_DRIVE_API_REFERER?.trim() || null };
}

export const googleDriveDefinition = defineStorageProvider({
	id: "google-drive",
	provider: "google_drive",
	label: "Google Drive",
	reader: googleDriveStorage,
	writer: googleDriveWriter,
	connect: googleDriveConnect,
	// Pasted links are read with this install's API key; with no key, from Google's own pages (no-app mode).
	share: { access: "app", appCredentials: () => ({ googleDrive: googleDriveServerCredentials() }) },
	myFiles({ location, creds, url, store }) {
		const token = creds.googleDrive?.accessToken;
		return token ? googleDriveMyFiles({ root: location, url, store, token: () => token }) : undefined;
	},
	ui: { oauth: { startPath: GOOGLE_DRIVE_START_PATH, callbackPath: GOOGLE_DRIVE_CALLBACK_PATH } },
	// A Drive connection (scope drive.file) sees only the files this app made.
	capabilities: { connectionReadsLinks: false, myFilesFolders: "id" },
	listOrder: { connect: 2, writer: 3 },
});
