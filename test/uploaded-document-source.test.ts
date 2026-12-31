/**
 * A document sent to My Files with source_upload_url becomes a source, wherever
 * the person keeps My Files: HighLevel, or a folder of their own in Google Drive,
 * a Hugging Face bucket or S3. The real tools run as an AI app runs them
 * (source_upload_url, the upload, source_add_from_url, then source_get_document,
 * which the answer names), over the address each of those places gives the file.
 * The database, the providers and the internet are played here.
 *
 * Run: npx tsx test/uploaded-document-source.test.ts
 */
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net, { type AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import tls from "node:tls";
import { createClient } from "@supabase/supabase-js";
import ExcelJS from "exceljs";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";

process.env.GHL_SHARED_SECRET = "test-secret";
process.env.PUBLIC_APP_URL = "https://app.test";
process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";

type Row = Record<string, unknown>;
type Kept = { bytes: Uint8Array<ArrayBuffer>; type: string };

const ME = "a0000000-0000-4000-8000-00000000000a";
const PIPE = "90000000-0000-4000-8000-000000000001";
const DRIVE = "c0000000-0000-4000-8000-000000000001";
const HF = "c0000000-0000-4000-8000-000000000002";
const S3 = "c0000000-0000-4000-8000-000000000003";
const DRIVE_FILE = "1DriveFileIdOfThePriceList";
const HIGHLEVEL_URL = "https://files.leadconnectorhq.com/file/0f9e8d7c-1111-4222-8333-444455556666/1766800000000-price-list.xlsx";

const tables: Record<string, Row[]> = {};
/** What each provider holds, by its own name for the file. */
const kept = new Map<string, Kept>();
let asked: string[] = [];
let xlsx = new Uint8Array(new ArrayBuffer(0));

/** PostgREST, for the filters these tools send. */
function rest(url: URL, method: string, headers: Headers, body: Row | Row[] | null): Response {
	const table = url.pathname.replace("/rest/v1/", "");
	if (table.startsWith("rpc/")) return Response.json(0);
	tables[table] ??= [];
	const rows = tables[table];
	if (method === "POST") {
		for (const row of Array.isArray(body) ? body : [body ?? {}]) {
			const key = url.searchParams.get("on_conflict");
			const there = key ? rows.find((r) => key.split(",").every((k) => r[k] === row[k])) : undefined;
			if (there) Object.assign(there, row);
			else rows.push({ id: `${table}-${rows.length + 1}`, created_at: new Date().toISOString(), ...row });
		}
		return Response.json([], { status: 201 });
	}
	const hit = rows.filter((r) =>
		[...url.searchParams].every(([col, raw]) => {
			if (["select", "order", "limit", "offset"].includes(col)) return true;
			const value = raw.slice(raw.indexOf(".") + 1);
			const is = r[col] == null ? null : String(r[col]);
			if (raw.startsWith("eq.")) return is === value;
			if (raw.startsWith("is.")) return (value === "null" ? null : value) === is;
			if (raw.startsWith("in.")) return value.slice(1, -1).split(",").some((v) => v.replace(/^"|"$/g, "") === is);
			if (raw.startsWith("like.")) return is?.startsWith(value.replace(/%$/, "")) ?? false;
			return false;
		}),
	);
	if (method === "PATCH") for (const r of hit) Object.assign(r, body);
	if (headers.get("accept")?.includes("vnd.pgrst.object")) {
		return hit.length === 1 ? Response.json(hit[0]) : Response.json({ code: "PGRST116", message: "no row", details: "0 rows" }, { status: 406 });
	}
	return Response.json(hit);
}

const served = (file: Kept | undefined, method: string) =>
	file
		? new Response(method === "HEAD" ? null : file.bytes, { headers: { "content-type": file.type, "content-length": String(file.bytes.byteLength) } })
		: new Response(null, { status: 404 });

/** Google Drive, Hugging Face and S3, as each answered when its plugin was written. */
function provider(url: URL, method: string, bytes: Uint8Array<ArrayBuffer> | null, type: string): Response {
	const at = url.pathname;
	if (url.host === "www.googleapis.com") {
		if (at.endsWith("/generateIds")) return Response.json({ ids: [DRIVE_FILE] });
		if (at.startsWith("/upload/") && method === "POST") return new Response("{}", { headers: { location: "https://www.googleapis.com/upload/drive/v3/files?upload_id=1" } });
		if (at.startsWith("/upload/") && bytes) kept.set(DRIVE_FILE, { bytes, type });
		const file = kept.get(DRIVE_FILE);
		if (url.searchParams.get("fields") === "size,trashed") return file ? Response.json({ size: String(file.bytes.byteLength), trashed: false }) : new Response("{}", { status: 404 });
		return served(file, method);
	}
	if (url.host === "huggingface.co") {
		const key = [...kept.keys()].find((k) => k.startsWith("uploads/")) ?? "";
		if (at.endsWith("/paths-info")) return Response.json([{ type: "file", path: key, size: kept.get(key)?.bytes.byteLength, xetHash: "h" }]);
		if (at.includes("/resolve/")) return new Response(null, { status: 302, headers: { location: `https://cas-bridge.xethub.hf.co/${encodeURIComponent(key)}?sig=1` } });
	}
	// Its file host says nothing of the type.
	if (url.host === "cas-bridge.xethub.hf.co") return served(kept.get(decodeURIComponent(at.slice(1))), method);
	if (url.host === "my-media.s3.eu-west-1.amazonaws.com") {
		if (method === "PUT" && bytes) kept.set(at.slice(1), { bytes, type });
		if (method === "DELETE") kept.delete(at.slice(1));
		return method === "PUT" || method === "DELETE" ? new Response(null) : served(kept.get(decodeURIComponent(at.slice(1))), method);
	}
	throw new Error(`unexpected request ${method} ${url}`);
}

const real = { fetch: globalThis.fetch, lookup: dns.lookup, connect: tls.connect };
let highLevel: Server;

before(async () => {
	const wb = new ExcelJS.Workbook();
	wb.addWorksheet("Promos").addRows([["HEADLINE", "PRICE"], ["Spring sale", 9]]);
	xlsx = new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer);
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		asked.push(url.href);
		if (url.host === "sb.test") return rest(url, request.method, request.headers, request.method === "GET" ? null : JSON.parse((await request.text()) || "null"));
		const body = request.method === "PUT" ? new Uint8Array(await request.arrayBuffer()) : null;
		return provider(url, request.method, body, request.headers.get("content-type") ?? "");
	}) as typeof fetch;
	// HighLevel's file address is read as any public one is: a checked lookup, then a socket to that address.
	highLevel = createServer((req, res) => {
		const file = kept.get(`https://${req.headers.host}${req.url}`);
		res.writeHead(file ? 200 : 404, { "content-type": file?.type ?? "text/plain" }).end(file?.bytes);
	});
	await new Promise<void>((done) => highLevel.listen(0, "127.0.0.1", done));
	const port = (highLevel.address() as AddressInfo).port;
	dns.lookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof dns.lookup;
	tls.connect = (() => net.connect(port, "127.0.0.1")) as unknown as typeof tls.connect;
	syncBuiltinESMExports();
});

