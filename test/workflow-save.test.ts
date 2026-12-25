/**
 * A HighLevel workflow's files go where the job's signed save stamp says, or nowhere
 * (lib/storage/workflow-save.ts): the workflow location's own media library, or the
 * scope's own Hugging Face bucket. Never this site's shared location, never a place
 * of the person's, and no fallback when the target fails.
 *
 * HighLevel, Hugging Face and Supabase are faked.
 *
 * Run: npx tsx --test test/workflow-save.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

process.env.GHL_SHARED_SECRET = "test-secret-for-workflow-saves";
process.env.GHL_WORKFLOW_ACTION_SECRET = "test-workflow-secret";
process.env.PUBLIC_APP_URL = "https://app.test";
process.env.GHL_SHARED_LOCATION_ID = "testSharedLocation01";
// No Supabase: a request that reaches the database fails, which is how "nothing else ran" is shown.
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

import { relayUpload } from "../integrations/highlevel/routes/media/upload";
import { resolveGhlUploadHandoff } from "../integrations/highlevel/media-upload";
import { readGhlUploadTicket, signGhlUploadReceipt, signGhlUploadTicket } from "../integrations/highlevel/upload-relay";
import { _resetWorkflowSaveForTests, WORKFLOW_SAVE_BUCKET, workflowSaveBucket } from "../integrations/highlevel-workflows/save";
import { WORKFLOW_SAVE_ARG, type WorkflowSave, workflowSaveArgs } from "../lib/fleet/workflow-stamp";
import { pullUrlInOwnerTab } from "../lib/mcp/source-pull-local";
import { shouldStreamShareRead } from "../lib/share/links";
import { outputFileOwner, workflowConnectionId, workflowConnectionScope } from "../lib/storage/output-destination";
import type { StorageWriter } from "../lib/storage/providers/writer";
import {
	confirmWorkflowUpload,
	offerWorkflowUpload,
	requireWorkflowSave,
	storeWorkflowFile,
	WORKFLOW_STORE_ID,
	WorkflowSaveError,
	workflowSaveHolds,
} from "../lib/storage/workflow-save";
import { _resetJobSavesForTests, currentWorkflowSave, withJobSave } from "../lib/storage/workflow-save-context";
import { uploadForWorkflowSave } from "../lib/storage/workflow-save-upload";
import { handleConfirmUpload, handlePresignedUpload, withOutputDestination } from "../lib/upload/presigned";

const USER = "user-1";
const toLocation: WorkflowSave = { target: "highlevel", scope: "location", id: "locA", location: "locA" };
const toBucket: WorkflowSave = { target: "huggingface", scope: "company", id: "comp1", location: "locA" };
const stampOf = (save: WorkflowSave, user = USER) => (workflowSaveArgs(save, user) as Record<string, unknown>)[WORKFLOW_SAVE_ARG];

afterEach(() => {
	_resetJobSavesForTests();
	_resetWorkflowSaveForTests();
});

/** A writer that records what it was asked, standing in for Hugging Face's. */
function fakeWriter(over: Partial<StorageWriter> = {}) {
	const calls: Array<{ op: string; location?: unknown; name?: string; ref?: unknown }> = [];
	const base: StorageWriter = {
		provider: "huggingface",
		parseLocation: () => {
			throw new Error("unused");
		},
		async checkWrite(_c, location) {
			calls.push({ op: "checkWrite", location });
			return location;
		},
		async directUpload(_c, location, file) {
			calls.push({ op: "directUpload", location, name: file.name });
			return {
				url: "/api/huggingface/hub",
				method: "POST",
				headers: { Authorization: "Bearer hf_ticket" },
				ref: { namespace: String(location.namespace), bucket: String(location.bucket), key: `${location.prefix}${file.name}` },
				expiresAt: new Date(Date.now() + 3600_000).toISOString(),
			};
		},
		async upload(_c, location, file) {
			calls.push({ op: "upload", location, name: file.name });
			return { namespace: String(location.namespace), bucket: String(location.bucket), key: `${location.prefix}${file.name}` };
		},
		async stat(_c, ref) {
			calls.push({ op: "stat", ref });
			return { size: 123 };
		},
		async copy() {
			throw new Error("unused");
		},
		async remove() {},
		async read() {
			return { url: "https://cas.hf.test/signed", portable: true };
		},
	};
	const writer: StorageWriter = { ...base, ...over };
	return { writer, calls };
}

const bucketDeps = (writer: StorageWriter) => ({
	bucket: async (save: WorkflowSave) => ({
		writer,
		creds: { huggingface: { namespace: "acme", token: "hf_secret_token" } },
		location: { namespace: "acme", bucket: WORKFLOW_SAVE_BUCKET, prefix: `${save.location}/` },
		label: "Hugging Face: acme/action-editor-workflows",
	}),
	now: () => 1_700_000_000_000,
});

// ── The page's side: which stamp its uploads carry ───────────────────────────

