# Webhook publisher

Posting to an https address of the person's own, as signed JSON. One of the app's publishers:
core `lib/posting` decides what is posted, records it in the one post history
(`publish_receipts`) and enforces the queue's rules; this plugin only sends the request below
and reads the answer. It is for the long tail (Zapier, Make, n8n, a vendor's shim, your own
script) without a plugin per vendor.

**Own addresses only.** This install holds no key. Nothing needs setting up for the plugin to be
offered; a `SOCIAL_PUBLISHERS` list without `webhook-publisher` removes it.

**Posts now only.** A webhook cannot hold a post until a time, and core does not yet fire such
posts itself (plan decision D6), so the publisher declares `scheduling.supported: false`: the
queue, the composer and agents refuse a later time for a webhook account instead of sending it
early. When D6 is built, set `supported` back and nothing else here changes.

## What a person does

1. In Settings → Keys, under Webhook, enters the **address** (https, on the public internet) and
   a **signing secret** they make up (16 to 256 characters, no spaces).
2. Both are stored encrypted in `publisher_connections` and never shown again. The address is
   treated as a secret too (a Zapier hook address is its own password): only its host name is
   shown. Nothing is sent when it is saved; the first request is the first post.
3. One account appears, on the platform `webhook`, named after the host. It is picked like any
   other account. Where the post ends up is the receiver's business.

## The request

```
POST <your address>
Content-Type: application/json
User-Agent: ActionEditor-Webhook/1
X-AE-Signature: sha256=<hex>
X-AE-Timestamp: <Unix seconds>
X-AE-Idempotency-Key: <stable for one intent to post>
```

```json
{
  "version": 1,
  "event": "post.publish",
  "timestamp": 1797379200,
  "idempotencyKey": "…",
  "account": { "id": "9a1b…", "platform": "webhook" },
  "post": {
    "platform": "webhook",
    "caption": "The body as posted, hashtags appended\n\n#one #two",
    "text": "The body before the hashtag line",
    "hashtags": ["#one", "#two"],
    "title": "Never empty",
    "media": [{ "url": "https://…/clip.mp4", "mime": "video/mp4", "kind": "video" }],
    "options": {},
    "aiGenerated": false
  }
}
```

`post` is core's `ResolvedPost` (`lib/posting/types.ts`): every rule (required text, per-account
overrides, title fallbacks) is already applied. `media` may be empty (a text post). Fetch the
media when the request arrives: its address is not promised to last. New fields may be added to
the body; `version` changes only when one is removed or changes meaning.

The request times out after 15 seconds and is **never sent twice** by this app: with no answer in
time the post is recorded as "not known whether it was posted". A redirect is not followed.
Answer quickly and do slow work afterwards; use `X-AE-Idempotency-Key` to ignore a repeat you
caused yourself (a Zapier replay).

## Checking the signature

`X-AE-Signature` is `sha256=` followed by the hex HMAC-SHA256 of the **raw request body** (the
bytes as received, before any JSON parsing), keyed with your signing secret. `timestamp` in the
body repeats `X-AE-Timestamp`, so it is covered by the signature: refuse a request whose
timestamp is more than a few minutes old.

```js
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const SECRET = process.env.AE_WEBHOOK_SECRET;

createServer((req, res) => {
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		const raw = Buffer.concat(chunks); // the raw bytes, not a re-serialized object
		const expected = Buffer.from(`sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`);
		const given = Buffer.from(String(req.headers["x-ae-signature"] ?? ""));
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
			res.writeHead(401).end();
			return;
		}
		const body = JSON.parse(raw.toString("utf8"));
		if (Math.abs(Date.now() / 1000 - body.timestamp) > 300) {
			res.writeHead(401).end(); // too old: a replay
			return;
		}
		// …post body.post wherever it goes…
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "your-id-for-it", url: "https://example.com/the-post", status: "published" }));
	});
}).listen(8080);
```

A known vector, to test a verifier: secret `whsec_test_0123456789abcdef`, body `{"hello":"world"}`
gives `sha256=2f3d9684e5b3b318da822c57f3904835eec777571bd625d00897f7b7efed89c9` (checked by
`test/posting-webhook.test.ts`).

## The answer

| Answer | Recorded as |
|---|---|
| Any 2xx | Published. The body is optional (plain text is fine). |
| 2xx with `{ "status": "accepted" }` | Accepted: taken, not yet out. Nothing asks again later. |
| 2xx with `{ "status": "failed", "message": "…" }` | Failed, with your message (300 characters at most). |
| 401 or 403 | Failed: "check the signing secret". |
| 429 | Failed: rate limited. |
| 3xx | Failed: redirects are not followed. Give the final address. |
| Anything else | Failed. |
| No answer in 15 seconds | Not known. Never sent again. |

In a 2xx JSON body, `id` (a string or number, your id for the post) and `url` (an http(s) link
to it) are kept on the receipt and shown in the post history. At most 64 KB of an answer is read.

## What is refused (SSRF)

The address is the person's, so it is checked when it is saved **and again on every send**, by
core's guard for user-supplied addresses (`lib/rss/public-url.ts`, `requestPublicUrl`):

- https only; no user name or password in the address;
- no `localhost`, private, loopback, link-local (cloud metadata), carrier-grade NAT or other
  non-public address, by name or by number, IPv4 or IPv6;
- the host name is resolved once, every address it gives must be public, and the connection is
  opened to an address that was checked (no second lookup to rebind);
- a redirect is answered, never followed.

The signing secret, the address and the request body are never logged. The receipt keeps a
line of the caption, the HTTP status and your `id` and `url`, nothing else.

## Files

- `send.ts`: the body, the signature, the checked request, what an answer means. Pure except `sendWebhook`.
- `connect.ts`: the two fields a person types, checked; the one account a webhook is.
- `publisher.ts`: the `Publisher` core calls.
- `index.ts`: the only file core imports.
