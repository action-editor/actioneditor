# Host protocol, version 1

A **host** is an external program that opens the hosted Action Editor for its own users: a
WordPress site with the Action Editor plugin, and later a Framer site, a Shopify store or another
developer's app. This page is the wire contract between a host and an Action Editor install
(actioneditor.com, an AI Studio install or a self-hosted one). The code lives in
`integrations/hosts/`.

Every rule here is enforced on the Action Editor side. A host that breaks one gets a refusal, not
a degraded session.

## Parties and trust

| Party | Holds | Can |
|---|---|---|
| The **host** (for example a WordPress site) | An Ed25519 key pair. The secret key never leaves the host. | Sign launch tokens and link tokens for its users. Answer one proof request at connect time. |
| The **owner** | An Action Editor account. | Connect the host to that account (OAuth, scope `host:connect`), set its account mode, role policy and site billing, disconnect it. |
| A **host user** | An account on the host, nothing on Action Editor. | Open the editor from the host. With the owner's permission, link their own Action Editor account. |
| **Action Editor** | The host's public key, the connection's settings, a ledger. | Verify tokens, issue a narrow host session, run cloud work on the account that pays. |

Action Editor never calls the host except for the single proof request at connect or re-key time
("pull, not push"). Nothing a host sends ever signs anyone in to Action Editor: a host session is
not a login and is accepted only by the routes listed below.

## Host apps

Each kind of host is a **host app**, registered in `integrations/hosts/apps.ts` (later the
`host_apps` table, for third-party apps). A host app fixes:

| Field | Meaning |
|---|---|
| `id` | `[a-z0-9][a-z0-9-]{1,39}`, for example `wordpress`. Sent as `host_app` when connecting and as `app` in every token. |
| `authMethod` | How a connection proves who it is. Version 1 implements `site_key`. `platform_token` (a platform such as Shopify vouches for the store) and `oauth_user` are reserved. |
| External id | What identifies one host of this app, normalised by the app. For WordPress: the site's home URL with the scheme and host in lower case, no default port, no query or fragment, no trailing slash. |
| Proof URL | Where the proof request goes (`site_key` only). For WordPress: `{site_url}/?rest_route=/action-editor/v1/proof&c=…&n=…`. |
| Proof meta | Facts from the proof answer that are kept on the connection. For WordPress: `blog_id`. |

## 1. Connect

The owner authorises the host through Action Editor's OAuth server with the scope `host:connect`.
The host then calls:

```
POST /api/hosts/connections
Authorization: Bearer <access token with host:connect>
Content-Type: application/json

{
  "host_app": "wordpress",
  "site_url": "https://blog.example.com",
  "public_key": "<standard base64 of the raw 32-byte Ed25519 public key>",
  "proof_nonce": "<22–128 chars of [A-Za-z0-9_-], random, kept by the host for a few minutes>",
  "name": "My Blog",                                  // optional, ≤ 100 chars
  "account_mode": "site" | "site_plus_own" | "own",   // optional, default "site_plus_own"
  "role_policy": { "author": { "monthlyCredits": 50 }, "default": { "monthlyCredits": 5 } },  // optional
  "site_billing": false,                              // optional, default false
  "rotation_signature": "<base64url>"                 // only when re-keying, see below
}
```

The answer is `201` for a new connection and `200` for an update:

```
{ "connectionId", "hostAppId", "externalId", "name", "accountMode", "siteBilling", "rolePolicy",
  "created", "verified", "proofError", ... }
```

Keep `connectionId`: it is `iss` in every token.

- **`site_billing` is off unless the owner turns it on.** While it is off, no launch gets the
  `site` tier: users work free, or on their own linked accounts where the account mode allows it.
- **`account_mode`:**
  - `site`: users may use the owner's account (if site billing is on), never their own.
  - `site_plus_own`: users may use either.
  - `own`: users may use only their own linked accounts.

### The proof request

Before a new key or a new owner is accepted, Action Editor sends one request to the host. It is a
GET with no body, no cookies and no redirects followed, has a 5 s deadline, accepts at most
16 KiB, and goes only to a public address on port 443 or 8443:

```
GET <proof URL>?c=<challenge>&n=<proof_nonce>
```

- `c` is 43 characters of base64url (32 random bytes), fresh for each request.
- `n` is the `proof_nonce` from the host's own POST.

The host must answer **only** when `n` matches a connect it started itself, and only with that
pending key. Otherwise the proof route becomes a public oracle that anyone could use to take the
host over. The answer:

```
200 { "sig": "<base64url Ed25519 signature>", "public_key": "<as POSTed>", "site_url": "<home URL>", ...app facts }
```

The signature is made with the **pending** secret key over the UTF-8 bytes of:

```
"ae-host-proof-v1\n" + c + "\n" + site_url + "\n" + public_key
```

Action Editor accepts the answer only when all of these hold:

- `site_url` normalises to the address being connected;
- `public_key` equals the key being registered;
- the signature verifies against that key.

If the host cannot be reached, it connects **unverified**. Unverified hosts get the free tier only
(and the site tier when site billing is on), and nobody can link their own account to them.

### Re-keying without a request

A host that still holds its current key can re-key by sending `rotation_signature`: a base64url
Ed25519 signature, made with the **current** key, over:

```
"ae-host-rotate-v1\n" + connection_id + "\n" + site_url + "\n" + new_public_key
```

### Disconnect

`DELETE /api/hosts/connections` with `{ "connectionId" }` and the same bearer token. A
disconnected host's tokens are refused from that moment on.

## 2. Launch

When a user opens the editor, the host mints a **launch token** and puts it in the editor
address's fragment. The fragment never reaches any server.

