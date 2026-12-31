/**
 * A HighLevel location token is location-wide. The shared location's reads,
 * replaces and deletes every account's files and carries every other scope the
 * HighLevel app holds (contacts, social planner); a linked location's is that
 * whole sub-account's. Upload routes used to answer one so a signed-in tab
 * could POST to HighLevel's medias API itself. These tests hold that no route
 * answers one, that no code a browser runs talks to that API, and that every
 * upload meant for HighLevel goes through the relay
 * (integrations/highlevel/upload-relay.ts; behaviour in
 * test/highlevel-upload-relay.test.ts, the hosted link's own rules in
 * test/upload-link-no-ghl-token.test.ts).
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** The source with comments taken out, so prose about tokens does not count. */
function code(p: string): string {
	return read(p)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");
}

function walk(dir: string, keep: (path: string) => boolean, found: string[] = []): string[] {
	for (const name of readdirSync(join(ROOT, dir))) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const path = `${dir}/${name}`;
		if (statSync(join(ROOT, path)).isDirectory()) walk(path, keep, found);
		else if (keep(path)) found.push(path);
	}
	return found;
}

/** Everything that hands back a HighLevel OAuth token (lib/ghl, integrations/highlevel). */
const TOKEN_SOURCES = /\b(getValidLocationToken|getValidTokenForLocation|getValidCompanyToken|getSharedGhlToken|getSharedGhlUploadTarget|resolveUploadAuth)\b/;

/** The text of each `Response.json(…)` first argument in `src`, parentheses balanced. */
function jsonAnswers(src: string): string[] {
	const out: string[] = [];
	for (const m of src.matchAll(/\bResponse\.json\(/g)) {
		let depth = 1;
		let i = (m.index ?? 0) + m[0].length;
		const start = i;
		for (; i < src.length && depth > 0; i++) {
			if (src[i] === "(") depth++;
			else if (src[i] === ")") depth--;
		}
		out.push(src.slice(start, i - 1));
	}
	return out;
}

/** An answer with nested calls' arguments blanked: `f({ token })` inside it hands the token to `f`, not to the caller. */
function ownKeys(answer: string): string {
	let prev = "";
	let cur = answer;
	while (cur !== prev) {
		prev = cur;
		cur = cur.replace(/\b[\w.]+\(([^()]*)\)/g, "CALL");
	}
	return cur;
}

const routeFiles = [
	...walk("app", (p) => /\/route\.tsx?$/.test(p)),
	...walk("integrations", (p) => /\/routes\/.+\.tsx?$/.test(p)),
];

test("no route that can reach a HighLevel token puts one in its answer", () => {
	assert.ok(routeFiles.length > 300, "the route files were found");
	let checked = 0;
	for (const file of routeFiles) {
		const src = code(file);
		if (!TOKEN_SOURCES.test(src)) continue;
		checked++;
		for (const answer of jsonAnswers(src)) {
			assert.ok(
				!/\b(access_?token|refresh_?token|token)\b\s*[:,}]/i.test(ownKeys(answer)),
				`${file} answers no token: ${answer.trim().slice(0, 120)}`,
			);
		}
	}
	assert.ok(checked >= 5, "routes that use a token were checked");
});

