/**
 * Verifying a link only proves *our server* can read it. The browser has to read
 * it too — to hydrate media for a render — and a host with no CORS headers fails
 * that fetch after passing every check here, which surfaces as a black frame at
 * export. So ingestion takes a real copy server-side and stores that URL.
 *
 * These tests hold the copy in place, along with the two things that make it
 * safe: it never hard-fails an already-verified link, and it only deletes a
 * staging object that belongs to the project being written to.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SPLIT_THRESHOLD_BYTES } from "../lib/bulk-generate/source-parts";
import {
	deriveFilenameFromUrl,
	dropFleetStagingObject,
	dropStagedSupabaseObject,
	isFleetArtifactPath,
	parseSupabaseObjectUrl,
	rechunkAdvice,
} from "../lib/mcp/hosted-import";
import {
	sourceTools,
	uploadBlockedAdvice,
	uploadHostOf,
} from "../lib/mcp/tools/sources";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const addFromUrl = sourceTools.find((t) => t.name === "source_add_from_url");

/** Storage double: records the removes it was asked to make. */
function fakeStorage(opts: { error?: boolean } = {}) {
	const removed: Array<{ bucket: string; paths: string[] }> = [];
	return {
		removed,
		client: {
			storage: {
				from: (bucket: string) => ({
					remove: (paths: string[]) => {
						removed.push({ bucket, paths });
						return Promise.resolve({
							error: opts.error ? { message: "denied" } : null,
						});
					},
				}),
			},
		} as never,
	};
}

