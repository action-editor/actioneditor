/**
 * Whoever holds a hosted upload link is an outside guest. The reserve step used
 * to answer a HighLevel location token so the page could POST straight to
 * HighLevel's medias API: the link owner's own location token, or the
 * install-wide shared location's (every account's files, plus every other
 * scope the HighLevel app holds). These tests hold that no route the link page
 * calls answers a HighLevel credential, and that the page still has a path for
 * every target the reserve can answer. A file for the owner's My Files goes
 * through our relay (integrations/highlevel/upload-relay.ts), which holds the
 * token and hands back a signed receipt of what it stored.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** The source with comments taken out, so prose about tokens does not count. */
function code(p: string): string {
	return read(p)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");
}

const LINK_ROUTES = [
	"app/api/upload-link/reserve/route.ts",
	"app/api/upload-link/part-target/route.ts",
	"app/api/upload-link/complete/route.ts",
];

test("no upload-link route asks for a HighLevel token", () => {
	for (const route of LINK_ROUTES) {
		const src = code(route);
		for (const name of [
			"getValidLocationToken",
			"getValidTokenForLocation",
			"getSharedGhlToken",
			"getSharedGhlUploadTarget",
			"resolveGhlUploadHandoff",
			"resolveUserGhlLocation",
		]) {
			assert.ok(!src.includes(name), `${route} does not call ${name}`);
		}
		assert.ok(!/@\/lib\/ghl["/]/.test(src), `${route} does not import lib/ghl`);
		// The relay's receipt reader is the one piece of the HighLevel integration a link route may use.
		for (const m of src.matchAll(/import \{([^}]*)\} from "@\/integrations\/highlevel[^"]*"/g)) {
			const names = m[1].split(",").map((n) => n.replace(/^\s*type\s+/, "").trim()).filter(Boolean);
			assert.deepEqual(names, ["readGhlUploadReceipt"], `${route} imports nothing else of the HighLevel integration`);
		}
	}
});

test("the reserve answers only credential-free targets", () => {
	const src = code("app/api/upload-link/reserve/route.ts");
	const targets = [...src.matchAll(/target:\s*\{([^}]*)\}/g)].map((m) => m[1]);
	assert.ok(targets.length >= 2, "the reserve has its targets");
	for (const body of targets) {
		assert.ok(/storage:\s*"(own|account)"/.test(body), `target names its storage: ${body.trim()}`);
		assert.ok(!/token|upload_url|Authorization/i.test(body), `target carries no credential: ${body.trim()}`);
	}
	assert.ok(!/"included"/.test(src), "Included Storage is no longer a target");
	// The cap is still checked, and a refusal gives the reservation back.
	assert.ok(src.indexOf("await reserveUploadPart(") < src.indexOf("assertStorageRoom("));
	assert.ok(/StorageFullError[\s\S]*releaseUploadPart\(claims/.test(src), "a full account refunds the link");
});

test("part-target answers the relay or a signed address, and records only what a receipt or the store confirms", () => {
	const src = code("app/api/upload-link/part-target/route.ts");
	assert.ok(/isLinkSession\(claims, body\.sessionId\)/.test(src), "only to the browser the link is bound to");
	assert.ok(!/createIncludedUpload|supabaseBucket|POST_MEDIA/.test(src), "never this install's Supabase");
	// My Files: the account's chain, whose HighLevel answer is our relay's ticket address.
	assert.match(src, /offerAccountUpload\(\s*\{ userId, pathPrefix: `\$\{userId\}\/my-files`/);
	assert.match(src, /offer\.target === "ghl"\) return Response\.json\(\{ target: "ghl", upload_url: offer\.upload_url \}\)/);
	// The receipt is the relay's signature, for this owner only.
	assert.match(src, /readGhlUploadReceipt\(raw\);\s*if \(!receipt \|\| receipt\.userId !== userId\)/);
	assert.match(src, /confirmAccountUpload\(userId, uploadRef\)/);
	assert.ok(/stores:\s*\[\]/.test(src), "the own-folder offer is from the person's own store alone, not the account chain");
});

test("the link page sends every part of an account or own-folder target through part-target", () => {
	const page = read("app/(shared)/upload/upload-client.tsx");
	assert.ok(
		/target\.storage !== "account" && target\.storage !== "own"/.test(page),
		"the page knows both targets the reserve answers, and no other",
	);
	assert.ok(/storage: target\.storage,/.test(page), "and tells complete where the file went");
	assert.ok(/sendHighLevelUpload\(/.test(page) && /ask\(\{ receipt: json\.receipt \}\)/.test(page), "a relay upload hands its receipt back");
	assert.ok(!/Authorization: `Bearer|api_version|location_id/.test(page), "the old HighLevel POST is gone");
	assert.ok(!/included/i.test(code("app/(shared)/upload/upload-client.tsx")), "no Included Storage path is left");
});

test("complete records only what part-target put in the owner's ledger", () => {
	const src = code("app/api/upload-link/complete/route.ts");
	assert.ok(
		/if \(body\.storage !== "account" && body\.storage !== "own"\) \{\s*return Response\.json\(\{ error: "storage must be account or own" \}, \{ status: 400 \}\);/.test(src),
		"a HighLevel, Included or unnamed storage is refused",
	);
	assert.ok(
		/\.from\("storage_objects"\)\s*\.select\("url, ghl_media_id"\)\s*\.eq\("user_id", claims\.userId\)\s*\.eq\("kind", "upload-link"\)\s*\.eq\("url", url\)/.test(src),
	);
	assert.match(src, /if \(landed\.ghl_media_id\) body\.fileId = String\(landed\.ghl_media_id\)/, "a HighLevel id is the receipt's, not the browser's");
	assert.ok(!/recordStorageObject\(/.test(src), "complete writes no storage row of its own");
	assert.ok(!/ghlLocationId|body\.locationId/.test(src), "no HighLevel row from a browser's word");
});
