/**
 * A guest's pasted shared links (packages/actioneditor-editor/services/guest-share-links.ts):
 * read by the tab with no server of ours; Dropbox refused with what to
 * do; an S3 folder checked the same way an account's is. Also: a linked file's
 * address counts as expiring, so a clip on a timeline is kept by a copy (D1).
 *
 * Run: npx tsx test/guest-share-links.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

installMemoryIndexedDb();

const requested: string[] = [];
globalThis.fetch = (async (url: string) => {
	requested.push(String(url));
	if (String(url).startsWith("https://open-media.s3.amazonaws.com/?list-type=2")) {
		return new Response(
			`<ListBucketResult><IsTruncated>false</IsTruncated>
			<Contents><Key>clips/a.mp4</Key><Size>10</Size></Contents>
			<Contents><Key>clips/readme.zip</Key><Size>1</Size></Contents></ListBucketResult>`,
			{ status: 200, headers: { "content-type": "application/xml" } },
		);
	}
	if (String(url).startsWith("https://locked.s3.amazonaws.com/")) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	throw new TypeError("Failed to fetch");
}) as typeof fetch;

const guest = () => import("../packages/actioneditor-editor/services/guest-share-links");

test("Dropbox links say what a guest can do instead", async () => {
	const { guestShareReader } = await guest();
	assert.throws(() => guestShareReader("https://www.dropbox.com/scl/fo/a/b?rlkey=k"), /Dropbox sign-in/);
	assert.throws(() => guestShareReader("https://example.com/folder"), /not a Google Drive, Dropbox, S3 or Hugging Face/);
});

test("Drive without the browser key reads Google's own page, which a tab cannot and the desktop app can", async () => {
	const { checkGuestShareLink } = await guest();
	delete process.env.PUBLIC_GOOGLE_DRIVE_API_KEY;
	// No key: no-app mode asks Google's page, never the Drive API. A plain tab is refused by the page (CORS).
	await assert.rejects(checkGuestShareLink("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp"), /desktop app/);
	assert.ok(requested.some((u) => u.startsWith("https://drive.google.com/embeddedfolderview?id=1AbCdEfGhIjKlMnOp")));
	assert.ok(requested.every((u) => !u.includes("googleapis.com")), "the Drive API is not asked without a key");
});

test("an S3 folder is checked in the tab: media kept, the rest skipped with a reason", async () => {
	const { checkGuestShareLink } = await guest();
	const m = await checkGuestShareLink("s3://open-media/clips/");
	assert.equal(m.providerLabel, "S3");
	assert.deepEqual(
		m.files.map((f) => f.name),
		["a.mp4"],
	);
	assert.deepEqual(m.skipped, [{ name: "readme.zip", reason: "not a video, audio, image or document file" }]);
	assert.ok(requested.every((u) => !u.includes("actioneditor.com")), "nothing went to our server");
});

test("a private bucket asks for a connection; a host the tab cannot reach says so", async () => {
	const { checkGuestShareLink } = await guest();
	await assert.rejects(checkGuestShareLink("s3://locked/"), /not open to the public/);
	await assert.rejects(checkGuestShareLink("s3://no-cors-bucket/"), /desktop app/);
});

test("a linked file's address counts as expiring, so a timeline clip is kept by a copy", async () => {
	const { isExpiringLink } = await import("../packages/actioneditor-editor/services/local-media-persist");
	assert.equal(isExpiringLink("https://www.actioneditor.com/api/share-links/file/abc.def"), true);
	assert.equal(isExpiringLink("https://storage.googleapis.com/msgsndr/a.mp4"), false);
});