test("a project source is stored as a copy we own, not as the user's link", () => {
	const src = read("lib/mcp/tools/sources.ts");
	assert.ok(
		/importMediaLinkServerSide\(\{[\s\S]{0,200}fileUrl: verified\.url/.test(
			src,
		),
		"the *verified, normalized* URL is what gets copied — never the raw share link",
	);
	assert.ok(
		/url: imported\.url,/.test(src),
		"and the copy's URL is what the row points at",
	);
	assert.ok(
		/originalUrl: url,[\s\S]{0,80}normalizedUrl: verified\.url/.test(src),
		"both earlier forms are kept so a human can tell where it came from",
	);
	// The id is what a later parts manifest or delete needs to find the object.
	assert.ok(
		/source: imported\.mediaId \? "ghl" : "url",[\s\S]{0,60}source_id: imported\.mediaId/.test(
			src,
		),
		"a hosted copy is recorded as a real storage object",
	);
});

test("the copy is opt-out, and the description says why you'd regret it", () => {
	const props = addFromUrl?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.ok(props?.hosted, "hosted is declared");
	assert.equal(props.hosted.default, true, "the schema says the copy is the default");
	assert.match(
		String(props.hosted.description),
		/black frame/i,
		"the cost of passing false is stated, not left as a shrug",
	);
	assert.match(String(addFromUrl?.description), /Our servers never open another site, on any plan/, "and the description says whose computer makes the copy");
	const out = addFromUrl?.outputSchema?.properties as Record<string, unknown>;
	assert.ok(out?.hosted, "the caller can tell which URL it got");
	assert.ok(out?.warning, "and is told when the copy fell through");
});

test("a failed copy keeps the source, with the caveat attached", () => {
	const src = read("lib/mcp/hosted-import.ts");
	assert.ok(
		/catch \(e\) \{[\s\S]{0,200}url: fileUrl,\s*hosted: false,\s*warning:/.test(
			src,
		),
		"an import failure degrades to the verified URL rather than throwing",
	);
	assert.match(
		src,
		/cross-origin reads, rendering will fail later/,
		"and the warning names the failure the user will otherwise hit",
	);
	// A URL already on our CDN is not copied to itself.
	assert.ok(
		/isGhlUrl\(fileUrl\)\) \{[\s\S]{0,120}Already a permanent storage URL/.test(
			src,
		),
		"an already-permanent URL is left alone",
	);
});

test("a big single file points the caller at the split", () => {
	assert.equal(rechunkAdvice(null), null);
	assert.equal(rechunkAdvice(SPLIT_THRESHOLD_BYTES), null);
	const advice = rechunkAdvice(SPLIT_THRESHOLD_BYTES * 4);
	assert.ok(advice);
	assert.match(String(advice), /source_rechunk/);

	const src = read("lib/mcp/tools/sources.ts");
	// The manifest is keyed on (provider, fileId), the same pair the upload-link
	// path writes — so the step is only offered when we hold that id.
	assert.ok(
		/if \(rechunk && imported\.mediaId\) \{[\s\S]{0,300}provider: "HighLevel",\s*fileId: imported\.mediaId/.test(
			src,
		),
		"the follow-up names the object the manifest will be keyed under",
	);
});

test("the presigned PUT is staging, and staging gets cleaned up", async () => {
	const src = read("lib/mcp/tools/sources.ts");
	assert.ok(
		/if \(imported\.hosted && imported\.url !== verified\.url\) \{[\s\S]{0,200}dropStagedSupabaseObject/.test(
			src,
		),
		"the staging object is dropped only once the permanent copy exists",
	);
	// source_upload_url no longer stages in Supabase: it hands out a My Files
	// address (HighLevel through our relay, or the person's own folder).
	const uploadTool = sourceTools.find((t) => t.name === "source_upload_url");
	assert.doesNotMatch(String(uploadTool?.description), /staging|presigned/);
	assert.match(String(uploadTool?.description), /into My Files/);
	const tools = read("lib/mcp/tools/sources.ts");
	const handler = tools.slice(tools.indexOf('name: "source_upload_url"'), tools.indexOf('name: "source_select_for_pipeline"'));
	assert.doesNotMatch(handler, /supabaseBucket|signUpload|POST_MEDIA/, "never this install's Supabase");
	assert.match(handler, /offerAccountUpload\(/);

	// A sandbox that cannot reach the upload host is told which host to allow.
	const host = uploadHostOf(
		"https://api.actioneditor.com/storage/v1/object/upload/sign/post-media/o/p/a.mp4?token=t",
	);
	assert.equal(host, "api.actioneditor.com");
	assert.equal(uploadHostOf("not a url"), "");
	const advice = uploadBlockedAdvice(host);
	assert.match(advice, /add api\.actioneditor\.com to the additional allowed/);
	assert.match(advice, /account_upload_link/);
	// The upload is a PUT or a POST (a form, this site's relay), so the advice names neither.
	assert.doesNotMatch(advice, /\bPUT\b/);
	assert.match(advice, /^If the upload fails before reaching api\.actioneditor\.com/);
	assert.match(uploadBlockedAdvice(""), /the host in uploadUrl/);
	assert.match(
		String(
			sourceTools.find((t) => t.name === "source_upload_url")?.description,
		),
		/ifBlocked/,
		"the upload tool points at the advice",
	);

	const s = fakeStorage();
	assert.equal(
		await dropStagedSupabaseObject({
			supabase: s.client,
			url: "https://abc.supabase.co/storage/v1/object/public/post-media/owner-1/proj-1/posts/videos/a.mp4",
			projectId: "proj-1",
		}),
		true,
	);
	assert.deepEqual(s.removed, [
		{ bucket: "post-media", paths: ["owner-1/proj-1/posts/videos/a.mp4"] },
	]);
});

test("nothing outside the project's own staging path can be deleted", async () => {
	const cases: Array<[string, string, string]> = [
		[
			"another project's object, even under the same owner",
			"https://abc.supabase.co/storage/v1/object/public/post-media/owner-1/proj-2/posts/videos/a.mp4",
			"proj-1",
		],
		[
			"a bucket that isn't upload staging",
			"https://abc.supabase.co/storage/v1/object/public/avatars/owner-1/proj-1/posts/videos/a.mp4",
			"proj-1",
		],
		[
			"a path outside the posts layout",
			"https://abc.supabase.co/storage/v1/object/public/post-media/owner-1/proj-1/other/a.mp4",
			"proj-1",
		],
		[
			"a URL that isn't Supabase storage at all",
			"https://cdn.example.com/a.mp4",
			"proj-1",
		],
	];
	for (const [why, url, projectId] of cases) {
		const s = fakeStorage();
		assert.equal(
			await dropStagedSupabaseObject({ supabase: s.client, url, projectId }),
			false,
			why,
		);
		assert.deepEqual(s.removed, [], why);
	}

	// A storage error is a false, not a throw — the source row is already good.
	const failing = fakeStorage({ error: true });
	assert.equal(
		await dropStagedSupabaseObject({
			supabase: failing.client,
			url: "https://abc.supabase.co/storage/v1/object/public/post-media/o/proj-1/posts/videos/a.mp4",
			projectId: "proj-1",
		}),
		false,
	);
});

test("both signed and public storage URLs are recognized", () => {
	assert.deepEqual(
		parseSupabaseObjectUrl(
			"https://abc.supabase.co/storage/v1/object/sign/post-media-private/o/p/posts/videos/a%20b.mp4?token=x",
		),
		{ bucket: "post-media-private", path: "o/p/posts/videos/a b.mp4" },
	);
	assert.equal(parseSupabaseObjectUrl("not a url"), null);
	assert.equal(
		parseSupabaseObjectUrl("https://abc.supabase.co/rest/v1/foo"),
		null,
	);
});

test("a filename is derived from the URL, or invented rather than left blank", () => {
	assert.equal(
		deriveFilenameFromUrl("https://x.test/a/b/clip.mov"),
		"clip.mov",
	);
	assert.equal(
		deriveFilenameFromUrl("https://x.test/a/b/my%20clip.mp4"),
		"my clip.mp4",
	);
	assert.equal(deriveFilenameFromUrl("https://x.test/a/b/clip"), "clip.mp4");
	assert.match(deriveFilenameFromUrl("https://x.test/"), /^import-\d+\.mp4$/);
	assert.match(deriveFilenameFromUrl("::::"), /^import-\d+\.mp4$/);
});

test("filesafe.space is a HighLevel CDN URL, and Google is not", async () => {
	const { isGhlUrl, requireGhlCdnUrl } = await import("../lib/storage/urls");
	assert.equal(
		isGhlUrl(
			"https://assets.cdn.filesafe.space/testSharedLocation01/media/abc.mp4",
		),
		true,
	);
	assert.equal(isGhlUrl("https://filesafe.space/foo"), true);
	assert.equal(
		isGhlUrl("https://services.leadconnectorhq.com/medias/x"),
		true,
	);
	assert.equal(
		isGhlUrl(
			"https://drive.usercontent.google.com/download?id=1abc&export=download",
		),
		false,
	);
	assert.equal(
		isGhlUrl(
			"https://docs.google.com/document/d/1abc/export?format=pdf",
		),
		false,
	);
	assert.throws(
		() =>
			requireGhlCdnUrl(
				"https://drive.google.com/uc?export=download&id=1abc",
				"Campaign media URL import",
			),
		/not return a CDN URL/,
	);
	assert.equal(
		requireGhlCdnUrl(
			"https://assets.cdn.filesafe.space/testSharedLocation01/media/abc.mp4",
			"Campaign media URL import",
		),
		"https://assets.cdn.filesafe.space/testSharedLocation01/media/abc.mp4",
	);
});

test("campaign copy from a URL refuses a bookmark URL from HighLevel", () => {
	const copy = read("integrations/highlevel/url-copy.ts");
	assert.match(
		copy,
		/export async function uploadToCampaignFolderByUrl\([\s\S]{0,700}\(deps\.uploadToCampaignFolder \?\? uploadToCampaignFolder\)\(\{/,
		"a URL is read and its bytes uploaded, never handed to HighLevel to import",
	);
	const src = read("integrations/highlevel/shared-storage.ts");
	assert.match(
		src,
		/requireHighLevelCopy\(\{ url: fileUrl, mediaId \}, "Campaign media upload"/,
		"byte uploads are held to the CDN check, and a bookmark entry is deleted",
	);
});

test("fleet staging deletes only this user's fleet/{userId}/ object", async () => {
	assert.equal(
		isFleetArtifactPath("user-1", "fleet/user-1/job-1.mp4"),
		true,
	);
	assert.equal(isFleetArtifactPath("user-1", "fleet/user-1"), false);
	assert.equal(isFleetArtifactPath("user-1", "fleet/user-2/job-1.mp4"), false);
	assert.equal(
		isFleetArtifactPath("user-1", "owner-1/proj-1/posts/videos/a.mp4"),
		false,
	);

	const s = fakeStorage();
	assert.equal(
		await dropFleetStagingObject({
			supabase: s.client,
			url: "https://abc.supabase.co/storage/v1/object/public/post-media/fleet/user-1/job-1.mp4",
			userId: "user-1",
		}),
		true,
	);
	assert.deepEqual(s.removed, [
		{ bucket: "post-media", paths: ["fleet/user-1/job-1.mp4"] },
	]);

	const other = fakeStorage();
	assert.equal(
		await dropFleetStagingObject({
			supabase: other.client,
			url: "https://abc.supabase.co/storage/v1/object/public/post-media/fleet/user-2/job-1.mp4",
			userId: "user-1",
		}),
		false,
	);
	assert.deepEqual(other.removed, []);
});

test("an agent's upload is recorded from the relay's receipt or the store's confirmation, never its word", () => {
	const src = read("lib/mcp/tools/sources.ts");
	const fn = src.slice(src.indexOf("async function addUploadedToMyFiles("), src.indexOf("async function addDocumentSourceFromUrl("));
	// The receipt is the relay's signature, and only for the caller's own account.
	assert.match(fn, /readGhlUploadReceipt\(opts\.receipt\);\s*if \(!r \|\| r\.userId !== ctx\.userId\)/);
	assert.match(fn, /ghlMediaId: r\.mediaId/);
	assert.match(fn, /confirmAccountUpload\(ctx\.userId, opts\.uploadRef/);
	// A document already in My Files is registered where it is, not copied again.
	assert.match(fn, /addDocumentSourceFromUrl\(ctx, \{[^}]*kept \}\)/);
	assert.match(src, /upload: kept\s*\? async \(\) =>/);
	// The relay address is absolute (an agent has no page to resolve it against) and names the file.
	const tool = src.slice(src.indexOf('name: "source_upload_url"'), src.indexOf('name: "source_select_for_pipeline"'));
	assert.match(tool, /requireAppOrigin\(\{\}, "Upload addresses"\)\}\$\{offer\.upload_url\}&\$\{query\}/);
	assert.match(tool, /source_add_from_url with receipt/);
});