```
https://<editor origin>/host/editor#rest=<host REST base>&token=<host's own session for its REST routes>&site=<name>&launch=<launch token>
```

A launch token is `base64url(JSON payload) + "." + base64url(Ed25519 signature)`, with no padding.
The signature covers the ASCII bytes of the first segment exactly as sent, so neither side has to
canonicalise JSON.

| Claim | Type | Rule |
|---|---|---|
| `app` | string | The host app id. Must match the connection's. |
| `iss` | string | The `connectionId`. |
| `url` | string | The host's address. Must normalise to the connection's external id, so that a copy of the host on another address (a staging site, a clone) cannot sign as the original. |
| `sub` | string | The host's id for the user: 1–128 printable ASCII characters, no spaces. WordPress sends the user id in decimal. `"0"` means a visitor who is not logged in. |
| `role` | string | The user's main role on the host. |
| `caps` | string[] | The plugin capabilities the user holds: `actioneditor_use`, `actioneditor_use_cloud`, `actioneditor_upload`, `actioneditor_manage`. |
| `tier` | `"free"` \| `"site"` \| `"own"` | The tier requested. The server may grant a lower one. |
| `aud` | string | The editor's origin, for example `https://www.actioneditor.com`. |
| `iat`, `exp` | number | Unix seconds. `exp` is at most 300 s after `iat`. |
| `jti` | string | 16–128 characters of `[A-Za-z0-9_-]`. Each token works once. |
| `purpose` | `"launch"` \| `"link"` | Optional; `"launch"` when absent. A token is accepted only for its own purpose. |
| `name` | string | Optional, `link` tokens only: the user's display name, shown on the confirm page. |

The editor page posts the token once, from its own origin:

```
POST /api/hosts/launch    { "token": "<launch token>" }

200 { "hostAppId", "connectionId", "externalId", "label",
      "tier", "requestedTier", "hostUser": { "id", "role", "caps" },
      "linked", "payer": "site_owner" | "linked_user" | null,
      "session", "sessionToken"?, "sessionHeader"?: "x-ae-host-session", "sessionExpiresAt"?,
      "linkAllowed"?, "verified"?, "accountMode"? }
```

Refusals:

- `400`: `malformed`, `invalid_request`.
- `401`: `unknown_site`, `site_revoked`, `bad_signature`, `wrong_audience`, `expired`,
  `not_yet_valid`, `lifetime_too_long`, `bad_claims`, `bad_public_key`, `replayed`, `wrong_app`,
  `wrong_site_url`.
- `403`: the request came from another origin.

**Which tier is granted.** The server grants a lower tier than the one requested in these cases:

- `site` needs site billing to be on, and an account mode other than `own`.
- `own` needs all of these:
  - the account mode allows it;
  - the connection is verified;
  - the user is linked;
  - the user is signed in (not a visitor).

Whatever the granted tier, the work runs on that account's plan. The account that pays is the one
whose limits apply (Part C of the plan).

## 3. The host session

A signed-in user (`sub` not `"0"`) on a launch gets `sessionToken`, a host session good for at most
a few hours. The editor sends it in the `x-ae-host-session` header, and **only** to the
same-origin routes that accept it (`integrations/hosts/cloud-routes.ts`):

- `GET /api/hosts/session`: the role's credit for this month.
- `POST /api/hosts/link/start`: start own-account linking.
- `POST`/`GET /api/source-transcribe/offload`: cloud transcription of a file the host serves.
- `GET`/`DELETE /api/mcp/jobs/<job uuid>`: status and cancel of a job this session started.

Any other route ignores the header. Every request rechecks the session against the live
connection, so a revoked host, a re-keyed host, a changed account mode or site billing turned off
ends the session at once.

Cloud work started under a session is tagged on the job (`mcp_jobs.host_connection_id`,
`host_user_id`). Work on the owner's account is counted in `host_usage` against the role's
`monthlyCredits`.

## 4. Linking a user's own account

Where the account mode allows it and the host is verified, a signed-in host user can link their
own Action Editor account:

1. The host mints a **link token**: a launch token with `"purpose": "link"`, minted at the moment
   the user presses the button, from a host route that checks that user's own session.
2. The editor posts it to `POST /api/hosts/link/start` and gets back a single-use code, good for
   60 seconds.
3. The editor submits that code in a form to a **new top-level window**, never a frame. The server
   binds the request to that browser with the `ae_host_link` cookie.
4. On `/host/link` the person signs in to Action Editor, sees the host's address, the user's name
   and role and a plain warning, types the host's address, and confirms.
5. The next launch with `tier: "own"` runs on that account.

Nothing that can confirm a link is ever put in a URL. Either side can undo a link:

- the account, with `DELETE /api/hosts/link` (`GET /api/hosts/links` lists its links);
- the owner, with `GET`/`DELETE /api/hosts/connections/links` (scope `host:connect`).

## Adding a host app

A new `site_key` host app needs three things:

1. An entry in `integrations/hosts/apps.ts` with its id, external-id normaliser, proof URL and
   proof meta, plus a `host_apps` row in a migration.
2. A host-side plugin that keeps its key pair, answers the proof route, and mints launch and link
   tokens with its `app` id.
3. A browser side under `integrations/<app>/` that installs the editor's `external` host group
   (`packages/editor-host`): where projects and media live on that host, and where exports go.

Nothing in `integrations/hosts/` changes for a new app of an existing auth method.

## Versioning

The `v1` in `ae-host-proof-v1`, `ae-host-rotate-v1` and the session prefix `aehs1` is this
protocol's version. A breaking change gets new prefixes, and the server accepts both versions for a
published overlap period.
