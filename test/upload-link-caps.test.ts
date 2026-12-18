/**
 * A hosted upload link is a URL that writes into someone's account, and it can
 * be forwarded. These tests hold the bounds in place: the caps are signed (not
 * request-supplied), they're clamped at mint time, enforcement happens per part
 * before any bytes move, and a failed upload gets its reservation back.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

process.env.WORKER_TOKEN_SECRET ??= "test-secret-for-upload-links";

import {
	DEFAULT_MAX_FILES,
	DEFAULT_MAX_TOTAL_BYTES,
	MAX_FILES_LIMIT,
	MAX_TOTAL_BYTES_LIMIT,
	MAX_TTL_MS,
	mintUploadToken,
	UPLOAD_TOKEN_MAX_AGE_MS,
	verifyUploadToken,
} from "../lib/upload/auth";
import { isLinkSession, publicLinkStatus, reserveMessage } from "../lib/upload/link-ledger";
import {
	sendReleaseBeacon,
	uploadLinkSessionId,
	uploadLinkStorageKey,
} from "../lib/upload/link-session";

// Links are built on this install's own address (lib/site/app-origin.ts).
process.env.PUBLIC_APP_URL ||= "https://app.example.com";

const ROOT = process.cwd();
import { schemaFunction, schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Sign an arbitrary payload the way lib/upload/auth.ts does (lib/auth/capability-key.ts). */
function sign(claims: Record<string, unknown>): string {
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	const key = createHmac("sha256", process.env.WORKER_TOKEN_SECRET as string).update("ae:upload-token:v1").digest();
	const sig = createHmac("sha256", key).update(body).digest("base64url");
	return `${body}.${sig}`;
}

function baseClaims() {
	return {
		userId: "user-1",
		jti: "11111111-1111-4111-8111-111111111111",
		maxFiles: 2,
		maxTotalBytes: 1_000,
		purpose: "upload",
		exp: Date.now() + 60_000,
	};
}

test("a minted token round-trips with its caps intact", () => {
	const { token, claims } = mintUploadToken({
		userId: "user-1",
		pipelineId: "pipe-1",
		maxFiles: 3,
		maxTotalBytes: 5_000,
	});
	const verified = verifyUploadToken(token);
	assert.ok(verified, "the token verifies");
	assert.equal(verified.userId, "user-1");
	assert.equal(verified.pipelineId, "pipe-1");
	assert.equal(verified.maxFiles, 3);
	assert.equal(verified.maxTotalBytes, 5_000);
	assert.equal(verified.purpose, "upload");
	assert.equal(verified.jti, claims.jti);
	assert.ok(verified.jti.length > 0, "a ledger key is always present");
});

test("each link gets its own ledger key", () => {
	const a = mintUploadToken({ userId: "user-1" });
	const b = mintUploadToken({ userId: "user-1" });
	assert.notEqual(a.claims.jti, b.claims.jti);
});

