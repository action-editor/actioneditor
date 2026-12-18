/**
 * S3 private buckets: AWS Signature Version 4 (lib/storage/providers/sigv4.ts)
 * against the worked examples in AWS's S3 documentation, and the S3 reader
 * signing its listing and presigning a file's address when it is given keys.
 * Nothing leaves the machine.
 *
 * Run: npx tsx test/storage-s3-signing.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { awsEncode, presignAwsGet, signAwsRequest } from "../lib/storage/providers/sigv4";
import { type FetchLike, parseShareLink, ShareLinkError, shareReader } from "../lib/storage/providers";

// The example keys and time AWS's documentation signs with.
const keys = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const now = new Date("2013-05-24T00:00:00Z");

test("signs a listing as AWS's documented example does", async () => {
	const signed = await signAwsRequest(keys, {
		method: "GET",
		host: "examplebucket.s3.amazonaws.com",
		path: "/",
		query: { prefix: "J", "max-keys": "2" },
		region: "us-east-1",
		service: "s3",
		now,
	});
	assert.equal(signed.url, "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J");
	assert.equal(
		signed.headers.Authorization,
		"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
	);
	assert.equal(signed.headers["x-amz-date"], "20130524T000000Z");
	assert.equal(signed.headers.host, undefined, "fetch sets Host itself");
});

test("presigns a file address as AWS's documented example does", async () => {
	const url = await presignAwsGet(keys, {
		host: "examplebucket.s3.amazonaws.com",
		path: "/test.txt",
		region: "us-east-1",
		expiresIn: 86400,
		now,
	});
	assert.equal(
		url,
		"https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
	);
});

test("temporary credentials carry their session token, signed", async () => {
	const temp = { ...keys, sessionToken: "tok/en+1=" };
	const signed = await signAwsRequest(temp, { method: "GET", host: "b.s3.amazonaws.com", path: "/", region: "us-east-1", service: "s3", now });
	assert.equal(signed.headers["x-amz-security-token"], "tok/en+1=");
	assert.match(signed.headers.Authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/);
	const url = await presignAwsGet(temp, { host: "b.s3.amazonaws.com", path: "/a.mp4", region: "us-east-1", expiresIn: 60, now });
	assert.match(url, /&X-Amz-Security-Token=tok%2Fen%2B1%3D&X-Amz-SignedHeaders=host&X-Amz-Signature=[0-9a-f]{64}$/);
});

test("encodes what encodeURIComponent leaves alone", () => {
	assert.equal(awsEncode("a b(1)*'!~.mp4"), "a%20b%281%29%2A%27%21~.mp4");
});

test("a private bucket is listed with signed requests and read through a presigned address", async () => {
	const link = parseShareLink("s3://locked-media/clips/")!;
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const fetch: FetchLike = async (url, init) => {
		calls.push({ url, init });
		const auth = new Headers(init?.headers).get("authorization") ?? "";
		// The bucket lives in eu-west-1: a request signed for another region is sent there.
		if (!auth.includes("/eu-west-1/s3/aws4_request")) {
			return new Response("<Error><Code>AuthorizationHeaderMalformed</Code></Error>", {
				status: 400,
				headers: { "x-amz-bucket-region": "eu-west-1" },
			});
		}
		assert.ok(url.startsWith("https://locked-media.s3.eu-west-1.amazonaws.com/?"), url);
		return new Response(
			"<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>clips/a (1).mp4</Key><Size>10</Size></Contents></ListBucketResult>",
		);
	};
	const reader = shareReader(link, { s3: keys, fetch });
	const files = await reader.list();
	assert.deepEqual(files.map((f) => f.id), ["clips/a (1).mp4"]);
	assert.match(calls[0].url, /^https:\/\/locked-media\.s3\.amazonaws\.com\/\?/);
	assert.ok(calls.every((c) => new Headers(c.init?.headers).get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")));

	const read = await reader.read(files[0]);
	assert.equal(read.portable, true);
	assert.match(read.url, /^https:\/\/locked-media\.s3\.eu-west-1\.amazonaws\.com\/clips\/a%20%281%29\.mp4\?X-Amz-Algorithm=/);
	assert.match(read.url, /X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F\d{8}%2Feu-west-1%2Fs3%2Faws4_request/);
	assert.ok(read.expiresAt && new Date(read.expiresAt).getTime() > Date.now());
	assert.ok(!read.url.includes(keys.secretAccessKey));
});

test("keys that may not read the bucket are reported as such, not as a public-bucket problem", async () => {
	const link = parseShareLink("s3://locked-media/")!;
	const fetch: FetchLike = async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	await assert.rejects(
		shareReader(link, { s3: keys, fetch }).root(),
		(e: unknown) => e instanceof ShareLinkError && e.code === "needs_connection" && /These AWS keys may not read/.test(e.message),
	);
});