test("the routes that tell a browser where to upload never look a token up", () => {
	for (const file of [
		"app/api/editor/shared-ghl-upload-target/route.ts",
		"app/api/editor/shotstack/resolve-upload-target/route.ts",
		"app/api/editor/shotstack/presigned-upload/route.ts",
		"app/api/ghl/shotstack/resolve-upload-target/route.ts",
		"app/api/ghl/shotstack/presigned-upload/route.ts",
		"integrations/highlevel/routes/media/upload-target.ts",
		"lib/upload/presigned.ts",
	]) {
		const src = code(file);
		assert.ok(!TOKEN_SOURCES.test(src), `${file} calls no token getter`);
		assert.ok(!/\.token\b|\btoken\s*:|api_version/.test(src), `${file} names no token field`);
	}
	// The one target route that used to read the token out of the offer.
	const myFiles = code("app/api/editor/shared-ghl-upload-target/route.ts");
	assert.match(myFiles, /if \(offer\.target === "ghl"\) \{\s*return \{\s*upload_url: offer\.upload_url,\s*folder_id: offer\.folder_id,\s*location_id: offer\.location_id,\s*(\.\.\.said,\s*)?\};/);
	// A linked location's target: a ticket for that location, after the grant check.
	const own = code("integrations/highlevel/routes/media/upload-target.ts");
	assert.match(own, /upload_url: ghlUploadRelayUrl\(\{ userId, locationId, folderId: null, maxBytes: null \}\)/);
	const checked = own.indexOf("await usableLocation(");
	assert.ok(checked > 0 && checked < own.indexOf("ghlUploadRelayUrl({"), "the grant is checked before a ticket is signed");
	assert.deepEqual(own.match(/@\/lib\/ghl[^"]*/g), ["@/lib/ghl/location-access"], "of lib/ghl (the tokens) only the rule of who may use a location is imported");
	assert.doesNotMatch(code("lib/ghl/location-access.ts").split("export interface UsableLocation")[1].split("}")[0], /token/, "which answers no token");
});

test("the handoff a HighLevel offer is made of has no token in it", () => {
	const src = code("integrations/highlevel/media-upload.ts");
	const shape = /export interface GhlUploadHandoff \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? "";
	assert.ok(shape.includes("upload_url: string;"), "the handoff's shape was found");
	assert.ok(!/token|api_version/.test(shape), "no token or HighLevel header value in the shape");

	const start = src.indexOf("export async function resolveGhlUploadHandoff(");
	const body = src.slice(start, src.indexOf("\n}\n", start));
	// The lookup's token is dropped where it is made: only the folder is kept.
	assert.match(body, /const \{ parentId \} = await \(deps\.resolveAuth \?\? resolveUploadAuth\)\(params\);/);
	assert.ok(!/\btoken\b/.test(body), "the function never holds the token");
	assert.match(body, /upload_url: ghlUploadRelayUrl\(\{/);
	assert.ok(!/GHL_API_BASE|medias\/upload-file/.test(body), "and answers no HighLevel address");

	// The account store's offer is that handoff and nothing else, so the routes
	// that spread an offer into their answer (lib/upload/presigned.ts) are safe.
	const store = code("integrations/highlevel/storage.ts");
	const offer = store.slice(store.indexOf("async offerUpload("), store.indexOf("async deleteObject("));
	assert.equal(offer.match(/return \{ \.\.\.\(await resolveGhlUploadHandoff\(/g)?.length, 2);
	assert.equal(offer.match(/\breturn\b/g)?.length, 2, "it returns nothing but the handoff");
	assert.ok(!TOKEN_SOURCES.test(offer));
});

test("the relay answers the file, never the token or HighLevel's raw answer", () => {
	const src = code("integrations/highlevel/routes/media/upload.ts");
	assert.match(src, /readGhlUploadTicket\(params\.get\("ticket"\)/, "the ticket is the credential");
	assert.ok(src.indexOf("readGhlUploadTicket(") < src.indexOf("request.body"), "and is read before the body is touched");
	for (const answer of jsonAnswers(src)) {
		assert.ok(!/token|raw|Authorization/i.test(answer), `no credential in: ${answer.trim().slice(0, 100)}`);
	}
	// Who and where come from the ticket alone.
	assert.match(src, /internalUserId: ticket\.userId,\s*locationId: ticket\.locationId,/);
	assert.ok(!/params\.get\("(user_?id|location_?id|altId)"\)/i.test(src));
	// The body is piped, not read into memory.
	assert.ok(!/formData\(\)|arrayBuffer\(\)|\.blob\(\)|\.text\(\)/.test(src), "the route buffers nothing");
	assert.match(src, /body: request\.body,/);
	// The route file is the integration's handler, re-exported.
	assert.match(read("app/api/ghl/media/upload/route.ts"), /export \{ POST \} from "@\/integrations\/highlevel\/routes\/media\/upload";/);
});

test("nothing a browser runs talks to HighLevel's medias API or sends a HighLevel token", () => {
	// Server code under lib/ that uploads with a token it looked up itself.
	const serverUploaders = new Set<string>([]);
	const files = [
		...walk("app", (p) => /\.(ts|tsx)$/.test(p) && !p.startsWith("app/api/")),
		...walk("components", (p) => /\.(ts|tsx)$/.test(p)),
		...walk("packages", (p) => /\.(ts|tsx|js|mjs)$/.test(p) && !/\.d\.ts$/.test(p)),
		...walk("lib", (p) => /\.(ts|tsx)$/.test(p)),
		// release/ is a locally packaged app (gitignored): its bundled server code is not source.
		...walk("desktop", (p) => /\.(ts|tsx|js|mjs|cjs)$/.test(p) && !/\/(dist|out|build|release)\//.test(p)),
	];
	assert.ok(files.length > 1000, "the client-reachable trees were walked");
	for (const file of files) {
		if (serverUploaders.has(file)) continue;
		const src = code(file);
		assert.ok(!/medias\/upload-file/.test(src), `${relative(ROOT, join(ROOT, file))} does not call HighLevel's upload API`);
	}

	// The three uploaders that used to: the relay helper, and no token field.
	for (const file of [
		"lib/storage/app-upload.ts",
		"lib/editor/export-bridge.ts",
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
	]) {
		const src = code(file);
		assert.match(src, /sendHighLevelUpload\(/, `${file} uploads through the relay`);
		assert.ok(!/api_version|leadconnectorhq|form\.append\("hosted"/.test(src), `${file} builds no HighLevel request`);
		assert.ok(!/(target|resolved)\.token\b/.test(src), `${file} reads no token from a target`);
		assert.ok(!/^\s*token: string;/m.test(src), `${file} expects no token in a target`);
	}
	const helper = code("lib/storage/direct-upload.ts");
	const send = helper.slice(helper.indexOf("export function sendHighLevelUpload("));
	assert.ok(!/Authorization|Bearer|Version/.test(send), "the helper sends no credential header");
	assert.match(send, /body: file,/, "the body is the file itself");
});

test("every path that offers a HighLevel upload has a client that sends to the relay", () => {
	// lib/upload/presigned.ts answers `target: "ghl"`; the export bridge is its reader.
	const bridge = code("lib/editor/export-bridge.ts");
	assert.ok((bridge.match(/resolved\.target === "ghl"/g)?.length ?? 0) >= 2, "exports and plain media both read the target");
	assert.match(bridge, /const res = await sendHighLevelUpload\(resolved, blob,/);
	// A failed relay upload asks the upload route again with failed_already: a folder of
	// the person's own, else a clear failure (never HighLevel twice, never the site's own storage).
	assert.match(bridge, /HighLevel upload failed, asking for the next place/);
	assert.match(bridge, /store: "highlevel",\s*error: ghlErr/);
	// My Files: app storage and the pipeline uploader, each asking again after a failure.
	const app = code("lib/storage/app-upload.ts");
	assert.match(app, /if \(!uploadRes\?\.ok\) \{[\s\S]*?fetchUploadTarget\(options, true\)/);
	const pipeline = code("packages/actioneditor-editor/services/pipeline-source-upload.ts");
	assert.match(pipeline, /fallback: true/);
	assert.match(pipeline, /return uploadToMyFilesFallback\(fallback as MyFilesSupabaseTarget, file\);/);
});