test("a page's uploads carry the stamp of the stamped job that is running, and none outside it", async () => {
	assert.equal(currentWorkflowSave(), undefined);
	const stamp = stampOf(toLocation);
	await withJobSave({ [WORKFLOW_SAVE_ARG]: stamp, url: "x" }, async () => {
		assert.equal(currentWorkflowSave(), stamp);
		// A job with no stamp that overlaps does not hide the workflow's stamp.
		await withJobSave({ url: "y" }, async () => assert.equal(currentWorkflowSave(), stamp));
		// Another job that saves to the same place runs beside it (one that saves elsewhere waits: see below).
		const again = stampOf(toLocation);
		await withJobSave({ [WORKFLOW_SAVE_ARG]: again }, async () => assert.equal(currentWorkflowSave(), again));
		assert.equal(currentWorkflowSave(), stamp);
	});
	assert.equal(currentWorkflowSave(), undefined);
	// A failed handler still clears its stamp.
	await assert.rejects(withJobSave({ [WORKFLOW_SAVE_ARG]: stamp }, async () => Promise.reject(new Error("boom"))));
	assert.equal(currentWorkflowSave(), undefined);
});

// ── The stamp ────────────────────────────────────────────────────────────────

test("a stamp that does not verify refuses the request; it is never served as an ordinary one", () => {
	assert.deepEqual(requireWorkflowSave(stampOf(toLocation), USER), toLocation);
	for (const raw of [null, {}, "x", { ...toLocation, user: USER, exp: Date.now() + 1000, sig: "forged" }, stampOf(toLocation, "someone-else")]) {
		assert.throws(
			() => requireWorkflowSave(raw, USER),
			(e: unknown) => e instanceof WorkflowSaveError && e.status === 403,
		);
	}
});

test("the upload routes refuse an unverified stamp before anything else is read", async () => {
	const forged = { ...toLocation, user: USER, exp: Date.now() + 60_000, sig: "nope" };
	const auth = { ok: true as const, internalUserId: USER };
	const offer = await handlePresignedUpload({ filename: "render.mp4", content_type: "video/mp4", size_bytes: 10, template_id: "editor-export", workflow_save: forged }, auth);
	assert.equal(offer.status, 403);
	assert.equal(((await offer.json()) as { code?: string }).code, "workflow_save");
	const confirm = await handleConfirmUpload(
		// A page's own word for where the file is does not stand in for the stamp.
		{ file_url: "https://storage.example/x.mp4", file_path: "", render_id: "r1", template_id: "editor-export", ghl_direct: true, ghl_url: "https://storage.example/x.mp4", workflow_save: forged },
		auth,
	);
	assert.equal(confirm.status, 403);
});

test("a stamped export never goes to the person's own output destination", async () => {
	let asked = 0;
	const res = await withOutputDestination(
		{ filename: "render.mp4", content_type: "video/mp4", size_bytes: 1, template_id: "editor-export", output_destination: true, workflow_save: stampOf(toLocation) },
		USER,
		async () => {
			asked += 1;
			return Response.json({ ok: true, target: "ghl" });
		},
	);
	// No destination was looked up (that needs the database, which this test has none of).
	assert.equal(asked, 1);
	assert.equal(((await res.json()) as { target?: string }).target, "ghl");
});

// ── HighLevel: the workflow's own location ───────────────────────────────────

test("HighLevel: the offer is a relay ticket for the stamp's location, marked as a workflow's, with no token", async () => {
	const asked: Array<Record<string, unknown>> = [];
	const offer = await offerWorkflowUpload(USER, toLocation, { name: "render.mp4", contentType: "video/mp4", sizeBytes: 500, folder: "renders" }, {
		handoff: async (params) => {
			asked.push(params);
			return resolveGhlUploadHandoff(params, { resolveAuth: async () => ({ token: "LOCATION-TOKEN", parentId: null }) });
		},
	});
	assert.equal(asked.length, 1);
	assert.equal(asked[0].locationId, "locA");
	assert.equal(asked[0].workflow, true);
	assert.equal(offer.target, "ghl");
	assert.ok(offer.target === "ghl" && offer.location_id === "locA");
	assert.doesNotMatch(JSON.stringify(offer), /LOCATION-TOKEN/);
	const ticket = readGhlUploadTicket(new URL(offer.upload_url, "https://app.test").searchParams.get("ticket"));
	assert.deepEqual(ticket, { userId: USER, locationId: "locA", folderId: null, maxBytes: 500, workflow: true });
});

test("HighLevel: an ordinary ticket is not a workflow's, and the relay passes the mark on to the upload", async () => {
	assert.equal(readGhlUploadTicket(signGhlUploadTicket({ userId: USER, locationId: "locA", folderId: null, maxBytes: null }))?.workflow, undefined);
	const seen: Array<{ workflow?: boolean; locationId: string }> = [];
	const send = (ticket: string) =>
		relayUpload(
			new Request(`https://app.test/api/ghl/media/upload?ticket=${encodeURIComponent(ticket)}&name=a.png&filename=a.png&size=3`, {
				method: "POST",
				headers: { "content-type": "image/png", "content-length": "3" },
				body: new Uint8Array([1, 2, 3]),
				duplex: "half",
			} as RequestInit),
			{
				stream: async (params) => {
					seen.push({ workflow: params.workflow, locationId: params.locationId });
					await params.body.cancel();
					return { mediaId: "m1", url: "https://storage.googleapis.com/msgsndr/locA/media/m1.png", name: "a.png", locationId: params.locationId, raw: {} };
				},
			},
		);
	const res = await send(signGhlUploadTicket({ userId: USER, locationId: "locA", folderId: null, maxBytes: null, workflow: true }));
	assert.equal(res.status, 200);
	await send(signGhlUploadTicket({ userId: USER, locationId: "locA", folderId: null, maxBytes: null }));
	assert.deepEqual(seen, [
		{ workflow: true, locationId: "locA" },
		{ workflow: undefined, locationId: "locA" },
	]);
});

