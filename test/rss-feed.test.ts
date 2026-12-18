/**
 * Covers source_add_rss_feed, source_list_rss_feeds, source_update_rss_feed,
 * source_delete_rss_feed, source_check_rss_feed, source_get_rss_item.
 */
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AddressInfo, connect as connectTcp, createServer as createTcpServer, type Socket } from "node:net";
import { describe, it } from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { assignFirstSyncStatuses, classifyRssItem, shouldImportAsNew } from "../lib/rss/classify-item";
import { discoverFeedHref, itemGuid, parseFeedXml, stripHtml } from "../lib/rss/parse-feed";
import { connectPinned, type PinnedAddress, type PinnedTarget } from "../lib/rss/pinned-request";
import {
	assertPublicHttpUrl,
	fetchPublicFeed,
	isPrivateIp,
	PublicUrlRefused,
	type RefusedBecause,
	requestPublicUrl,
	RssFetchError,
} from "../lib/rss/public-url";
import {
	isRssFootageFile,
	isSelectedFootageFile,
	rssSourceId,
} from "../lib/rss/types";
import {
	normalizeSelectedFileSource,
	omitSelectedFilesForSource,
	selectedFileCompositeKey,
} from "../lib/pipeline/selected-files";
import { waitFor, withStandInNet } from "./helpers/public-net";

const RSS2 = `<?xml version="1.0"?>
<rss version="2.0"><channel>
<title>Demo Cast</title>
<item>
  <title>Episode 1</title>
  <guid>ep-1</guid>
  <pubDate>Mon, 01 Jun 2026 12:00:00 GMT</pubDate>
  <link>https://cdn.example.com/ep1.mp3</link>
  <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg"/>
  <description><![CDATA[<p>Show notes one</p>]]></description>
</item>
<item>
  <title>Episode 0</title>
  <guid>ep-0</guid>
  <pubDate>Mon, 25 May 2026 12:00:00 GMT</pubDate>
  <description>Old episode</description>
</item>
</channel></rss>`;

const ATOM = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Notes</title>
  <entry>
    <id>urn:note:1</id>
    <title>Hello</title>
    <updated>2026-06-01T12:00:00Z</updated>
    <link href="https://blog.example.com/hello"/>
    <content type="html">&lt;p&gt;Article body&lt;/p&gt;</content>
  </entry>
