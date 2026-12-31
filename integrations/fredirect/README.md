# fRedirect

Short links live in fRedirect (fredirect.com, repo `action-editor/fredirect`), its own app. A
signed-in person presses **Connect fRedirect** (Settings, or the editor's Links tab); fRedirect asks
them to allow it and hands this app an API key on their account. The key is kept sealed with
their account (`user_provider_credentials`, provider `fredirect`) and is only ever sent to
fRedirect, from the server.

What uses it:

- The editor's **Links** tab: list, make, copy, QR and click counts; "Manage in fRedirect" opens
  fRedirect for domains, bio pages, pixels, audiences and sharing.
- The pipeline agent's call-to-action picker (lists links).
- MCP tools `link_list`, `link_domains`, `link_create`, `link_stats`. For everything else, people
  connect fRedirect's own MCP server (`https://fredirect.com/api/mcp?key=…`) to their assistant.

## Setup

1. Make a secret: `openssl rand -hex 32`.
2. In fRedirect's AI Studio secrets, set `CONNECT_CLIENTS` (or add to it):

   ```json
   {"actioneditor": {"name": "Action Editor", "secret": "<the secret>",
     "redirectUris": ["https://<your site's address>/api/fredirect/callback",
                      "http://localhost:3000/api/fredirect/callback"]}}
   ```

   and run fRedirect's own `connect_codes` migration there through its chat.
3. Here, set `FREDIRECT_CLIENT_SECRET` to the same secret (and `FREDIRECT_CLIENT_ID` if the
   client id is not `actioneditor`; `FREDIRECT_ORIGIN` for a copy of fRedirect on another domain).

Every return address a person may connect from must be listed: a site reached on another host
(www., a preview deployment) needs its own entry.

## Several fRedirects, and copies people run

A person may connect any number of fRedirects: this site's (Connect) and copies of fRedirect they
run themselves (its README, "Run your own copy"). Settings lists each one with Manage, Make default
and Disconnect; **Use my own fRedirect** (or **Add another fRedirect** once one is connected) takes
a copy's address and the API token from its link manager. The token is checked with
`GET <address>/api/v1/domains` before it is kept. Nothing is needed on this site or on the copy.

Each fRedirect is one saved connection (`user_provider_credentials`, provider `fredirect`):
`connection` is `''` for this site's fRedirect and the copy's origin for a copy, sealed to that
name, so a key copied to another row does not open. A second token for the same address replaces
the first. One of them is the default (`is_default`; with none picked, this site's, else the
first): the pipeline agent's picker uses it, and so does any request that names none.

- Links tab: a picker above the list when more than one fRedirect works; its domains and links
  come from the one picked (`/api/fredirect/{links,domains}?fredirect=<address>`).
- MCP: `link_list`, `link_create`, `link_stats` and `link_domains` take an optional `fredirect`
  address. `link_domains` without one lists the domains of every connected fRedirect, each with
  the fRedirect it belongs to; `link_create` without one makes the link on whichever fRedirect
  holds `domainId`.
- A refused key (401) marks only that connection "reconnect"; the default moves to one that works.

Requests to a copy go through `requestPublicUrl` (`lib/rss/public-url.ts`): https on the default
port only, every address the name resolves to must be public, the socket opens to an address that
was checked, and a redirect is refused rather than followed, so the token only goes to the host the
person typed. A DELETE is never sent to a copy.

## Without it

No `FREDIRECT_CLIENT_SECRET`: there is no one-click Connect button; Settings says so and opens
**Use my own fRedirect** instead, which still works. Until a person connects one way or the other,
the MCP link tools answer that fRedirect is not connected.

## Disconnect

Disconnect removes one fRedirect and leaves the others. A key Connect made is revoked at this
site's fRedirect (`DELETE /api/connect/token`); a pasted token is only forgotten here, since it is
usually the account's main token. The person can also delete the key in fRedirect; the next call
then marks that connection "reconnect".