test("HighLevel: a workflow's upload is refused for this site's shared location", async () => {
	// The real token lookup: the shared location is refused before any database read.
	await assert.rejects(
		resolveGhlUploadHandoff({ internalUserId: USER, locationId: "testSharedLocation01", workflow: true }),
		/not kept in this site's own HighLevel location/,
	);
	const shared: WorkflowSave = { target: "highlevel", scope: "location", id: "testSharedLocation01", location: "testSharedLocation01" };
	await assert.rejects(
		offerWorkflowUpload(USER, shared, { name: "a.png", contentType: "image/png", sizeBytes: 1, folder: "files" }),
		(e: unknown) => e instanceof WorkflowSaveError && e.status === 502 && /not kept in this site's own HighLevel location/.test(e.message),
	);
});

test("HighLevel: a location that cannot take the file fails the save with the cause, and nothing else is tried", async () => {
	let calls = 0;
	await assert.rejects(
		offerWorkflowUpload(USER, toLocation, { name: "render.mp4", contentType: "video/mp4", sizeBytes: 1, folder: "renders" }, {
			handoff: async () => {
				calls += 1;
				throw new Error("GHL location locA has placeholder tokens");
			},
			bucket: async () => {
				throw new Error("the bucket must not be asked for a HighLevel save");
			},
		}),
		(e: unknown) => e instanceof WorkflowSaveError && e.status === 502 && /location locA/.test(e.message) && /placeholder tokens/.test(e.message),
	);
	assert.equal(calls, 1);
	await assert.rejects(
		storeWorkflowFile(USER, toLocation, { name: "a.png", contentType: "image/png", bytes: new ArrayBuffer(4), folder: "files" }, {
			uploadToHighLevel: async (params) => {
				assert.equal(params.workflow, true);
				assert.equal(params.locationId, "locA");
				throw new Error("GHL media upload failed (429): Too Many Requests");
			},
		}),
		/429/,
	);
});

test("HighLevel: confirm takes the relay's receipt for the stamp's location and this account only", async () => {
	const receipt = (over: Partial<Parameters<typeof signGhlUploadReceipt>[0]> = {}) =>
		signGhlUploadReceipt({ userId: USER, locationId: "locA", mediaId: "m9", url: "https://storage.googleapis.com/msgsndr/locA/media/m9.mp4", name: "render.mp4", sizeBytes: 77, ...over });
	const kept = await confirmWorkflowUpload(USER, toLocation, { ghl_receipt: receipt() });
	assert.equal(kept.url, "https://storage.googleapis.com/msgsndr/locA/media/m9.mp4");
	assert.equal(kept.storageType, "ghl");
	// A HighLevel row names its location: the ledger's trigger counts it only in the shared location.
	assert.deepEqual(kept.ledger, { provider: "ghl", ghlMediaId: "m9", ghlLocationId: "locA" });
	assert.equal(kept.meta.ghl_shared, false);
	for (const sent of [{}, { ghl_receipt: "nonsense" }, { ghl_receipt: receipt({ locationId: "testSharedLocation01" }) }, { ghl_receipt: receipt({ userId: "user-2" }) }]) {
		await assert.rejects(
			confirmWorkflowUpload(USER, toLocation, sent),
			(e: unknown) => e instanceof WorkflowSaveError && e.status === 409,
		);
	}
});

// ── Hugging Face: the scope's own bucket ─────────────────────────────────────

