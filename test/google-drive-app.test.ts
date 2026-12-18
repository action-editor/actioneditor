import assert from "node:assert/strict";
import { test } from "node:test";
import { googleDriveApp } from "../integrations/google-drive/connect";

test("googleDriveApp: Drive's own client, else the Google sign-in client, never a mixed pair", () => {
	const drive = { GOOGLE_DRIVE_CLIENT_ID: "drive-id", GOOGLE_DRIVE_CLIENT_SECRET: "drive-secret" };
	const signIn = { GOOGLE_SIGN_IN_CLIENT_ID: "sign-id", GOOGLE_SIGN_IN_CLIENT_SECRET: "sign-secret" };
	assert.deepEqual(googleDriveApp({ ...drive, ...signIn }), { clientId: "drive-id", secret: "drive-secret" });
	assert.deepEqual(googleDriveApp(signIn), { clientId: "sign-id", secret: "sign-secret" });
	assert.deepEqual(googleDriveApp({ GOOGLE_DRIVE_CLIENT_ID: "drive-id", ...signIn }), { clientId: "sign-id", secret: "sign-secret" });
	assert.equal(googleDriveApp({ GOOGLE_SIGN_IN_CLIENT_ID: "sign-id" }), null);
	assert.equal(googleDriveApp({ GOOGLE_DRIVE_CLIENT_ID: " ", GOOGLE_DRIVE_CLIENT_SECRET: "x" }), null);
	assert.equal(googleDriveApp({}), null);
});