test("omitted caps fall back to the defaults rather than to unlimited", () => {
	const { claims } = mintUploadToken({ userId: "user-1" });
	assert.equal(claims.maxFiles, DEFAULT_MAX_FILES);
	assert.equal(claims.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
	assert.ok(claims.exp - Date.now() <= UPLOAD_TOKEN_MAX_AGE_MS + 1_000);
});

test("an over-eager request is clamped, not honored", () => {
	const { claims } = mintUploadToken({
		userId: "user-1",
		maxFiles: 10_000,
		maxTotalBytes: Number.MAX_SAFE_INTEGER,
		ttlMs: 365 * 24 * 60 * 60 * 1000,
	});
	assert.equal(claims.maxFiles, MAX_FILES_LIMIT);
	assert.equal(claims.maxTotalBytes, MAX_TOTAL_BYTES_LIMIT);
	assert.ok(claims.exp - Date.now() <= MAX_TTL_MS + 1_000);

	// Nonsense values fall back instead of producing a zero/negative budget.
	const junk = mintUploadToken({
		userId: "user-1",
		maxFiles: -5,
		maxTotalBytes: 0,
	});
	assert.equal(junk.claims.maxFiles, DEFAULT_MAX_FILES);
	assert.equal(junk.claims.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
});

test("a tampered payload does not verify", () => {
	const { token } = mintUploadToken({ userId: "user-1", maxFiles: 1 });
	const [body, sig] = token.split(".");
	const claims = JSON.parse(Buffer.from(body, "base64url").toString());

	// Raising the cap and keeping the signature: the classic attempt.
	claims.maxFiles = 999;
	claims.maxTotalBytes = 1e15;
	const forgedBody = Buffer.from(JSON.stringify(claims)).toString("base64url");
	assert.equal(verifyUploadToken(`${forgedBody}.${sig}`), null);

	// And a valid-looking payload with no signature at all.
	assert.equal(verifyUploadToken(forgedBody), null);
	assert.equal(verifyUploadToken(""), null);
	assert.equal(verifyUploadToken(null), null);
});

test("expiry and purpose are checked", () => {
	assert.equal(
		verifyUploadToken(sign({ ...baseClaims(), exp: Date.now() - 1 })),
		null,
	);

	// A recorder token must not be usable as an upload token.
	const recorder = read("lib/recorder/auth.ts");
	assert.ok(
		/purpose: "recorder"/.test(recorder),
		"recorder tokens carry their own purpose",
	);
	const upload = read("lib/upload/auth.ts");
	assert.ok(
		/claims\.purpose !== "upload"/.test(upload),
		"and upload verification rejects anything else",
	);
});

test("a payload signed without caps is refused instead of being defaulted", () => {
	// Simulates an older/hand-rolled token: signature valid, budget missing.
	const capless: Record<string, unknown> = baseClaims();
	delete capless.maxTotalBytes;
	assert.equal(
		verifyUploadToken(sign(capless)),
		null,
		"an unbounded link is not a link we will honor",
	);
	// Same for a token with no ledger key: nothing could account for its spend.
	const keyless: Record<string, unknown> = baseClaims();
	delete keyless.jti;
	assert.equal(verifyUploadToken(sign(keyless)), null);
});

test("enforcement is one atomic statement per part, in the database", () => {
	const reserve = schemaFunction("reserve_upload_link_bytes");
	assert.ok(
		/for update/.test(reserve),
		"the row is locked, so parallel parts cannot both pass the same check",
	);
	for (const reason of [
		"unknown_link",
		"revoked",
		"expired",
		"session_conflict",
		"file_limit",
		"byte_limit",
	]) {
		assert.ok(
			reserve.includes(`'${reason}'`),
			`${reason} is a distinct outcome the caller can explain`,
		);
	}
	assert.ok(
		/session_id is null[\s\S]{0,200}bound_at = now\(\)/.test(reserve),
		"the first session to use a link binds it",
	);
	assert.ok(
		schemaHasRls("upload_link_usage") &&
			schemaTableStatements("upload_link_usage").includes(
				'CREATE POLICY "upload_link_usage_deny_all" ON "public"."upload_link_usage" TO "anon", "authenticated" USING (false) WITH CHECK (false);',
			),
		"the ledger is service-role only",
	);
});

test("every rejection has a message the link's holder can act on", () => {
	for (const reason of [
		"unknown_link",
		"revoked",
		"expired",
		"session_conflict",
		"file_limit",
		"byte_limit",
	] as const) {
		const message = reserveMessage(reason);
		assert.ok(message.length > 20, `${reason} explains itself`);
		assert.ok(
			/link/i.test(message),
			`${reason} names the link rather than talking about tokens`,
		);
	}
});

test("the caps are charged before the bytes move, and refunded if they don't", () => {
	const reserve = read("app/api/upload-link/reserve/route.ts");
	assert.ok(
		reserve.indexOf("await reserveUploadPart(") <
			reserve.indexOf("ownStoreFor(claims.userId"),
		"budget is reserved before an upload target is handed out",
	);
	assert.ok(
		/verifyUploadToken\(body\.token\)/.test(reserve),
		"and the token is verified server-side, not trusted from the page",
	);
	assert.ok(
		!/maxFiles: body|maxTotalBytes: body/.test(reserve),
		"caps never come from the request body",
	);

	const client = read("app/(shared)/upload/upload-client.tsx");
	assert.ok(
		/ok: false/.test(client) && /releaseUploadPart|complete/.test(client),
		"a failed upload reports back so its reservation is released",
	);
	const complete = read("app/api/upload-link/complete/route.ts");
	assert.ok(
		/body\.ok === false[\s\S]{0,200}releaseUploadPart/.test(complete),
		"and the server refunds it",
	);
});

test("the ledger row is created from the signed claims at mint time", () => {
	const tools = read("lib/mcp/tools/handoff.ts");
	assert.ok(
		/createUploadLinkLedgerRow\(claims/.test(tools),
		"the recorded caps are the ones we just signed",
	);
	assert.ok(
		/assertPipelineEditable\(ctx, pipelineId\)/.test(tools),
		"a link cannot target a pipeline the caller may not edit",
	);
	assert.ok(
		/isUploadAuthConfigured\(\)/.test(tools),
		"minting fails cleanly when no signing secret is configured",
	);
});

test("the page is reached only through the verifying authorize route", () => {
	const authorize = read("app/(shared)/upload/authorize/route.ts");
	assert.ok(/verifyUploadToken/.test(authorize));
	assert.ok(
		/invalid_upload_token/.test(authorize),
		"an unverified visitor is turned away",
	);
	// It used to set a 30-day ae_session cookie for the link's owner, so
	// whoever opened a forwarded link was signed in to the owner's account, in a
	// browser the upload binding refuses. The page's calls all carry the token.
	assert.ok(
		!/signSessionCookie\(|serializeSessionCookie\(|"Set-Cookie"/.test(authorize),
		"opening an upload link signs nobody in",
	);
});

test("the three handoff tools are registered and describe their bounds", () => {
	const registry = read("lib/mcp/registry.ts");
	assert.ok(/handoffTools/.test(registry), "the tools are in the registry");

	const tools = read("lib/mcp/tools/handoff.ts");
	for (const name of [
		"account_upload_link",
		"account_record_link",
		"account_connect_link",
	]) {
		assert.ok(tools.includes(name), `${name} exists`);
	}
	// An agent handing a link to a user has to know what it permits.
	const uploadDesc = tools.slice(
		tools.indexOf('name: "account_upload_link"'),
		tools.indexOf('name: "account_record_link"'),
	);
	assert.ok(/single-session/i.test(uploadDesc), "single-session is documented");
	assert.ok(/expires/i.test(uploadDesc), "expiry is documented");
	assert.ok(/maxFiles/.test(uploadDesc) && /maxTotalBytes/.test(uploadDesc));
	const connectDesc = tools.slice(tools.indexOf('name: "account_connect_link"'));
	assert.ok(
		/signed and expires/i.test(connectDesc),
		"and the connect link says it is signed and expires",
	);
});

test("the handlers return what their schemas advertise", async () => {
	const Ajv = (await import("ajv/dist/2020")).default;
	const { handoffTools } = await import("../lib/mcp/tools/handoff");
	const ajv = new Ajv({ strict: false, allErrors: true });

	// Minting writes a ledger row and listing reads them back; nothing else here
	// touches the database.
	const inserted: Array<Record<string, unknown>> = [];
	const listRow = {
		jti: "22222222-2222-4222-8222-222222222222",
		pipeline_id: null,
		project_id: null,
		files_used: 1,
		max_files: 5,
		bytes_used: 1024,
		max_total_bytes: 4096,
		session_id: "sess-a",
		revoked_at: null,
		expires_at: new Date().toISOString(),
		created_at: new Date().toISOString(),
	};
	// account_recordings reads the storage ledger through the same double; the row
	// carries both shapes so one fake covers list + recordings.
	const recordingRow = {
		url: "https://cdn.example/mic-recording-1.webm",
		filename: "mic-recording-1.webm",
		kind: "voice-clone-sample",
		content_type: "audio/webm",
		size_bytes: 240_000,
		project_id: null,
		created_at: new Date().toISOString(),
	};
	const query: Record<string, unknown> = {};
	for (const method of ["select", "eq", "order", "is", "in", "gte"]) {
		query[method] = () => query;
	}
	query.limit = () =>
		Promise.resolve({ data: [{ ...listRow, ...recordingRow }], error: null });
	// account_default_project ends its users lookup here; a missing row is a
	// valid "no default" answer and keeps this fake from growing a users table.
	query.maybeSingle = () =>
		Promise.resolve({ data: { default_project_id: null }, error: null });
	const supabase = {
		from() {
			return {
				...query,
				insert(row: Record<string, unknown>) {
					inserted.push(row);
					return Promise.resolve({ error: null });
				},
			};
		},
	} as never;
	const ctx = { userId: "user-1", supabase };

	const argsFor: Record<string, Record<string, unknown>> = {
		account_upload_link: { maxFiles: 2 },
		account_upload_links: { op: "list" },
	};

	for (const tool of handoffTools) {
		const args = argsFor[tool.name] ?? {};
		const result = await tool.handler?.(args, ctx);
		assert.ok(result, `${tool.name} returned a result`);
		const validate = ajv.compile(tool.outputSchema as object);
		assert.ok(
			validate(result),
			`${tool.name}: ${ajv.errorsText(validate.errors, { separator: "; " })}`,
		);
		const out = result as Record<string, unknown>;
		if (tool.name === "account_upload_links") {
			// A follow-up tool, not a link: it reports spend so the agent can tell
			// whether the person actually uploaded.
			const links = out.links as Array<Record<string, unknown>>;
			assert.equal(links.length, 1);
			assert.equal(links[0].filesUsed, 1);
			assert.equal(links[0].bytesUsed, 1024);
			assert.equal(links[0].claimed, true, "a bound session shows as claimed");
			continue;
		}
		if (tool.name === "account_recordings") {
			// Also a follow-up, and the one that closes the voice-clone loop: the
			// agent needs a URL to hand to ai_create_cloned_voice.
			const recordings = out.recordings as Array<Record<string, unknown>>;
			assert.equal(recordings.length, 1);
			assert.equal(recordings[0].url, recordingRow.url);
			assert.equal(recordings[0].kind, "voice-clone-sample");
			continue;
		}
		if (tool.name === "account_default_project") {
			// Not a link: lists memberships and the current default. The fake has
			// no project_members rows, so an empty list with no default is correct.
			assert.equal(out.projectId ?? null, null);
			assert.ok(Array.isArray(out.projects));
			assert.equal((out.projects as unknown[]).length, 0);
			continue;
		}
		assert.match(
			String(out.url),
			/^https?:\/\//,
			`${tool.name} returns a real URL`,
		);
		// The agent has to know the link needs a human before it moves on.
		const next = out.nextStep as { askUser?: string } | undefined;
		assert.ok(
			next?.askUser?.includes(String(out.url)),
			`${tool.name} tells the agent to hand the URL to the user`,
		);
	}

	// The link's budget was recorded from the signed claims.
	assert.equal(inserted.length, 1, "only the upload link writes a ledger row");
	assert.equal(inserted[0].max_files, 2);
	assert.equal(inserted[0].user_id, "user-1");
	assert.ok(inserted[0].expires_at, "and it records when the link dies");
});

test("the browser that started an upload can reload or reopen the link", () => {
	// The server binds a link to the first session id that reserves. The page used
	// to mint a new id on every load, so the same browser was refused as "another
	// browser" after a reload once one upload had started.
	const store = new Map<string, string>();
	const storage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
	};
	let n = 0;
	const mint = () => `id-${++n}`;

	const first = uploadLinkSessionId("token-a", storage, mint);
	assert.equal(uploadLinkSessionId("token-a", storage, mint), first, "a reload reads the same id back");
	assert.notEqual(uploadLinkSessionId("token-b", storage, mint), first, "another link has its own id");
	assert.ok(
		![...store.keys(), ...store.values()].some((v) => v.includes("token-a")),
		"the signed token is not written to storage",
	);
	assert.notEqual(uploadLinkStorageKey("token-a"), uploadLinkStorageKey("token-b"));

	// Another browser, or a private window, has no stored id and gets a new one,
	// which the server still refuses.
	assert.notEqual(uploadLinkSessionId("token-a", { getItem: () => null, setItem: () => {} }, mint), first);
	// Storage that throws falls back to an id for this page load.
	const throwing = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
	};
	assert.ok(uploadLinkSessionId("token-a", throwing, mint));
	assert.ok(uploadLinkSessionId("token-a", null, mint));

	const page = read("app/(shared)/upload/upload-client.tsx");
	assert.ok(page.includes("uploadLinkSessionId(token"), "the upload page uses the stored id");
	assert.ok(/open it in the browser that started the upload/.test(reserveMessage("session_conflict")));
});

test("only the bound browser can attach, refund or get an upload target, and nobody can read its id", async () => {
	const claims = { ...baseClaims(), jti: "33333333-3333-4333-8333-333333333333" } as never;
	const fake = (sessionId: string | null) => {
		const query: Record<string, unknown> = {};
		for (const m of ["select", "eq"]) query[m] = () => query;
		query.maybeSingle = async () => ({ data: { session_id: sessionId }, error: null });
		return { from: () => query } as never;
	};
	assert.equal(await isLinkSession(claims, "sess-a", fake("sess-a")), true, "the browser that reserved first");
	assert.equal(await isLinkSession(claims, "sess-b", fake("sess-a")), false, "another browser");
	assert.equal(await isLinkSession(claims, "", fake("sess-a")), false, "a call with no id");
	assert.equal(await isLinkSession(claims, undefined, fake("sess-a")), false, "an old page that sends none");
	assert.equal(await isLinkSession(claims, "sess-a", fake(null)), false, "a link no upload has bound yet");

	// The status any holder of the token can read says whether the link is taken,
	// never by which session: with that id a second browser could send it as its own.
	const status = publicLinkStatus({
		filesUsed: 1,
		filesRemaining: 1,
		bytesUsed: 10,
		bytesRemaining: 990,
		maxFiles: 2,
		maxTotalBytes: 1_000,
		revoked: false,
		expiresAt: new Date().toISOString(),
		boundToSession: "sess-a",
	});
	assert.equal(status?.claimed, true);
	assert.ok(!JSON.stringify(status).includes("sess-a"), "the bound id is not in the status");
	assert.equal(publicLinkStatus(null), null);

	const reserve = read("app/api/upload-link/reserve/route.ts");
	const getHandler = reserve.slice(reserve.indexOf("export async function GET"));
	assert.ok(/publicLinkStatus\(await getUploadLinkStatus\(claims\)\)/.test(getHandler));
	const complete = read("app/api/upload-link/complete/route.ts");
	assert.ok(
		complete.indexOf("isLinkSession(claims, body.sessionId)") > 0 &&
			complete.indexOf("isLinkSession(claims, body.sessionId)") < complete.indexOf("releaseUploadPart(claims") &&
			complete.indexOf("isLinkSession(claims, body.sessionId)") < complete.indexOf('.from("storage_objects")'),
		"complete checks the session before it refunds or records anything",
	);
	assert.ok(!/status = await getUploadLinkStatus/.test(complete), "and answers with the public status");
	const partTarget = read("app/api/upload-link/part-target/route.ts");
	assert.ok(
		partTarget.indexOf("isLinkSession(claims, body.sessionId)") > 0 &&
			partTarget.indexOf("isLinkSession(claims, body.sessionId)") < partTarget.indexOf("return accountStorage("),
		"a My Files target goes only to the bound session",
	);
	const page = read("app/(shared)/upload/upload-client.tsx");
	assert.equal(
		(page.match(/sessionId: sessionIdRef\.current/g) ?? []).length,
		4,
		"the page sends its id on reserve, the refund, complete and the closing-tab refund",
	);
	// My Files and the owner's own storage are asked for each part with the bound id.
	assert.ok(/send\(\s*token,\s*sessionIdRef\.current,/.test(page));
	assert.ok(/target\.storage === "own" \? uploadPartToOwnStorage : uploadPartToAccount/.test(page));
});

test("a tab closed mid-upload gives the cut-off file's reservation back", () => {
	const sent: Array<{ url: string; data: string }> = [];
	const nav = {
		sendBeacon: (url: string, data?: string) => {
			sent.push({ url, data: data ?? "" });
			return true;
		},
	};
	assert.equal(sendReleaseBeacon(nav, { token: "tok", sessionId: "sess-a", bytes: 4096 }), true);
	assert.equal(sent[0].url, "/api/upload-link/complete");
	assert.deepEqual(JSON.parse(sent[0].data), {
		token: "tok",
		sessionId: "sess-a",
		bytes: 4096,
		ok: false,
		newFile: true,
	});

	const page = read("app/(shared)/upload/upload-client.tsx");
	assert.ok(/addEventListener\("pagehide"/.test(page), "the refund runs when the page goes away");
	assert.ok(/addEventListener\("beforeunload"/.test(page), "and closing during an upload asks first");
	// Once the bytes have landed the reservation is spent: a refund after that
	// would hand the link a file it already used.
	const landed = page.indexOf("updateFile(index, { progress: 85 });");
	const cleared = page.indexOf("inFlightRef.current = null;", landed);
	const completeOk = page.indexOf("ok: true,", landed);
	assert.ok(landed > 0 && cleared > landed && cleared < completeOk, "the hold is dropped before complete");
	assert.ok(
		page.indexOf("inFlightRef.current = { bytes: file.size }") > page.indexOf("reserve.target;"),
		"and is taken only once the reserve succeeded",
	);
});

console.log("upload-link-caps tests passed");