test("Hugging Face: the page is offered one path of the scope's bucket, and its address is signed for the scope's connection", async () => {
	const { writer, calls } = fakeWriter();
	const offer = await offerWorkflowUpload(USER, toBucket, { name: "My Render (final).mp4", contentType: "video/mp4", sizeBytes: 500, folder: "renders" }, bucketDeps(writer));
	assert.ok(offer.target === "put");
	assert.equal(offer.store, WORKFLOW_STORE_ID);
	assert.equal(offer.upload_url, "/api/huggingface/hub");
	assert.doesNotMatch(JSON.stringify(offer), /hf_secret_token/);
	const asked = calls.find((c) => c.op === "directUpload");
	assert.deepEqual(asked?.location, { namespace: "acme", bucket: WORKFLOW_SAVE_BUCKET, prefix: "locA/renders/" });
	assert.match(asked?.name ?? "", /^1700000000000-[0-9a-f]{8}-My-Render-final\.mp4$/);
	assert.match(offer.file_url, /^https:\/\/app\.test\/api\/storage\/output\//);
	// The address still says whose file it is, and names the scope's connection, not one of the person's.
	assert.equal(outputFileOwner(offer.file_url), USER);
	assert.deepEqual(workflowConnectionScope(workflowConnectionId("company", "comp1")), { scope: "company", id: "comp1" });
	assert.equal(workflowConnectionScope("c0000000-0000-4000-8000-000000000001"), null);

	const kept = await confirmWorkflowUpload(USER, toBucket, { upload_ref: offer.upload_ref }, bucketDeps(writer));
	assert.equal(kept.url, offer.file_url);
	assert.equal(kept.storageType, "huggingface");
	assert.equal(kept.sizeBytes, 123);
	assert.equal(kept.ledger.provider, WORKFLOW_STORE_ID);
	assert.equal(kept.ledger.counted, false, "the scope's bucket is never counted against the account");
	assert.equal(await workflowSaveHolds(USER, toBucket, kept.url, async () => null), true);
	assert.equal(await workflowSaveHolds("user-2", toBucket, kept.url, async () => null), false);
	assert.equal(await workflowSaveHolds(USER, { ...toBucket, id: "comp2" }, kept.url, async () => null), false);
});

test("Hugging Face: confirm refuses a reference for another scope, another account, or a file that never arrived", async () => {
	const { writer } = fakeWriter();
	const offer = await offerWorkflowUpload(USER, toBucket, { name: "a.png", contentType: "image/png", sizeBytes: 5, folder: "files" }, bucketDeps(writer));
	assert.ok(offer.target === "put");
	const is409 = (e: unknown) => e instanceof WorkflowSaveError && e.status === 409;
	await assert.rejects(confirmWorkflowUpload(USER, { ...toBucket, id: "comp2" }, { upload_ref: offer.upload_ref }, bucketDeps(writer)), is409);
	await assert.rejects(confirmWorkflowUpload("user-2", toBucket, { upload_ref: offer.upload_ref }, bucketDeps(writer)), is409);
	await assert.rejects(confirmWorkflowUpload(USER, toBucket, {}, bucketDeps(writer)), is409);
	const gone = fakeWriter({ stat: async () => null });
	await assert.rejects(confirmWorkflowUpload(USER, toBucket, { upload_ref: offer.upload_ref }, bucketDeps(gone.writer)), is409);
});

test("Hugging Face: a bucket that refuses fails the save with the cause, and HighLevel is not tried", async () => {
	const { writer } = fakeWriter({
		directUpload: async () => {
			throw new Error("Your Hugging Face storage is full.");
		},
	});
	await assert.rejects(
		offerWorkflowUpload(USER, toBucket, { name: "a.png", contentType: "image/png", sizeBytes: 5, folder: "files" }, {
			...bucketDeps(writer),
			handoff: async () => {
				throw new Error("HighLevel must not be asked for a bucket save");
			},
		}),
		(e: unknown) => e instanceof WorkflowSaveError && e.status === 502 && /Hugging Face bucket/.test(e.message) && /storage is full/.test(e.message),
	);
});

test("Hugging Face: the scope's bucket is checked (and made) once, under the token's own account, in a folder per location", async () => {
	const { writer, calls } = fakeWriter();
	const deps = { token: async () => "hf_scope_token", whoami: async () => "acme", writer };
	const first = await workflowSaveBucket({} as never, toBucket, deps);
	assert.deepEqual(first.location, { namespace: "acme", bucket: "action-editor-workflows", prefix: "locA/" });
	const hf = first.creds.huggingface as { namespace: string; token: string; sealedToken?: string };
	assert.equal(hf.namespace, "acme");
	assert.equal(hf.token, "hf_scope_token");
	assert.ok(hf.sealedToken && !hf.sealedToken.includes("hf_scope_token"), "a page's ticket carries the token sealed");
	await workflowSaveBucket({} as never, { ...toBucket, location: "locB" }, deps);
	assert.equal(calls.filter((c) => c.op === "checkWrite").length, 1);

	_resetWorkflowSaveForTests();
	const refusing = fakeWriter({
		checkWrite: async () => {
			throw new Error("Hugging Face refused making the bucket (403).");
		},
	});
	await assert.rejects(workflowSaveBucket({} as never, toBucket, { ...deps, writer: refusing.writer }), /could not write the bucket acme\/action-editor-workflows.*403/);
	await assert.rejects(
		workflowSaveBucket({} as never, toBucket, {
			...deps,
			whoami: async () => {
				throw new Error("Hugging Face did not accept that token.");
			},
		}),
		/was not accepted/,
	);
});

test("a workflow's bucket file is always redirected to, never streamed through this site", () => {
	const pageFetch = { headers: new Headers({ "sec-fetch-mode": "cors" }), url: "https://app.test/api/storage/output/t" };
	assert.equal(shouldStreamShareRead({ portable: true }, pageFetch), true, "a person's own bucket file is streamed to a page's fetch, as before");
	assert.equal(shouldStreamShareRead({ portable: true, pageReadable: true }, pageFetch), false);
	assert.equal(shouldStreamShareRead({ portable: true, pageReadable: true }, { headers: new Headers(), url: "https://app.test/api/storage/output/t?stream=1" }), false);
});

test("a file's address is checked against the stamp's place (HighLevel by the ledger's location)", async () => {
	const url = "https://storage.googleapis.com/msgsndr/locA/media/m1.mp4";
	assert.equal(await workflowSaveHolds(USER, toLocation, url, async () => "locA"), true);
	assert.equal(await workflowSaveHolds(USER, toLocation, url, async () => "testSharedLocation01"), false);
	assert.equal(await workflowSaveHolds(USER, toLocation, url, async () => null), false);
	assert.equal(await workflowSaveHolds(USER, toBucket, url, async () => "locA"), false);
});

// ── The page's upload ────────────────────────────────────────────────────────

type Call = { url: string; body: Record<string, unknown> | null };

function fakeFetch(answers: (call: Call) => Response) {
	const calls: Call[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
		const call = { url, body };
		calls.push(call);
		return answers(call);
	}) as typeof fetch;
	return {
		calls,
		restore: () => {
			globalThis.fetch = real;
		},
	};
}