after(() => {
	globalThis.fetch = real.fetch;
	dns.lookup = real.lookup;
	tls.connect = real.connect;
	syncBuiltinESMExports();
	highLevel.close();
});

beforeEach(async () => {
	const { encryptStoredCredentials, storageCredentialsAad } = await import("../lib/storage/connections");
	const connection = (id: string, providerId: string, stored: Row): Row => ({
		id, user_id: ME, provider: providerId, account_id: "acct", status: "ok", updated_at: "2026-12-01T00:00:00Z",
		credentials_ciphertext: encryptStoredCredentials(stored, storageCredentialsAad(ME, providerId, "acct")),
	});
	for (const name of Object.keys(tables)) delete tables[name];
	kept.clear();
	asked = [];
	Object.assign(tables, {
		users: [{ id: ME, library_id: "lib-me", input_destination: null, output_destination: null }],
		pipeline_configs: [{ id: PIPE, user_id: ME, generation_settings: {} }],
		storage_connections: [
			connection(DRIVE, "google_drive", { refreshToken: "r", accessToken: "drive-token", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
			connection(HF, "huggingface", { v: 2, namespace: "acme", accessToken: "hf-token", refreshToken: null, expiresAt: null }),
			connection(S3, "s3", { kind: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secret" }),
		],
	});
});

const db = () => createClient("https://sb.test", "service-key", { auth: { persistSession: false } });

async function call(name: string, args: Row): Promise<Row & { nextStep?: { tool: string; args: Row } }> {
	const { sourceTools } = await import("../lib/mcp/tools/sources");
	const tool = sourceTools.find((t) => t.name === name);
	assert.ok(tool?.handler, name);
	return (await tool.handler(args, { supabase: db(), userId: ME } as never)) as never;
}

/** The person's uploads folder, as Settings saves it. */
const uploadsTo = (providerId: string, connectionId: string, location: Row) => {
	tables.users[0].input_destination = { v: 1, provider: providerId, connectionId, location, label: "Uploads", keepCopy: false };
};

/** source_upload_url and the upload itself; what source_add_from_url is then given. */
async function sendFile(filename: string, contentType: string, bytes = xlsx): Promise<Row> {
	const to = await call("source_upload_url", { filename, contentType, sizeBytes: bytes.byteLength });
	assert.equal(to.bucket, "own");
	if (String(to.uploadUrl).startsWith("https://app.test")) {
		// A signed-in Hugging Face account: this site's relay puts the file in the bucket.
		const { verifyState } = await import("../lib/ghl/sso");
		const ref = verifyState<{ r: { key: string } }>(String(to.uploadRef))?.r;
		kept.set(String(ref?.key), { bytes, type: "application/octet-stream" });
	} else {
		const sent = await fetch(String(to.uploadUrl), { method: String(to.uploadMethod), headers: to.uploadHeaders as Record<string, string>, body: bytes });
		assert.ok(sent.ok);
	}
	return { uploadRef: to.uploadRef };
}

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const PLACES: Record<string, { set: () => void; send: () => Promise<Row>; address: RegExp }> = {
	HighLevel: {
		set: () => {},
		send: async () => {
			const { signGhlUploadReceipt } = await import("../integrations/highlevel/upload-relay");
			kept.set(HIGHLEVEL_URL, { bytes: xlsx, type: XLSX });
			return {
				receipt: signGhlUploadReceipt({ userId: ME, locationId: SHARED_GHL_LOCATION_ID, mediaId: "media-1", url: HIGHLEVEL_URL, name: "price-list.xlsx", sizeBytes: xlsx.byteLength }),
			};
		},
		address: /^https:\/\/files\.leadconnectorhq\.com\/file\//,
	},
	"Google Drive": {
		set: () => uploadsTo("google_drive", DRIVE, { path: "Uploads", folderId: "1DriveFolderIdOfTheUploads" }),
		send: () => sendFile("price-list.xlsx", XLSX),
		address: /^https:\/\/app\.test\/api\/storage\/output\//,
	},
	"a Hugging Face bucket": {
		set: () => uploadsTo("huggingface", HF, { namespace: "acme", bucket: "media", prefix: "uploads/" }),
		send: () => sendFile("price-list.xlsx", XLSX),
		address: /^https:\/\/app\.test\/api\/storage\/output\//,
	},
	"an S3 bucket": {
		set: () => uploadsTo("s3", S3, { bucket: "my-media", prefix: "uploads/", region: "eu-west-1" }),
		send: () => sendFile("price-list.xlsx", XLSX),
		address: /^https:\/\/app\.test\/api\/storage\/output\//,
	},
};

for (const [place, how] of Object.entries(PLACES)) {
	test(`${place}: a document sent through an upload address is added, chosen on the pipeline, and read back`, async () => {
		how.set();
		// The name an AI app gives often has no extension; the stored file's does.
		const added = await call("source_add_from_url", { ...(await how.send()), name: "Price list", mediaType: "document", pipelineId: PIPE });
		assert.equal(added.format, "xlsx");
		assert.equal(added.name, "Price list.xlsx");
		assert.match(String(added.url), how.address);
		assert.ok(!asked.some((u) => u.startsWith("https://app.test")), "this site is never asked for the file");

		assert.equal(added.nextStep?.tool, "source_get_document");
		const read = await call("source_get_document", added.nextStep?.args ?? {});
		assert.match(String(read.text), /Spring sale \| 9/);

		// And the planner reads it off the pipeline.
		const files = Object.values((tables.pipeline_configs[0].generation_settings as { selectedFiles: Row }).selectedFiles) as never[];
		const { gatherPlannerSources } = await import("../lib/pipeline/agent/gather-sources");
		const gathered = await gatherPlannerSources({ supabase: db() as never, pipelineId: PIPE, selectedFiles: files, agent: {} as never });
		assert.ok(gathered.blocks.some((b) => b.title === "Price list.xlsx" && /Spring sale/.test(b.text)), JSON.stringify(gathered.blocks));
	});
}

for (const place of ["Google Drive", "a Hugging Face bucket", "an S3 bucket"]) {
	test(`${place}: with no pipeline named, My Files lists the document and the answer's next step opens it`, async () => {
		PLACES[place].set();
		const added = await call("source_add_from_url", { ...(await PLACES[place].send()), name: "Price list", mediaType: "document" });
		const listed = (await call("source_list_documents", {})).documents as Row[];
		assert.deepEqual(listed.map((d) => [d.fileId, d.name, d.format]), [[added.fileId, "Price list.xlsx", "xlsx"]]);
		const read = await call("source_get_document", added.nextStep?.args ?? {});
		assert.match(String(read.text), /Spring sale/);
	});
}

test("two documents of one name stay two on a pipeline: each keeps the id its own storage gives it", async () => {
	uploadsTo("s3", S3, { bucket: "my-media", prefix: "uploads/", region: "eu-west-1" });
	for (const words of ["The March plan", "The April plan"]) {
		const bytes = new TextEncoder().encode(words);
		// Two uploads of one name in the same second would be one file in the bucket too.
		const sent = await sendFile(`${words.split(" ")[1]}/plan.md`.replace("/", "-"), "text/markdown", bytes as Uint8Array<ArrayBuffer>);
		await call("source_add_from_url", { ...sent, name: "plan.md", mediaType: "document", pipelineId: PIPE });
	}
	const chosen = (tables.pipeline_configs[0].generation_settings as { selectedFiles: Record<string, Row> }).selectedFiles;
	assert.equal(Object.keys(chosen).length, 2);
	const texts = await Promise.all(Object.values(chosen).map(async (f) => (await call("source_get_document", { fileId: f.fileId, pipelineId: PIPE })).text));
	assert.deepEqual(texts.sort(), ["The April plan", "The March plan"]);
});

test("a document in the person's own folder is deleted there, not looked for at HighLevel; its address adds it with no tab open", async () => {
	PLACES["an S3 bucket"].set();
	const added = await call("source_add_from_url", { ...(await PLACES["an S3 bucket"].send()), name: "Price list", mediaType: "document" });
	// Its own address, given back by an AI app: the file is theirs to read, so nobody's tab is asked for it.
	const again = await call("source_add_from_url", { url: added.url, name: "Price list copy.xlsx", mediaType: "document" });
	assert.equal(again.format, "xlsx");
	assert.equal(kept.size, 2);

	asked = [];
	assert.deepEqual(await call("source_delete_document", { fileId: added.fileId }), { ok: true, fileId: added.fileId, name: "Price list.xlsx" });
	assert.ok(!kept.has(String(added.fileId)), "gone from the bucket");
	assert.ok(!asked.some((u) => /leadconnector|msgsndr/.test(u)));
	const left = (await call("source_list_documents", {})).documents as Row[];
	assert.deepEqual(left.map((d) => d.name), ["Price list copy.xlsx"]);
});

test("a document's address is taken from this site's own folders only when this site signed it", async () => {
	const { isAllowedDocumentUrl } = await import("../lib/mcp/create-document");
	const { outputFileUrl, outputToken } = await import("../lib/storage/output-destination");
	const url = outputFileUrl(outputToken(ME, S3, "s3", { bucket: "my-media", key: "uploads/a.pdf" }));
	assert.equal(isAllowedDocumentUrl(url), true);
	assert.equal(isAllowedDocumentUrl(`${url.slice(0, -4)}AAAA`), false, "a token this site did not sign");
	assert.equal(isAllowedDocumentUrl(url.replace("https://app.test", "https://evil.example")), false, "another host");
	// A file of somebody's shared link, linked in place (app/api/share-links/file), whichever of the site's domains it was added on.
	const { signState } = await import("../lib/ghl/sso");
	const shared = `/api/share-links/file/${signState({ s: 1, i: "item-1" })}`;
	assert.equal(isAllowedDocumentUrl(`https://app.test${shared}`), true);
	assert.equal(isAllowedDocumentUrl(`https://www.app.test${shared}`), true);
	assert.equal(isAllowedDocumentUrl(`https://evil.example${shared}`), false);
});

test("the upload page a person opens says a document is a document, not a video", () => {
	const page = readFileSync(new URL("../app/(shared)/upload/upload-client.tsx", import.meta.url), "utf8");
	assert.match(page, /documentFormatOf\(file\.name, file\.type\)\) return "document"/);
});
