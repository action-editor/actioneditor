/**
 * The Bulk Generate "send to API endpoint" proxy posts to an address a user
 * typed. It must not reach private addresses, must post to the address it
 * checked (not to a second lookup's answer), must not follow redirects and must
 * not hand back the endpoint's reply.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { PublicUrlRefused, requestPublicUrl, resolvePublicHttpUrl } from "../lib/rss/public-url";
import { withStandInNet } from "./helpers/public-net";

const REFUSED_ENDPOINTS = [
	"http://127.0.0.1/hook",
	"http://localhost:3000/",
	"http://169.254.169.254/latest/meta-data/",
	"http://[::1]/",
	"http://[::ffff:127.0.0.1]/",
	"http://[fd00::1]/",
	"http://10.1.2.3/",
	"http://100.64.0.1/",
	"file:///etc/passwd",
	"not a url",
];

describe("resolvePublicHttpUrl", () => {
	it("refuses private, loopback and non-http targets without a lookup", async () => {
		for (const raw of REFUSED_ENDPOINTS) {
			assert.equal(await resolvePublicHttpUrl(raw), null, raw);
		}
	});

	it("accepts a public address", async () => {
		const url = await resolvePublicHttpUrl("https://8.8.8.8/hook");
		assert.equal(url?.hostname, "8.8.8.8");
	});
});

describe("pipeline-webhook-forward route", () => {
	const src = readFileSync(new URL("../app/api/pipeline-webhook-forward/route.ts", import.meta.url), "utf8");

	it("posts through requestPublicUrl and reports a redirect instead of following it", () => {
		assert.match(src, /await requestPublicUrl\(endpointUrl, \{/);
		assert.doesNotMatch(src, /\bfetch\(/, "no fetch of its own, which would look the host up again");
		assert.match(src, /res\.status >= 300 && res\.status < 400/);
		assert.match(src, /err instanceof PublicUrlRefused/);
	});

	it("does not return the endpoint's reply", () => {
		assert.doesNotMatch(src, /res\.text\(\)/);
		assert.doesNotMatch(src, /body: text/);
	});
});

describe("the forward's request", () => {
	it("is refused for a private, loopback or non-http endpoint, with nothing sent", async () => {
		await withStandInNet(
			() => {},
			{ "hooks.internal.test": ["10.0.0.7"] },
			async (s) => {
				for (const raw of [...REFUSED_ENDPOINTS, "https://hooks.internal.test/catch"]) {
					await assert.rejects(requestPublicUrl(raw, { method: "POST", body: "{}" }, s.net), PublicUrlRefused, raw);
				}
				assert.deepEqual(s.connects, []);
			},
		);
	});

	it("posts the JSON to the address checked, and answers a redirect without following it", async () => {
		await withStandInNet(
			(_req, res) => {
				res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
				res.end("moved");
			},
			// Public to the check, loopback to any later lookup.
			{ "hooks.example.test": (nth) => (nth === 1 ? ["93.184.216.7"] : ["127.0.0.1"]) },
			async (s) => {
				const res = await requestPublicUrl(
					"https://hooks.example.test/catch/1?x=2",
					{ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: 1 }) },
					s.net,
				);
				await res.body?.cancel();
				assert.equal(res.status, 302);
				assert.deepEqual(
					s.asked.map((a) => [a.method, a.path, a.headers.host, a.headers["content-type"], a.headers["content-length"], a.body]),
					[["POST", "/catch/1?x=2", "hooks.example.test", "application/json", "7", '{"a":1}']],
				);
				assert.deepEqual(s.lookups, ["hooks.example.test"]);
				assert.deepEqual(s.connects.map((c) => c.addresses), [[{ address: "93.184.216.7", family: 4 }]]);
			},
		);
	});
});