test("the page asks one place, sends the file there, and confirms with the relay's receipt", async () => {
	const stamp = stampOf(toLocation);
	const net = fakeFetch(({ url }) => {
		if (url.startsWith("/api/editor/shotstack/presigned-upload")) return Response.json({ ok: true, target: "ghl", upload_url: "/api/ghl/media/upload?ticket=T", render_id: "r1" });
		if (url.startsWith("/api/ghl/media/upload")) return Response.json({ url: "https://hl.test/f.mp4", fileId: "m1", receipt: "RECEIPT" });
		return Response.json({ ok: true, file_url: "https://hl.test/f.mp4", file_id: "m1", storage_type: "ghl" });
	});
	try {
		const saved = await uploadForWorkflowSave(stamp, { blob: new Blob(["abc"], { type: "video/mp4" }), filename: "render.mp4", templateId: "editor-export", kind: "render" });
		assert.deepEqual(saved, { url: "https://hl.test/f.mp4", fileId: "m1", storageType: "ghl" });
		assert.deepEqual(net.calls.map((c) => c.url.split("?")[0]), ["/api/editor/shotstack/presigned-upload", "/api/ghl/media/upload", "/api/editor/shotstack/confirm-upload"]);
		assert.deepEqual(net.calls[0].body?.workflow_save, stamp);
		assert.equal(net.calls[0].body?.workflow_folder, "renders");
		assert.equal(net.calls[0].body?.output_destination, undefined);
		assert.deepEqual(net.calls[2].body?.workflow_save, stamp);
		assert.equal(net.calls[2].body?.ghl_receipt, "RECEIPT");
		assert.equal(net.calls[2].body?.kind, "render");
		assert.equal(net.calls[2].body?.ghl_direct, undefined);
	} finally {
		net.restore();
	}
});