</feed>`;

describe("rss parser", () => {
	it("parses RSS 2.0 enclosures and strips HTML", () => {
		const feed = parseFeedXml(RSS2);
		assert.equal(feed.title, "Demo Cast");
		assert.equal(feed.items.length, 2);
		assert.equal(feed.items[0].enclosureUrl, "https://cdn.example.com/ep1.mp3");
		assert.equal(feed.items[0].bodyText, "Show notes one");
	});

	it("parses Atom entries as text sources", () => {
		const feed = parseFeedXml(ATOM);
		assert.equal(feed.items[0].title, "Hello");
		assert.equal(feed.items[0].link, "https://blog.example.com/hello");
		assert.equal(feed.items[0].bodyText, "Article body");
	});

	it("hashes a missing guid from link + date + title", () => {
		const a = itemGuid({ link: "https://x.test/a", publishedAt: "2026-01-01", title: "A" });
		const b = itemGuid({ link: "https://x.test/a", publishedAt: "2026-01-01", title: "A" });
		const c = itemGuid({ link: "https://x.test/b", publishedAt: "2026-01-01", title: "A" });
		assert.equal(a, b);
		assert.notEqual(a, c);
		assert.match(a, /^sha256:/);
	});

	it("discovers a feed link from HTML", () => {
		const href = discoverFeedHref(
			`<link rel="alternate" type="application/rss+xml" href="/feed.xml">`,
			"https://blog.example.com/posts",
		);
		assert.equal(href, "https://blog.example.com/feed.xml");
	});

	it("stripHtml collapses tags", () => {
		assert.equal(stripHtml("<p>Hi &amp; you</p>"), "Hi & you");
	});
});

describe("rss item classification", () => {
	it("keeps ingestible audio and article text as both", () => {
		const kind = classifyRssItem({
			guid: "1",
			title: "Ep",
			link: "https://cdn.example.com/a.mp3",
			publishedAt: null,
			enclosureUrl: "https://cdn.example.com/a.mp3",
			enclosureType: "audio/mpeg",
			bodyText: "notes",
		});
		assert.equal(kind.kind, "both");
		assert.ok(kind.mediaUrl);
	});

	it("skips YouTube watch pages for media but can keep title text", () => {
		const kind = classifyRssItem({
			guid: "yt",
			title: "A video",
			link: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
			publishedAt: null,
			enclosureUrl: null,
			enclosureType: null,
			bodyText: "",
		});
		assert.equal(kind.kind, "text");
	});

	it("first sync only pending-s the newest N; later new guids import even past 100", () => {
		const items = Array.from({ length: 5 }, (_, i) => ({
			publishedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
			guid: `g${i}`,
		}));
		const assigned = assignFirstSyncStatuses(items, 1);
		assert.equal(assigned.filter((x) => x.firstStatus === "pending").length, 1);
		assert.equal(assigned.filter((x) => x.firstStatus === "skipped_history").length, 4);

		assert.equal(
			shouldImportAsNew({
				alreadyStored: false,
				previousStatus: "skipped_history",
				publishedAt: "2026-06-01T00:00:00Z",
				lastSeenPublishedAt: "2026-01-01T00:00:00Z",
				isFirstSync: false,
			}),
			false,
		);
		assert.equal(
			shouldImportAsNew({
				alreadyStored: false,
				publishedAt: "2026-06-02T00:00:00Z",
				lastSeenPublishedAt: "2026-01-01T00:00:00Z",
				isFirstSync: false,
			}),
			true,
		);
	});
});

/** Addresses no request may go to, each with what it is. */
const NOT_PUBLIC: Array<[string, string]> = [
	["127.0.0.1", "loopback"],
	["10.0.0.4", "private"],
	["172.16.0.1", "private"],
	["172.31.255.254", "private"],
	["192.168.1.1", "private"],
	["169.254.169.254", "link-local, cloud metadata"],
	["100.64.0.1", "carrier-grade NAT"],
	["100.127.255.254", "carrier-grade NAT, its last address"],
	["0.0.0.0", "this network"],
	["0.1.2.3", "this network"],
	["192.0.0.1", "IETF protocol assignments"],
	["192.0.0.8", "IETF protocol assignments"],
	["192.0.2.1", "documentation"],
	["198.51.100.7", "documentation"],
	["203.0.113.9", "documentation"],
	["198.18.0.1", "benchmarking"],
	["198.19.255.254", "benchmarking, the /15's last address"],
	["192.88.99.1", "6to4 relay anycast"],
	["224.0.0.1", "multicast"],
	["239.255.255.250", "multicast"],
	["240.0.0.1", "reserved"],
	["255.255.255.255", "broadcast"],
	["::", "unspecified"],
	["0:0:0:0:0:0:0:0", "unspecified, spelled out"],
	["::1", "loopback"],
	["[::1]", "loopback, in brackets"],
	["0::1", "loopback, spelled another way"],
	["0:0:0:0:0:0:0:1", "loopback, spelled out"],
	["::127.0.0.1", "IPv4-compatible"],
	["::7f00:1", "IPv4-compatible, as URL parsing writes it"],
	["::8.8.8.8", "IPv4-compatible, even of a public address"],
	["::ffff:127.0.0.1", "IPv4-mapped"],
	["::ffff:7f00:1", "IPv4-mapped, as URL parsing writes it"],
	["[::ffff:a9fe:a9fe]", "IPv4-mapped cloud metadata, in brackets"],
	["0:0:0:0:0:ffff:7f00:1", "IPv4-mapped, spelled out"],
	["0:0:0:0:0:ffff:127.0.0.1", "IPv4-mapped, spelled out with a dotted quad"],
	["::FFFF:10.0.0.1", "IPv4-mapped, in capitals"],
	["::ffff:0:127.0.0.1", "SIIT"],
	["::ffff:0:7f00:1", "SIIT, as URL parsing writes it"],
	["::ffff:0:808:808", "SIIT, even of a public address"],
	["64:ff9b::127.0.0.1", "NAT64 of loopback"],
	["64:ff9b::7f00:1", "NAT64 of loopback, as URL parsing writes it"],
	["64:ff9b::a9fe:a9fe", "NAT64 of cloud metadata"],
	["64:ff9b::c0a8:101", "NAT64 of a private address"],
	["64:ff9b:1::808:808", "local-use NAT64"],
	["64:ff9b:1::1", "local-use NAT64"],
	["2002:7f00:1::", "6to4 of loopback"],
	["2002:a9fe:a9fe::1", "6to4 of cloud metadata"],
	["2002:808:808::1", "6to4, even of a public address"],
	["2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo"],
	["2001::1", "Teredo"],
	["2001:db8::1", "documentation"],
	["2001:db8:ffff:ffff::1", "documentation"],
	["3fff::1", "documentation"],
	["fc00::1", "unique-local"],
	["fd12:3456::1", "unique-local"],
	["fe80::1", "link-local"],
	["fe90::1", "link-local"],
	["febf::1", "link-local, the /10's last"],
	["fec0::1", "site-local"],
	["ff02::1", "multicast"],
	["ff05::1:3", "multicast"],
	["fe80::1%eth0", "a zone id"],
	["2606:4700:4700::1111%eth0", "a zone id, on a public address"],
	["1:2:3:4:5:6:7:8::", "a colon, but no address"],
];

/** Public addresses, and names: a name is not judged here, only what it resolves to. */
const PUBLIC: Array<[string, string]> = [
	["1.1.1.1", "public"],
	["8.8.8.8", "public"],
	["93.184.216.7", "public"],
	["100.63.255.255", "just below carrier-grade NAT"],
	["100.128.0.0", "just above carrier-grade NAT"],
	["172.15.255.255", "just below 172.16.0.0/12"],
	["172.32.0.0", "just above 172.16.0.0/12"],
	["198.17.255.255", "just below benchmarking"],
	["198.20.0.0", "just above benchmarking"],
	["223.255.255.255", "just below multicast"],
	["2606:4700:4700::1111", "public"],
	["[2606:4700:4700::1111]", "public, in brackets"],
	["2a00:1450:4001:81c::200e", "public"],
	["2a00:1450::1", "public"],
	["2001:4860:4860::8888", "public"],
	["2001:200::1", "public, just past the IETF block"],
	["::ffff:808:808", "IPv4-mapped public"],
	["::ffff:8.8.8.8", "IPv4-mapped public, with a dotted quad"],
	["64:ff9b::808:808", "NAT64 of a public address"],
	["64:ff9b::1.1.1.1", "NAT64 of a public address, with a dotted quad"],
	["example.com", "a name"],
	["fcbank.example.com", "a name that starts like unique-local"],
	["fdic.example.com", "a name that starts like unique-local"],
	["1.2.3.4.nip.io", "a name that starts like an address"],
];

describe("rss ssrf", () => {
	it("refuses every address that is not public", () => {
		for (const [ip, what] of NOT_PUBLIC) assert.equal(isPrivateIp(ip), true, `${ip}: ${what}`);
	});

	it("allows public addresses, and leaves a name to its lookup", () => {
		for (const [ip, what] of PUBLIC) assert.equal(isPrivateIp(ip), false, `${ip}: ${what}`);
	});

	it("refuses a URL whose host is such an address, in the form URL parsing gives it", () => {
		for (const url of [
			"http://[::127.0.0.1]/",
			"http://[::ffff:127.0.0.1]/",
			"http://[::ffff:0:127.0.0.1]/",
			"http://[64:ff9b::169.254.169.254]/",
			"http://[2002:a9fe:a9fe::]/",
			"http://[2001:db8::1]/",
			"http://[ff02::1]/",
			"http://198.18.0.1/",
			"http://0x7f.1/",
			"http://localhost/feed",
			"file:///etc/passwd",
		]) {
			assert.throws(() => assertPublicHttpUrl(url), RssFetchError, url);
		}
		for (const url of ["https://8.8.8.8/", "https://[2606:4700:4700::1111]/", "https://fdic.example.com/feed"]) {
			assert.equal(assertPublicHttpUrl(url).href, url);
		}
	});
});

/** A stand-in server that answers every request with `status`, `headers` and `body`. */
const answers =
	(status: number, headers: Record<string, string> = {}, body: Uint8Array | string = "") =>
	(_req: IncomingMessage, res: ServerResponse) => {
		res.writeHead(status, headers);
		res.end(body);
	};

/** Passes when `err` refused the address for `because`. */
const refusedFor = (because: RefusedBecause) => (err: unknown) => {
	assert.ok(err instanceof PublicUrlRefused, `refused, not ${String(err)}`);
	assert.ok(err instanceof RssFetchError, "still an RssFetchError for feed and website callers");
	assert.equal(err.because, because);
	return true;
};

/**
 * The TLS server name (SNI) a ClientHello carries, or null. After the record
 * header (5), handshake header (4), version (2) and random (32) come the
 * session id, cipher suites and compression methods, each after its length,
 * then the extensions; server_name is extension 0.
 */
function serverNameIn(hello: Buffer): string | null {
	let at = 5 + 4 + 2 + 32;
	at += 1 + hello[at];
	at += 2 + hello.readUInt16BE(at);
	at += 1 + hello[at];
	const end = at + 2 + hello.readUInt16BE(at);
	at += 2;
	while (at + 4 <= end) {
		const type = hello.readUInt16BE(at);
		const length = hello.readUInt16BE(at + 2);
		// The list's length (2), the name's type (1), its length (2), the name.
		if (type === 0) return hello.subarray(at + 9, at + 9 + hello.readUInt16BE(at + 7)).toString("latin1");
		at += 4 + length;
	}
	return null;
}

/** A local TCP server, on 127.0.0.1, for the length of `fn`. */
async function withTcpServer<T>(onSocket: (socket: Socket) => void, fn: (port: number) => Promise<T>): Promise<T> {
	const open = new Set<Socket>();
	const server = createTcpServer((socket) => {
		open.add(socket);
		socket.on("error", () => {});
		onSocket(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		return await fn((server.address() as AddressInfo).port);
	} finally {
		for (const socket of open) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

describe("requests to an address a user supplied", () => {
	it("go to the address checked, not to a second lookup's answer", async () => {
		await withStandInNet(
			answers(200, { "content-type": "application/rss+xml" }, RSS2),
			// Public to the check, loopback a moment later: DNS rebinding.
			{ "feeds.example.test": (nth) => (nth === 1 ? ["93.184.216.7"] : ["127.0.0.1"]) },
			async (s) => {
				const res = await requestPublicUrl("http://feeds.example.test/rss.xml", {}, s.net);
				assert.equal(res.status, 200);
				assert.equal(await res.text(), RSS2);
				assert.deepEqual(s.lookups, ["feeds.example.test"], "looked up once");
				assert.deepEqual(s.connects.map((c) => c.addresses), [[{ address: "93.184.216.7", family: 4 }]]);
				// The next request looks the name up again, and that answer is refused.
				await assert.rejects(requestPublicUrl("http://feeds.example.test/rss.xml", {}, s.net), refusedFor("private"));
				assert.equal(s.connects.length, 1, "loopback was never connected to");
			},
		);
	});

	it("keep the URL's host in the Host header and as the TLS server name", async () => {
		const both: PinnedAddress[] = [
			{ address: "151.101.1.9", family: 4 },
			{ address: "2606:4700::9", family: 6 },
		];
		await withStandInNet(answers(204), { "media.example.test": ["151.101.1.9", "2606:4700::9"] }, async (s) => {
			await requestPublicUrl(
				"https://media.example.test:8443/a/b.mp4?sig=1",
				{ method: "HEAD", headers: { Range: "bytes=0-0" } },
				s.net,
			);
			const plain = await requestPublicUrl("https://media.example.test/c.mp4#t=5", {}, s.net);
			assert.equal(plain.url, "https://media.example.test/c.mp4", "the answer's URL, as fetch gives it: no fragment");
			await requestPublicUrl("http://[2606:4700:4700::1111]/d", {}, s.net);
			const sockets: PinnedTarget[] = [
				{ addresses: both, port: 8443, hostname: "media.example.test", tls: true },
				{ addresses: both, port: 443, hostname: "media.example.test", tls: true },
				{ addresses: [{ address: "2606:4700:4700::1111", family: 6 }], port: 80, hostname: "2606:4700:4700::1111", tls: false },
			];
			assert.deepEqual(s.connects, sockets);
			assert.deepEqual(
				s.asked.map((a) => [a.method, a.path, a.headers.host, a.headers.range]),
				[
					["HEAD", "/a/b.mp4?sig=1", "media.example.test:8443", "bytes=0-0"],
					["GET", "/c.mp4", "media.example.test", undefined],
					["GET", "/d", "[2606:4700:4700::1111]", undefined],
				],
			);
			assert.deepEqual(s.lookups, ["media.example.test", "media.example.test"], "an IP address is not looked up");
			const sent = s.asked[0].headers;
			assert.deepEqual(
				[sent.accept, sent["user-agent"], sent["accept-encoding"], sent.connection],
				["*/*", "node", "identity", "close"],
			);
		});
	});

	it("refuse a host whose addresses are public and private both, before connecting", async () => {
		await withStandInNet(
			answers(200),
			{
				"mixed.example.test": ["93.184.216.7", "10.0.0.8"],
				"v6.example.test": ["2606:4700::1", "fe80::1"],
				// What a name can answer that no host-name check sees: NAT64 of cloud metadata, 6to4, documentation.
				"nat64.example.test": ["93.184.216.7", "64:ff9b::a9fe:a9fe"],
				"6to4.example.test": ["2002:a00:1::1"],
				"doc.example.test": ["203.0.113.7"],
			},
			async (s) => {
				for (const name of ["mixed", "v6", "nat64", "6to4", "doc"]) {
					await assert.rejects(requestPublicUrl(`https://${name}.example.test/feed`, {}, s.net), refusedFor("private"), name);
				}
				assert.deepEqual(s.connects, []);
			},
		);
	});

	it("refuse a private address, a local name or a URL that is not public http(s), with no lookup", async () => {
		await withStandInNet(answers(200), {}, async (s) => {
			const cases: Array<[string, RefusedBecause]> = [
				["http://127.0.0.1/", "private"],
				["http://10.1.2.3/feed", "private"],
				["http://172.16.0.1/", "private"],
				["http://192.168.1.1/", "private"],
				["http://100.64.0.1/", "private"],
				["http://169.254.169.254/latest/meta-data/", "private"],
				["http://0.0.0.0/", "private"],
				["http://[::1]/", "private"],
				["http://[::ffff:127.0.0.1]/", "private"],
				["http://[::ffff:a9fe:a9fe]/", "private"],
				["http://[fd00::1]/", "private"],
				["http://[fe80::1]/", "private"],
				["http://localhost:3000/", "private"],
				["http://metadata.google.internal/", "private"],
				["http://user:pw@93.184.216.7/feed", "credentials"],
				["ftp://93.184.216.7/feed", "not-http"],
				["file:///etc/passwd", "not-http"],
				["not a url", "invalid"],
			];
			for (const [url, because] of cases) {
				await assert.rejects(requestPublicUrl(url, {}, s.net), refusedFor(because), url);
			}
			assert.deepEqual([s.lookups, s.connects], [[], []]);
			await assert.rejects(requestPublicUrl("https://nowhere.example.test/", {}, s.net), refusedFor("unresolved"));
			assert.deepEqual([s.lookups, s.connects], [["nowhere.example.test"], []]);
		});
	});

	it("fail, and do not wait for the caller's signal, when the socket closes with no answer", { timeout: 5_000 }, async () => {
		const answers = [
			// A 101 to a request that asked for no upgrade: Node hands on no response.
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
			// Nothing at all.
			"",
		];
		for (const answer of answers) {
			await withTcpServer(
				(socket) => {
					socket.once("data", () => (answer ? socket.end(answer) : socket.end()));
				},
				async (port) => {
					await assert.rejects(
						requestPublicUrl("http://93.184.216.7/", {}, { connect: () => connectTcp(port, "127.0.0.1") }),
						{ name: "TypeError", message: "fetch failed" },
						JSON.stringify(answer),
					);
				},
			);
		}
	});

	it("open their socket only to the addresses given: connectPinned asks no resolver", async () => {
		// .test names never resolve, so a lookup of its own would fail here.
		await withTcpServer(
			(socket) => socket.end(),
			async (port) => {
				const socket = connectPinned({
					addresses: [{ address: "127.0.0.1", family: 4 }],
					port,
					hostname: "nowhere.example.test",
					tls: false,
				}) as Socket;
				await new Promise<void>((resolve, reject) => {
					socket.once("connect", resolve);
					socket.once("error", reject);
				});
				assert.equal(socket.remoteAddress, "127.0.0.1");
				socket.destroy();
			},
		);
	});

	it("send the host name as the TLS server name, and none for an IP address", async () => {
		const names: Array<string | null> = [];
		await withTcpServer(
			(socket) => {
				let hello = Buffer.alloc(0);
				socket.on("data", (chunk: Buffer) => {
					hello = Buffer.concat([hello, chunk]);
					if (hello.length >= 5 && hello.length >= 5 + hello.readUInt16BE(3)) {
						names.push(serverNameIn(hello));
						socket.destroy();
					}
				});
			},
			async (port) => {
				for (const hostname of ["media.example.test", "127.0.0.1"]) {
					const socket = connectPinned({ addresses: [{ address: "127.0.0.1", family: 4 }], port, hostname, tls: true });
					await new Promise<void>((resolve) => {
						socket.once("error", () => resolve());
						socket.once("close", () => resolve());
					});
					socket.destroy();
				}
			},
		);
		assert.deepEqual(names, ["media.example.test", null]);
	});

	it("fetchPublicFeed follows a redirect only after checking where it leads", async () => {
		await withStandInNet(
			(req, res) => {
				if (req.headers.host === "old.example.test") {
					res.writeHead(301, { location: "https://new.example.test/feed.xml" });
					res.end();
				} else {
					answers(200, { "content-type": "application/rss+xml", etag: '"v2"' }, RSS2)(req, res);
				}
			},
			{ "old.example.test": ["93.184.216.7"], "new.example.test": ["151.101.1.9"] },
			async (s) => {
				const out = await fetchPublicFeed({ url: "https://old.example.test/rss", net: s.net });
				assert.deepEqual(
					[out.status, out.body, out.finalUrl, out.etag],
					[200, RSS2, "https://new.example.test/feed.xml", '"v2"'],
				);
				assert.deepEqual(s.connects.map((c) => c.addresses[0].address), ["93.184.216.7", "151.101.1.9"]);
				assert.equal(s.asked[0].headers["user-agent"], "ExtensibleContentRSS/1.0");
			},
		);
		await withStandInNet(
			answers(302, { location: "http://169.254.169.254/latest/meta-data/" }),
			{ "old.example.test": ["93.184.216.7"] },
			async (s) => {
				await assert.rejects(fetchPublicFeed({ url: "https://old.example.test/rss", net: s.net }), {
					message: "That host is not allowed",
					status: 422,
				});
				assert.equal(s.asked.length, 1, "the redirect's address was never asked");
			},
		);
		await withStandInNet(
			answers(302, { location: "/again" }),
			{ "loop.example.test": (nth) => (nth === 1 ? ["93.184.216.7"] : ["127.0.0.1"]) },
			async (s) => {
				await assert.rejects(fetchPublicFeed({ url: "https://loop.example.test/rss", net: s.net }), {
					message: "That host is not allowed",
				});
				assert.deepEqual(s.connects.map((c) => c.addresses[0].address), ["93.184.216.7"]);
			},
		);
	});

	it("fetchPublicFeed keeps its messages for an address refused or not resolved", async () => {
		await withStandInNet(answers(200), {}, async (s) => {
			await assert.rejects(fetchPublicFeed({ url: "http://127.0.0.1/feed", net: s.net }), {
				message: "That host is not allowed",
				status: 422,
			});
			await assert.rejects(fetchPublicFeed({ url: "https://nowhere.example.test/feed", net: s.net }), {
				message: "Could not resolve the feed host",
				status: 422,
			});
			await assert.rejects(fetchPublicFeed({ url: "ftp://93.184.216.7/feed", net: s.net }), {
				message: "Feed URL must be http or https",
			});
			assert.deepEqual(s.connects, []);
		});
	});

	it("fetchPublicFeed reads a feed the server compressed although asked not to", async () => {
		for (const [coding, packed] of [
			["gzip", gzipSync(RSS2)],
			["br", brotliCompressSync(RSS2)],
		] as const) {
			await withStandInNet(
				answers(200, { "content-encoding": coding, "content-type": "application/rss+xml" }, packed),
				{ "feeds.example.test": ["93.184.216.7"] },
				async (s) => {
					const out = await fetchPublicFeed({ url: "https://feeds.example.test/rss", net: s.net });
					assert.equal(out.body, RSS2, coding);
					assert.equal(s.asked[0].headers["accept-encoding"], "identity");
				},
			);
		}
	});

	it("fetchPublicFeed passes a 304 on, and hangs up on a feed over its cap", async () => {
		const names = { "feeds.example.test": ["93.184.216.7"] };
		await withStandInNet(answers(304, { etag: '"v1"' }), names, async (s) => {
			const out = await fetchPublicFeed({ url: "https://feeds.example.test/rss", etag: '"v1"', net: s.net });
			assert.deepEqual([out.status, out.body, out.etag], [304, "", '"v1"']);
			assert.equal(s.asked[0].headers["if-none-match"], '"v1"');
		});
		let hungUp = false;
		await withStandInNet(
			(_req, res) => {
				res.on("close", () => {
					hungUp = true;
				});
				res.writeHead(200, { "content-length": "1000" });
				res.write("x".repeat(10));
			},
			names,
			async (s) => {
				await assert.rejects(fetchPublicFeed({ url: "https://feeds.example.test/rss", maxBytes: 100, net: s.net }), {
					message: "Feed is larger than 1 KB",
				});
				await waitFor(() => hungUp);
			},
		);
	});

	it("fetchPublicFeed times out a lookup or an answer that never comes", async () => {
		await assert.rejects(
			fetchPublicFeed({
				url: "https://slow.example.test/rss",
				timeoutMs: 30,
				net: { lookup: () => new Promise(() => {}) },
			}),
			{ message: "Feed request timed out", status: 504 },
		);
		await withStandInNet(
			() => {},
			{ "slow.example.test": ["93.184.216.7"] },
			async (s) => {
				await assert.rejects(fetchPublicFeed({ url: "https://slow.example.test/rss", timeoutMs: 30, net: s.net }), {
					message: "Feed request timed out",
					status: 504,
				});
			},
		);
	});
});

