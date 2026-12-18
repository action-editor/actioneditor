// The Space control page's Hugging Face bucket (workers/browser-editor-space/node-direct/panel/bucket.ts):
// set up from Space secrets, proved with a test write, files streamed up by presigned PUT, and the
// job list kept in the bucket so it outlives a restart. Hugging Face's S3 endpoint is faked here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketSafe, PanelBucket, parsePlace, type PutFn } from "../workers/browser-editor-space/node-direct/panel/bucket";

const KEYS = { AE_HF_S3_ACCESS_KEY_ID: "HFAKexample123456", AE_HF_S3_SECRET_ACCESS_KEY: "c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0" };

/** A bucket store behind s3.hf.co: PUT, GET, DELETE by path; `missing` answers NoSuchBucket. */
function fakeS3(opts: { missing?: boolean; refuse?: boolean } = {}) {
	const objects = new Map<string, Uint8Array>();
	const calls: string[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		calls.push(`${method} ${url.host}${decodeURIComponent(url.pathname)}`);
		assert.equal(url.host, "s3.hf.co", "only Hugging Face's own endpoint is asked");
		if (opts.missing) return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
		if (opts.refuse) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
		const key = decodeURIComponent(url.pathname);
		if (method === "PUT") {
			objects.set(key, new Uint8Array(init?.body ? await new Response(init.body as BodyInit).arrayBuffer() : new ArrayBuffer(0)));
			return new Response("", { status: 200 });
		}
		if (method === "DELETE") {
			objects.delete(key);
			return new Response("", { status: 204 });
		}
		const got = objects.get(key);
		return got ? new Response(got.slice().buffer as ArrayBuffer, { status: 200 }) : new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
	};
	const put: PutFn = async (url, headers, size, body) => {
		const parts: Uint8Array[] = [];
		for await (const c of body) parts.push(c);
		const bytes = Buffer.concat(parts);
		assert.equal(bytes.length, size, "the length sent is the file's");
		const u = new URL(url);
		assert.equal(u.host, "s3.hf.co");
		assert.ok(u.searchParams.get("X-Amz-Signature"), "a presigned address");
		calls.push(`PUT(presigned) ${decodeURIComponent(u.pathname)} ${headers["Content-Type"]}`);
		objects.set(decodeURIComponent(u.pathname), new Uint8Array(bytes));
	};
	return { fetch, put, objects, calls };
}

async function* pieces(...chunks: string[]): AsyncGenerator<Uint8Array> {
	for (const c of chunks) yield new TextEncoder().encode(c);
}

test("no AE_HF_BUCKET: off, and nothing is asked", async () => {
	const s3 = fakeS3();
	const b = new PanelBucket({ SPACE_AUTHOR_NAME: "alice" }, () => {}, s3);
	assert.deepEqual(b.status(), { state: "off" });
	assert.deepEqual(await b.check(), { state: "off" });
	assert.equal(b.ready(), false);
	assert.equal(s3.calls.length, 0);
});

test("a bucket without its keys, or with an access token for a key, says what to add", () => {
	const noKeys = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "my-videos" }, () => {});
	const s = noKeys.status();
	assert.equal(s.state, "error");
	assert.match(s.state === "error" ? s.error : "", /AE_HF_S3_ACCESS_KEY_ID and AE_HF_S3_SECRET_ACCESS_KEY/);
	assert.equal(s.state === "error" ? s.label : null, "alice/my-videos");

	const token = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "my-videos", AE_HF_S3_ACCESS_KEY_ID: "hf_abc", AE_HF_S3_SECRET_ACCESS_KEY: "x".repeat(30) }, () => {});
	const t = token.status();
	assert.match(t.state === "error" ? t.error : "", /Generate S3 credentials/);

	const bad = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "not a bucket!", ...KEYS }, () => {});
	assert.equal(bad.status().state, "error");
});

