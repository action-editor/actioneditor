import assert from "node:assert/strict";
import { test } from "node:test";
import { connectOffer } from "../lib/storage/connect-offer";

const providers = [
	{ provider: "google_drive", label: "Google Drive", methods: [{ id: "oauth", available: true, startPath: "/api/google-drive/auth/start" }], capabilities: { connectionReadsLinks: false } },
	{ provider: "dropbox", label: "Dropbox", methods: [{ id: "oauth", available: true, startPath: "/api/dropbox/auth/start" }] },
	{ provider: "box_like", label: "Off", methods: [{ id: "oauth", available: false, startPath: "/api/off/auth/start" }] },
	{
		provider: "s3",
		label: "S3",
		methods: [
			{ id: "keys", available: true },
			{ id: "role", available: false },
		],
	},
];

test("connectOffer: a set-up sign-in, keys in Settings, or nothing", () => {
	assert.deepEqual(connectOffer(providers, "dropbox"), {
		kind: "sign_in",
		label: "Dropbox",
		href: "/api/dropbox/auth/start?return_to=%2Fapp%2Fsettings%3Fconnect_tab%3D1",
	});
	assert.equal(connectOffer(providers, "google_drive"), null, "a Drive connection (drive.file) cannot read others' private links");
	assert.deepEqual(connectOffer(providers, "s3"), { kind: "keys", label: "S3", href: "/app/media?settings=storage" });
	assert.equal(connectOffer(providers, "box_like"), null, "sign-in not set up on this site");
	assert.equal(connectOffer(providers, "huggingface"), null, "provider not on this install");
	assert.equal(connectOffer(providers, null), null);
});
