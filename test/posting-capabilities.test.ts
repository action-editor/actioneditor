/**
 * Core reads what a publisher declares, never its id (lib/posting/types.ts).
 * For HighLevel and Upload-Post each declared answer is compared with what the
 * literal-id code it replaced gave, written out here as it was.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { highLevelPublisher } from "../integrations/highlevel";
import { uploadPostPublisher } from "../integrations/upload-post";
import { type PostingAccountRow, postingAbility, toListedAccounts, toPostingAccount } from "../lib/posting/accounts";
import { allPublisherConnects, publisherConnect } from "../lib/posting/connections";
import { HOSTED_POSTING_ENDED_MESSAGE, hostedPostingEnabled } from "../lib/posting/hosted";
import { ALL_PUBLISHERS, describePublishers, knownPublisher, publisherFor, publisherLabel, summarizePostPayload } from "../lib/posting/publishers";
import { LEGACY_DEFAULT_PUBLISHER, type Publisher, publisherIdOf, publisherSchedules } from "../lib/posting/types";
import { postSummaryOf, toPlannerPost } from "../lib/posting/planner-targets";

process.env.GHL_SHARED_SECRET ||= "test-secret-for-connect-links";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const ENVS: Array<Record<string, string | undefined>> = [{}, { HIGHLEVEL_HOSTED_POSTING: "1" }, { HIGHLEVEL_HOSTED_POSTING: "0" }];

test("a row with no publisher is the legacy default, by name", () => {
	assert.equal(LEGACY_DEFAULT_PUBLISHER, "highlevel", "the database default of the publisher columns");
	for (const empty of [null, undefined, ""]) {
		assert.equal(publisherIdOf(empty), "highlevel");
		assert.equal(publisherFor(empty, {}), highLevelPublisher);
		assert.equal(knownPublisher(empty), highLevelPublisher);
	}
	assert.equal(publisherIdOf("upload-post"), "upload-post");
	assert.equal(publisherFor("upload-post", {}), uploadPostPublisher);
	assert.equal(toPostingAccount({ id: "r", publisher: null } as PostingAccountRow).publisher, "highlevel");
	assert.equal(toPostingAccount({ id: "r", publisher: "upload-post" } as PostingAccountRow).publisher, "upload-post");
	// Still a row's own publisher when SOCIAL_PUBLISHERS leaves it out: never posted another way.
	assert.equal(publisherFor(null, { SOCIAL_PUBLISHERS: "upload-post" }), null);
});

test("the hosted gate is the publisher's declaration and gives what the id check gave", () => {
	assert.ok(highLevelPublisher.hosted, "HighLevel declares a shared workspace");
	assert.equal(uploadPostPublisher.hosted, undefined, "Upload-Post has none");
	for (const env of ENVS) {
		assert.equal(highLevelPublisher.hosted?.enabled(env), hostedPostingEnabled(env));
		for (const p of [highLevelPublisher, uploadPostPublisher]) {
			for (const hosting of ["hosted", "own"] as const) {
				for (const platform of ["youtube", "x", "instagram"]) {
					for (const needsReconnect of [false, true]) {
						const got = postingAbility({ publisher: p.id, platform, hosting, needsReconnect }, { env });
						// The gate as it was written: `publisher.id === "highlevel" && hosting === "hosted" && !hostedPostingEnabled(env)`.
						const gated = p.id === "highlevel" && hosting === "hosted" && !hostedPostingEnabled(env);
						const supported = p.id === "highlevel" ? platform !== "x" : true;
						const expected = !supported
							? `${p.label} cannot post to this platform.`
							: needsReconnect
								? `${p.label} no longer lists this account. Connect it again in Settings → Keys.`
								: gated
									? HOSTED_POSTING_ENDED_MESSAGE
									: null;
						assert.equal(got.reason, expected, `${p.id} ${hosting} ${platform} ${JSON.stringify(env)}`);
						assert.equal(got.canPost, expected === null);
						assert.equal(got.source, p.label);
						assert.equal(got.canSchedule, true, "both schedule, as before");
					}
				}
			}
		}
	}
	// A publisher that is not HighLevel but declares a hosted workspace is gated the same way: no id is read.
	const other: Publisher = { ...uploadPostPublisher, id: "other", label: "Other", hosted: { enabled: () => false, endedMessage: "Ended." } };
	assert.equal(postingAbility({ publisher: "other", platform: "x", hosting: "hosted", needsReconnect: false }, { env: {}, publishers: [other] }).reason, "Ended.");
	assert.equal(postingAbility({ publisher: "other", platform: "x", hosting: "own", needsReconnect: false }, { env: {}, publishers: [other] }).canPost, true);
});

test("the account id is mirrored to the legacy column for the publisher that declares it", () => {
	assert.equal(highLevelPublisher.legacyAccountIdColumn, true);
	assert.equal(uploadPostPublisher.legacyAccountIdColumn, undefined);
	for (const p of ALL_PUBLISHERS) {
		assert.equal(!!knownPublisher(p.id)?.legacyAccountIdColumn, p.id === "highlevel", p.id);
	}
});

test("labels and post summaries come from the publishers and match the old map and parser", () => {
	// The old map: { highlevel: "HighLevel", "upload-post": "Upload-Post" }, an unknown id as itself.
	assert.equal(publisherLabel("highlevel"), "HighLevel");
	assert.equal(publisherLabel("upload-post"), "Upload-Post");
	assert.equal(publisherLabel("someone-else"), "someone-else");
	const base = {
		id: "r1",
		location_id: "default",
		scheduled_for: null,
		status: "succeeded" as const,
		attempts: 1,
		last_error: null,
		ghl_post_id: "job",
		source: "composer",
		created_at: "2026-12-01T00:00:00Z",
		platform: "x",
		account_label: "Brand",
		post_url: null,
	};
	const payloads: unknown[] = [
		{ summary: "from HighLevel", accountIds: ["a"] },
		{ endpoint: "/upload", fields: [["title", "T"], ["description", "D"]] },
		{ fields: [["title", "Only title"]] },
		{ fields: [["user", "brand"]] },
		{ fields: "not a list" },
		{ summary: "wins", fields: [["description", "loses"]] },
		{},
		null,
		"text",
	];
	// The old parser, as it was in lib/posting/planner-targets.ts.
	const old = (payload: unknown): string => {
		if (!payload || typeof payload !== "object") return "";
		const p = payload as Record<string, unknown>;
		if (typeof p.summary === "string") return p.summary;
		const fields = Array.isArray(p.fields) ? (p.fields as unknown[]) : [];
		const pick = (name: string) => {
			const hit = fields.find((f) => Array.isArray(f) && f[0] === name) as [string, unknown] | undefined;
			return typeof hit?.[1] === "string" ? hit[1] : "";
		};
		return pick("description") || pick("title");
	};
	for (const payload of payloads) {
		assert.equal(postSummaryOf(payload), old(payload), JSON.stringify(payload));
		assert.equal(summarizePostPayload(payload), old(payload));
		for (const publisher of ["highlevel", "upload-post"]) {
			// Each publisher stores only its own shape, so naming it changes nothing for its own payloads.
			const own = publisher === "highlevel" ? !(payload as { fields?: unknown } | null)?.fields : true;
			if (own) assert.equal(toPlannerPost({ ...base, publisher, payload }).summary, old(payload), `${publisher} ${JSON.stringify(payload)}`);
		}
	}
	assert.equal(toPlannerPost({ ...base, publisher: "highlevel", payload: {} }).source, "HighLevel");
	assert.equal(toPlannerPost({ ...base, publisher: "upload-post", payload: {} }).source, "Upload-Post");
	assert.equal(toPlannerPost({ ...base, publisher: "gone", payload: {} }).source, "gone");
});

test("every publisher's connect is listed from what it declares, HighLevel's sign-in included", () => {
	const connects = allPublisherConnects();
	assert.deepEqual(connects.map((c) => c.publisher), ALL_PUBLISHERS.filter((p) => p.connect).map((p) => p.id));
	assert.ok(connects.some((c) => c.publisher === "highlevel"));
	for (const p of ALL_PUBLISHERS) assert.equal(p.connect?.publisher, p.id, `${p.id} declares its own connect`);

	const hl = publisherConnect("highlevel");
	assert.deepEqual(hl?.credentialFields, [], "nothing is typed for HighLevel");
	assert.equal(hl?.fromInput, undefined);
	assert.equal(hl?.ownAccount?.start().url, "/api/ghl/auth/start", "the link Settings always had");
	assert.equal(hl?.ownAccount?.importAccounts?.path, "/api/social-connections/import-own");
	assert.deepEqual(hl?.ownAccount?.connectPlatforms, ["facebook", "instagram", "google", "youtube", "linkedin", "tiktok", "pinterest", "threads"]);

	const up = publisherConnect("upload-post");
	assert.deepEqual(up?.credentialFields.map((f) => [f.key, f.secret, f.messageKeys]), [["apiKey", true, { label: "keyLabel", help: "keyHint" }]]);
	assert.equal(up?.ownAccount, undefined);
	assert.equal(typeof up?.connectUrl, "function");
	// Removed by SOCIAL_PUBLISHERS like the publisher itself.
	const before = process.env.SOCIAL_PUBLISHERS;
	process.env.SOCIAL_PUBLISHERS = "highlevel";
	try {
		assert.equal(publisherConnect("upload-post"), null);
	} finally {
		if (before === undefined) delete process.env.SOCIAL_PUBLISHERS;
		else process.env.SOCIAL_PUBLISHERS = before;
	}
});

test("Settings is told what it used to know by id", async () => {
	const infos = await describePublishers({ userId: "me" }, {});
	const hl = infos.find((p) => p.id === "highlevel");
	const up = infos.find((p) => p.id === "upload-post");
	assert.ok(hl && up);
	// The words: the message keys the page's GUIDE map named, with their English.
	const en = JSON.parse(read("lib/i18n/messages/en/accountSettings.json")).posting as Record<string, string>;
	assert.deepEqual(hl.guide?.messageKeys, { body: "highlevelBody", linkLabel: "highlevelLink" });
	assert.deepEqual(up.guide?.messageKeys, { body: "uploadPostBody", linkLabel: "uploadPostLink", couponNote: "uploadPostCoupon" });
	assert.equal(hl.guide?.body, en.highlevelBody);
	assert.equal(hl.guide?.linkLabel, en.highlevelLink);
	assert.equal(up.guide?.body, en.uploadPostBody);
	assert.equal(up.guide?.linkLabel, en.uploadPostLink);
	assert.equal(up.guide?.couponNote, en.uploadPostCoupon);
	assert.equal(hl.guide?.couponNote, undefined, "the coupon note was Upload-Post's only");
	assert.equal(up.emptyTextKey, "none");
	assert.equal(up.emptyText, en.none);
	// The same links and methods as before.
	assert.equal(hl.signupUrl, highLevelPublisher.signupUrl({}));
	assert.equal(up.signupUrl, uploadPostPublisher.signupUrl({}));
	assert.equal(up.signupCoupon, true);
	assert.equal(hl.signupCoupon, false);
	assert.deepEqual(hl.methods.map((m) => m.id), ["hosted", "own-account"]);
	assert.deepEqual(up.methods, [{ id: "own-key", available: true }]);
	// The own-account buttons: HighLevel's, with the page's words for them.
	assert.deepEqual(hl.ownAccount, {
		label: en.highlevelConnect,
		startUrl: "/api/ghl/auth/start",
		importAccounts: { label: en.highlevelImport, path: "/api/social-connections/import-own" },
		messageKeys: { label: "highlevelConnect", importLabel: "highlevelImport", imported: "highlevelImported", notLinked: "highlevelNotLinked" },
	});
	assert.equal(up.ownAccount, null);
	// The key form: Upload-Post's one key, sent as `apiKey` as before; none for HighLevel.
	assert.deepEqual(up.credentialFields.map((f) => f.key), ["apiKey"]);
	assert.deepEqual(hl.credentialFields, []);
	assert.equal(up.canAddAccounts, true);
	assert.equal(hl.canAddAccounts, false);
	assert.ok(publisherSchedules(highLevelPublisher) && publisherSchedules(uploadPostPublisher));
	// Every message key a publisher names exists in the page's messages.
	for (const p of infos) {
		const keys = [
			...Object.values(p.guide?.messageKeys ?? {}),
			...Object.values(p.ownAccount?.messageKeys ?? {}),
			...p.credentialFields.flatMap((f) => Object.values(f.messageKeys ?? {})),
			p.emptyTextKey,
		].filter(Boolean) as string[];
		for (const key of keys) assert.ok(key in en, `${p.id}: accountSettings.posting.${key}`);
	}
});

test("connect links: the generic workspace form, and links already sent still open", async () => {
	const { connectLinkToken, readConnectLinkToken } = await import("../lib/posting/connect-link");
	const made = connectLinkToken({ v: 1, k: "workspace", u: "user-1", p: "highlevel", w: "LOC1" });
	assert.deepEqual(readConnectLinkToken(made), { v: 1, k: "workspace", u: "user-1", p: "highlevel", w: "LOC1" });
	// The form HighLevel links had before: read as a workspace of the legacy default publisher.
	const old = connectLinkToken({ v: 1, k: "highlevel", u: "user-1", l: "LOC1" } as never);
	assert.deepEqual(readConnectLinkToken(old), { v: 1, k: "workspace", u: "user-1", p: "highlevel", w: "LOC1" });
	assert.equal(readConnectLinkToken(connectLinkToken({ v: 1, k: "workspace", u: "user-1", p: "", w: "LOC1" })), null);
	assert.equal(readConnectLinkToken(connectLinkToken({ v: 1, k: "workspace", u: "user-1", p: "highlevel", w: "" })), null);
});

test("no publisher id is written into the core seam", () => {
	const literal = /["'`](highlevel|upload-post|webhook-publisher)["'`]/;
	const files = [
		"lib/posting/accounts.ts",
		"lib/posting/connect-link.ts",
		"lib/posting/connections.ts",
		"lib/posting/direct.ts",
		"lib/posting/publishers.ts",
		"lib/posting/queue.ts",
		"lib/posting/planner-targets.ts",
		"components/posting-connections.tsx",
		"app/api/social-connections/route.ts",
		"lib/mcp/tools/accounts.ts",
	];
	for (const file of files) {
		const code = read(file)
			.split("\n")
			.filter((line) => !/^\s*(\/\/|\*|\/\*|import )/.test(line));
		const hit = code.find((line) => literal.test(line));
		assert.equal(hit, undefined, `${file}: ${hit}`);
	}
	// The one place it is named.
	assert.match(read("lib/posting/types.ts"), /export const LEGACY_DEFAULT_PUBLISHER = "highlevel";/);
	assert.doesNotMatch(read("components/posting-connections.tsx"), /p\.id ===/);
});

test("a listed account says whether it can be scheduled", () => {
	const row: PostingAccountRow = {
		id: "c1",
		user_id: "me",
		platform: "x",
		display_name: "Me",
		origin_id: null,
		ghl_account_id: null,
		ghl_location_id: null,
		publisher: "upload-post",
		external_account_id: "default:x",
		external_workspace_id: "default",
		hosting: "own",
		publisher_connection_id: "k1",
		status: "ok",
	};
	const listed = toListedAccounts([row, { ...row, id: "c2", platform: "webhook", publisher: "webhook-publisher" }], "me", { env: {} });
	assert.deepEqual(
		listed.map((a) => [a.id, a.canPost, a.canSchedule]).sort(),
		[
			["c1", true, true],
			["c2", true, false],
		],
	);
});