test("ready after a test write; a file streams to <folder>/<day>/..., and reads back by a presigned address", async () => {
	const s3 = fakeS3();
	const b = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "my-videos", AE_HF_BUCKET_FOLDER: "space", ...KEYS }, () => {}, s3);
	assert.equal(b.status().state, "checking");
	const s = await b.check();
	assert.deepEqual(s, { state: "ready", label: "alice/my-videos/space" });
	assert.ok(s3.calls.some((c) => c.startsWith("PUT s3.hf.co/alice/my-videos/space/.action-editor-write-check")), "the test write");
	assert.ok(s3.calls.some((c) => c.startsWith("DELETE s3.hf.co/alice/my-videos/space/.action-editor-write-check")), "and its removal");

	const key = await b.save("2026-12-05/101500-narrate-abc123/narration.mp3", 11, "audio/mpeg", pieces("hello", " ", "world"));
	assert.equal(key, "space/2026-12-05/101500-narrate-abc123/narration.mp3");
	assert.equal(new TextDecoder().decode(s3.objects.get(`/alice/my-videos/${key}`)), "hello world");
	assert.ok(s3.calls.includes(`PUT(presigned) /alice/my-videos/${key} audio/mpeg`));

	const url = new URL(await b.readUrl(key));
	assert.equal(url.host, "s3.hf.co");
	assert.equal(decodeURIComponent(url.pathname), `/alice/my-videos/${key}`);
	assert.ok(url.searchParams.get("X-Amz-Expires"));
});

test("owner/name and a bucket address name another owner's bucket", async () => {
	const s3 = fakeS3();
	const b = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "https://huggingface.co/buckets/acme/renders/tree/team", ...KEYS }, () => {}, s3);
	assert.deepEqual(await b.check(), { state: "ready", label: "acme/renders/team" });
	const key = await b.save("a.png", 2, "image/png", pieces("ok"));
	assert.ok(s3.objects.has(`/acme/renders/${key}`));
	assert.equal(key, "team/a.png");
});

test("a missing bucket or refused keys leave it off with the reason", async () => {
	const missing = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "nope", ...KEYS }, () => {}, fakeS3({ missing: true }));
	const m = await missing.check();
	assert.equal(m.state, "error");
	assert.match(m.state === "error" ? m.error : "", /new-bucket/);
	assert.equal(missing.ready(), false);
	await assert.rejects(missing.save("a", 1, "text/plain", pieces("a")));

	const refused = new PanelBucket({ SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "mine", ...KEYS }, () => {}, fakeS3({ refuse: true }));
	const r = await refused.check();
	assert.match(r.state === "error" ? r.error : "", /write/i);
});

test("the job list goes to the bucket and comes back after a restart", async () => {
	const s3 = fakeS3();
	const env = { SPACE_AUTHOR_NAME: "alice", AE_HF_BUCKET: "my-videos", ...KEYS };
	const before = new PanelBucket(env, () => {}, s3);
	await before.check();
	assert.equal(await before.loadHistory(), null, "nothing saved yet");
	await before.saveHistory([{ id: "01J", files: [{ name: "a.mp4", bucketKey: "2026-12-05/x/a.mp4" }] }]);
	assert.ok(s3.objects.has("/alice/my-videos/.action-editor/space-jobs.json"));

	const after = new PanelBucket(env, () => {}, s3);
	await after.check();
	assert.deepEqual(await after.loadHistory(), [{ id: "01J", files: [{ name: "a.mp4", bucketKey: "2026-12-05/x/a.mp4" }] }]);
});

test("bucketSafe keeps a name inside its folder", () => {
	assert.equal(bucketSafe("../../etc/passwd"), "__.._etc_passwd");
	assert.equal(bucketSafe("a/b\\c\u0000d.mp4"), "a_b_c_d.mp4");
	assert.equal(bucketSafe(""), "file");
	assert.equal(bucketSafe("Clip 1.mp4"), "Clip 1.mp4");
});

test("AE_HF_BUCKET forms: name, owner/name, addresses; a typed folder wins", () => {
	assert.deepEqual(parsePlace("my-videos", "", "alice"), { namespace: "alice", bucket: "my-videos", prefix: "" });
	assert.deepEqual(parsePlace("acme/renders", "a/b", "alice"), { namespace: "acme", bucket: "renders", prefix: "a/b/" });
	assert.deepEqual(parsePlace("https://huggingface.co/buckets/acme/renders", "", "alice"), { namespace: "acme", bucket: "renders", prefix: "" });
	assert.deepEqual(parsePlace("https://huggingface.co/buckets/acme/renders/tree/team/q4", "", "alice"), { namespace: "acme", bucket: "renders", prefix: "team/q4/" });
	assert.deepEqual(parsePlace("hf://buckets/acme/renders/x", "mine", "alice"), { namespace: "acme", bucket: "renders", prefix: "mine/" });
	assert.throws(() => parsePlace("https://example.com/buckets/a/b", "", "alice"));
	assert.throws(() => parsePlace("a/b/c", "", "alice"));
	assert.throws(() => parsePlace("my-videos", "../up", "alice"));
	assert.throws(() => parsePlace("my-videos", "", ""));
});