test("the page's upload fails where the target fails: no second place is asked", async () => {
	const stamp = stampOf(toLocation);
	const refused = fakeFetch(({ url }) => {
		if (url.startsWith("/api/editor/shotstack/presigned-upload")) return Response.json({ ok: true, target: "ghl", upload_url: "/api/ghl/media/upload?ticket=T", render_id: "r1" });
		return Response.json({ error: "GHL media upload failed (429): Too Many Requests" }, { status: 429 });
	});
	try {
		await assert.rejects(uploadForWorkflowSave(stamp, { blob: new Blob(["abc"]), filename: "a.png" }), /HighLevel did not take the workflow's file \(429: GHL media upload failed \(429\)/);
		assert.equal(refused.calls.length, 2, "the target, the upload, and nothing after");
	} finally {
		refused.restore();
	}
	const noTarget = fakeFetch(() => Response.json({ error: "Not saved to the HighLevel media library of location locA (token expired).", code: "workflow_save" }, { status: 502 }));
	try {
		await assert.rejects(uploadForWorkflowSave(stamp, { blob: new Blob(["abc"]), filename: "a.png" }), /token expired/);
		assert.equal(noTarget.calls.length, 1);
	} finally {
		noTarget.restore();
	}
	// A server that answers an ordinary target (it knows no stamps) is not sent the file.
	const old = fakeFetch(() => Response.json({ ok: true, target: "destination", upload_url: "https://s3.test/put", render_id: "r1" }));
	try {
		await assert.rejects(uploadForWorkflowSave(stamp, { blob: new Blob(["abc"]), filename: "a.png" }), /cannot save a workflow's file yet/);
		assert.equal(old.calls.length, 1);
	} finally {
		old.restore();
	}
});

// ── A source pulled by the person's tab ──────────────────────────────────────

test("a source pull queued for a workflow's call carries its save stamp to the tab; any other carries none", async () => {
	const inserted: Array<Record<string, unknown>> = [];
	const supabase = {
		from: () => ({
			insert: (row: Record<string, unknown>) => {
				inserted.push(row);
				return { select: () => ({ single: async () => ({ data: null, error: { message: "stop here" } }) }) };
			},
		}),
	};
	const stamp = stampOf(toBucket);
	const file = { url: "https://example.com/a.mp4", name: "a.mp4", mediaType: "video" };
	await pullUrlInOwnerTab(supabase as never, USER, file, { idleTab: async () => true, save: stamp });
	await pullUrlInOwnerTab(supabase as never, USER, file, { idleTab: async () => true });
	const args = inserted.map((r) => r.args as Record<string, unknown>);
	assert.deepEqual(args[0][WORKFLOW_SAVE_ARG], stamp);
	assert.equal(args[0].__tabOnly, true);
	assert.equal(WORKFLOW_SAVE_ARG in args[1], false);
});

// ── The parts a page does not upload itself, and the backstop ───────────────

import { signBoxPageNote } from "../lib/auth/box-session";
import { isUnstampedUploadRoute, WORKFLOW_MACHINE_REFUSAL, workflowMachineOfCookies, workflowMachineVerdict } from "../lib/auth/workflow-machine-session";
import { signSessionCookie } from "../lib/ghl/sso";
import { workflowUploadPlace } from "../integrations/highlevel/media-upload";
import { sharedLocationAllowed } from "../integrations/highlevel-workflows/store";
import { copyToWorkflowSave, workflowSaveOfJob } from "../lib/mcp/persist-generated";
import { refuseUnstampedWorkflowUpload } from "../lib/storage/workflow-save";
import { savePlaceOf } from "../lib/storage/workflow-save-context";

const WF_MACHINE = "wf-hfspace-l-locA";
/** The two cookies of a box page: its session, and the note naming its machine. */
function boxCookies(instanceId: string | null, user = USER, noteUser = user) {
	return { session: signSessionCookie(user, { fromBox: true, lifetimeSeconds: 3600 }), note: signBoxPageNote({ userId: noteUser, instanceId }) };
}
function requestWith(cookies: { session?: string; note?: string }, path = "/api/editor/shotstack/presigned-upload", method = "POST") {
	const header = [cookies.session ? `ae_session=${cookies.session}` : "", cookies.note ? `ae_box=${cookies.note}` : ""].filter(Boolean).join("; ");
	return {
		method,
		nextUrl: { pathname: path },
		headers: new Headers(header ? { cookie: header } : {}),
		cookies: {
			get: (name: string) => (name === "ae_session" && cookies.session ? { value: cookies.session } : name === "ae_box" && cookies.note ? { value: cookies.note } : undefined),
		},
	};
}

test("a workflow machine's page is known by its box session and the note naming a wf- machine; no other session is", () => {
	const wf = boxCookies(WF_MACHINE);
	assert.equal(workflowMachineOfCookies(wf.session, wf.note), WF_MACHINE);
	// One of this site's boxes, a person's own Space, a box page with no machine named.
	for (const id of ["clore-123", "hfspace-user-1", "gpu-aws-abc", null]) {
		const c = boxCookies(id);
		assert.equal(workflowMachineOfCookies(c.session, c.note), null, String(id));
	}
	// A person's own sign-in, even beside a note; a note for another account; no cookies.
	assert.equal(workflowMachineOfCookies(signSessionCookie(USER), wf.note), null);
	const other = boxCookies(WF_MACHINE, USER, "user-2");
	assert.equal(workflowMachineOfCookies(other.session, other.note), null);
	assert.equal(workflowMachineOfCookies(null, null), null);
	assert.equal(workflowMachineOfCookies(wf.session, null), null);
});

test("the upload routes that take no stamp are closed to a workflow machine's page, by address, and open to everyone else", () => {
	const wf = boxCookies(WF_MACHINE);
	const closed = [
		"/api/editor/shared-ghl-upload-target",
		"/api/editor/shotstack/resolve-upload-target",
		"/api/editor/shotstack/browser-render",
		"/api/editor/record-direct-upload",
		"/api/editor/upload-to-shared-ghl",
		"/api/editor/shotstack-templates/upload-image",
		"/api/editor/shotstack-templates/abc-123/thumbnail",
		"/api/ghl/shotstack/resolve-upload-target",
		"/api/ghl/shotstack/browser-render",
		"/api/ghl/shotstack-templates/upload-video",
		"/api/ghl/shotstack-templates/abc-123/thumbnail",
		"/api/ghl/media/upload-target",
		"/api/ai-content/file-generated",
		"/api/storage/model-upload",
		"/api/pipeline-import",
		"/api/upload-link/reserve",
		// The router reads these as the same addresses.
		"/API/Editor//Upload-To-Shared-GHL/",
	];
	for (const path of closed) {
		assert.equal(workflowMachineVerdict(requestWith(wf, path)).refuse, true, path);
		// The site's own box, a person's own machine, a person.
		assert.equal(workflowMachineVerdict(requestWith(boxCookies("clore-123"), path)).refuse, false, path);
		assert.equal(workflowMachineVerdict(requestWith(boxCookies("hfspace-user-1"), path)).refuse, false, path);
		assert.equal(workflowMachineVerdict(requestWith({ session: signSessionCookie(USER) }, path)).refuse, false, path);
	}
	// Reads, the routes that take a stamp, a template's own save, job reports and the studio stay open.
	assert.equal(workflowMachineVerdict(requestWith(wf, "/api/editor/shotstack-templates/abc-123/thumbnail", "GET")).refuse, false);
	for (const path of [
		"/api/editor/shotstack/presigned-upload",
		"/api/editor/shotstack/confirm-upload",
		"/api/ghl/media/upload",
		"/api/editor/shotstack-templates/abc-123",
		"/api/mcp/jobs",
		"/api/compute/huggingface/studio",
	]) {
		assert.equal(isUnstampedUploadRoute(path, "POST"), false, path);
		assert.equal(workflowMachineVerdict(requestWith(wf, path)).refuse, false, path);
	}
});

test("a stamp-taking route refuses a workflow machine's request that carries no stamp, and only that", async () => {
	const wf = requestWith(boxCookies(WF_MACHINE));
	const refused = refuseUnstampedWorkflowUpload(wf, undefined);
	assert.equal(refused?.status, 403);
	assert.deepEqual(await refused?.json(), WORKFLOW_MACHINE_REFUSAL);
	// With a stamp the route's own check decides (requireWorkflowSave), verified or not.
	assert.equal(refuseUnstampedWorkflowUpload(wf, stampOf(toLocation)), null);
	assert.equal(refuseUnstampedWorkflowUpload(wf, { forged: true }), null);
	// Ordinary sessions upload without one, as before.
	assert.equal(refuseUnstampedWorkflowUpload(requestWith(boxCookies("clore-123")), undefined), null);
	assert.equal(refuseUnstampedWorkflowUpload(requestWith(boxCookies("hfspace-user-1")), undefined), null);
	assert.equal(refuseUnstampedWorkflowUpload(requestWith({ session: signSessionCookie(USER) }), undefined), null);
	assert.equal(refuseUnstampedWorkflowUpload(requestWith({}), undefined), null);
});

test("HighLevel's relay refuses a workflow machine's upload on a ticket that is not a workflow's", async () => {
	const wf = boxCookies(WF_MACHINE);
	let streamed = 0;
	const send = (ticket: string, cookies: { session?: string; note?: string }) =>
		relayUpload(
			new Request(`https://app.test/api/ghl/media/upload?ticket=${encodeURIComponent(ticket)}&name=a.png&filename=a.png&size=3`, {
				method: "POST",
				headers: { "content-type": "image/png", "content-length": "3", cookie: `ae_session=${cookies.session ?? ""}; ae_box=${cookies.note ?? ""}` },
				body: new Uint8Array([1, 2, 3]),
				duplex: "half",
			} as RequestInit),
			{
				stream: (async () => {
					streamed += 1;
					return { url: "https://storage.googleapis.com/msgsndr/locA/media/a.png", mediaId: "m1", locationId: "locA" };
				}) as never,
			},
		);
	const ordinary = signGhlUploadTicket({ userId: USER, locationId: "testSharedLocation01", folderId: null, maxBytes: null });
	const res = await send(ordinary, wf);
	assert.equal(res.status, 403);
	assert.equal(streamed, 0);
	// The step's own ticket passes; so does an ordinary ticket from any other page.
	assert.equal((await send(signGhlUploadTicket({ userId: USER, locationId: "locA", folderId: null, maxBytes: null, workflow: true }), wf)).status, 200);
	assert.equal((await send(ordinary, boxCookies("clore-123"))).status, 200);
	assert.equal(streamed, 2);
});

test("the shared location takes a workflow's file only when the operator turned workflows on for it", () => {
	const shared = "testSharedLocation01";
	assert.equal(workflowUploadPlace("locA", shared, false), "location");
	assert.equal(workflowUploadPlace("locA", null, false), "location");
	assert.throws(() => workflowUploadPlace(shared, shared, false), /not kept in this site's own HighLevel location/);
	assert.equal(workflowUploadPlace(shared, shared, true), "shared");
	// The switch is the one that lets the shared location's workflows run at all.
	const before = process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
	try {
		delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
		assert.equal(sharedLocationAllowed(), false);
		process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = "1";
		assert.equal(sharedLocationAllowed(), true);
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
		else process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = before;
	}
});

test("a generated file a machine staged is written to the stamp's place; one already there is kept; nothing else is tried", async () => {
	const staged = "https://db.test/storage/v1/object/public/post-media/fleet/user-1/job-1.jpg";
	const saved: Array<{ target: string; name: string; folder: string; bytes: number }> = [];
	const deps = {
		holds: async (_u: string, _s: WorkflowSave, url: string) => url === "https://app.test/api/storage/output/held",
		read: async (_url: string, opts: { stagingOnly: boolean }) => {
			assert.equal(opts.stagingOnly, true);
			return { bytes: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer, contentType: "image/jpeg" };
		},
		save: (async (_u: string, save: WorkflowSave, file: { name: string; folder: string; bytes: ArrayBuffer }) => {
			saved.push({ target: save.target, name: file.name, folder: file.folder, bytes: file.bytes.byteLength });
			return save.target === "highlevel"
				? { url: "https://storage.googleapis.com/msgsndr/locA/media/g.jpg", storageType: "ghl", meta: { ghl_media_id: "m9" }, ledger: { provider: "ghl" } }
				: { url: "https://app.test/api/storage/output/new", storageType: "huggingface", meta: {}, ledger: { provider: "workflow" } };
		}) as never,
	};
	const file = { userId: USER, fileUrl: staged, filename: "generated-1.jpg", mime: "image/jpeg", ledgerKind: "generated" };
	const inLocation = await copyToWorkflowSave({ ...file, save: toLocation }, deps);
	assert.deepEqual(inLocation, { url: "https://storage.googleapis.com/msgsndr/locA/media/g.jpg", storage: "ghl", mediaId: "m9", locationId: "locA", bytes: 3 });
	const inBucket = await copyToWorkflowSave({ ...file, save: toBucket }, deps);
	assert.deepEqual(inBucket, { url: "https://app.test/api/storage/output/new", storage: "huggingface", mediaId: null, locationId: null, bytes: 3 });
	assert.deepEqual(saved.map((s) => `${s.target}:${s.folder}:${s.bytes}`), ["highlevel:files:3", "huggingface:files:3"]);
	// Already in the stamp's place (the machine's page uploaded it with the stamp): no read, no second copy.
	const kept = await copyToWorkflowSave({ ...file, save: toBucket, fileUrl: "https://app.test/api/storage/output/held" }, { ...deps, read: async () => assert.fail("read") });
	assert.equal(kept.url, "https://app.test/api/storage/output/held");
	assert.equal(saved.length, 2);
});

test("a generated file saved anywhere else of ours, unreadable, or refused by the target fails the save with the cause", async () => {
	const never = { holds: async () => false, read: async () => assert.fail("read"), save: (async () => assert.fail("save")) as never };
	const file = { userId: USER, save: toLocation, filename: "g.jpg", mime: "image/jpeg", ledgerKind: "generated" };
	// Another HighLevel location (the shared one), and an output address of another scope: an older page put it there.
	for (const fileUrl of ["https://assets.cdn.filesafe.space/testSharedLocation01/media/g.jpg", "https://app.test/api/storage/output/someone-elses"]) {
		await assert.rejects(copyToWorkflowSave({ ...file, fileUrl }, never), (e: unknown) => e instanceof WorkflowSaveError && e.status === 409 && /somewhere other than/.test(e.message));
	}
	// Our own storage outside the job's staging is not read (the real reader refuses it before any request).
	await assert.rejects(
		copyToWorkflowSave({ ...file, fileUrl: "https://db.test/storage/v1/object/public/post-media/someone/else.jpg" }, { holds: async () => false, save: never.save, read: async () => { throw new Error("The generated file is not in this job's staging storage, so it was not copied"); } }),
		(e: unknown) => e instanceof WorkflowSaveError && e.status === 502 && /not in this job's staging storage/.test(e.message),
	);
	// The target refuses (a file over what the server sends to Hugging Face, a token that ran out): that is the failure.
	await assert.rejects(
		copyToWorkflowSave(
			{ ...file, save: toBucket, fileUrl: "https://db.test/storage/v1/object/public/post-media/fleet/user-1/job-1.mp4" },
			{
				holds: async () => false,
				read: async () => ({ bytes: new ArrayBuffer(8), contentType: "video/mp4" }),
				save: (async () => {
					throw new WorkflowSaveError(502, "Not saved to the workflow's Hugging Face bucket (larger than 16 MB).");
				}) as never,
			},
		),
		(e: unknown) => e instanceof WorkflowSaveError && /larger than 16 MB/.test(e.message),
	);
});

test("a job's save stamp is read from its arguments: none for an ordinary job, a failure for one that does not verify", () => {
	assert.equal(workflowSaveOfJob({ prompt: "a cat" }, USER), null);
	assert.deepEqual(workflowSaveOfJob({ prompt: "a cat", [WORKFLOW_SAVE_ARG]: stampOf(toBucket) }, USER), toBucket);
	assert.throws(() => workflowSaveOfJob({ [WORKFLOW_SAVE_ARG]: stampOf(toBucket, "user-2") }, USER), (e: unknown) => e instanceof WorkflowSaveError && e.status === 403);
	assert.throws(() => workflowSaveOfJob({ [WORKFLOW_SAVE_ARG]: "typed by hand" }, USER), WorkflowSaveError);
});

test("two jobs that save to different places never overlap on a page; two that save to the same place do", async () => {
	const order: string[] = [];
	let releaseA: () => void = () => {};
	const a = withJobSave({ [WORKFLOW_SAVE_ARG]: stampOf(toLocation) }, async () => {
		order.push("a starts");
		await new Promise<void>((resolve) => (releaseA = resolve));
		assert.equal(savePlaceOf(currentWorkflowSave()), savePlaceOf(stampOf(toLocation)));
		order.push("a ends");
	});
	// The same place: runs beside it.
	const same = withJobSave({ [WORKFLOW_SAVE_ARG]: stampOf(toLocation) }, async () => {
		order.push("same runs");
	});
	// Another place: held until the page has no job saving elsewhere, then carries its own stamp.
	const b = withJobSave({ [WORKFLOW_SAVE_ARG]: stampOf(toBucket) }, async () => {
		order.push("b starts");
		assert.equal(savePlaceOf(currentWorkflowSave()), savePlaceOf(stampOf(toBucket)));
	});
	// An unstamped job is not held.
	await withJobSave({}, async () => {
		order.push("plain runs");
	});
	await same;
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(order, ["a starts", "same runs", "plain runs"]);
	releaseA();
	await Promise.all([a, b]);
	assert.deepEqual(order, ["a starts", "same runs", "plain runs", "a ends", "b starts"]);
	assert.equal(currentWorkflowSave(), undefined);
});