describe("rss executor + kit", () => {
	it("normalizes Rss source ids and unselects rss: kit keys on delete", () => {
		const n = normalizeSelectedFileSource("Rss", "abc");
		assert.equal(n.provider, "Rss");
		assert.equal(n.sourceId, rssSourceId("abc"));
		const feedId = "feed-1";
		const key = selectedFileCompositeKey(rssSourceId(feedId), "item-1");
		const files = {
			[key]: {
				fileId: "item-1",
				sourceId: rssSourceId(feedId),
				provider: "Rss",
				name: "Ep",
			},
			other: {
				fileId: "x",
				sourceId: "__shared_storage__",
				provider: "SharedStorage",
				name: "Keep",
			},
		};
		const next = omitSelectedFilesForSource(files, rssSourceId(feedId), "Rss");
		assert.equal(next[key], undefined);
		assert.ok(next.other);
	});

	it("text/plain RSS rows are not footage", () => {
		assert.equal(
			isRssFootageFile({
				provider: "Rss",
				contentType: "text/plain",
				url: undefined,
			}),
			false,
		);
		assert.equal(
			isRssFootageFile({
				provider: "Rss",
				contentType: "audio/mpeg",
				url: "https://cdn.example.com/a.mp3",
			}),
			true,
		);
		assert.equal(
			isSelectedFootageFile({
				provider: "HighLevel",
				contentType: "video/mp4",
			}),
			true,
		);
		assert.equal(
			isSelectedFootageFile({
				provider: "Rss",
				contentType: "text/plain",
			}),
			false,
		);
	});
});
