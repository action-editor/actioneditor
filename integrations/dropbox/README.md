# Dropbox

A storage plugin. Dropbox shared links become linked media,
read in place.

## What works at each level

| Level | Needs | What it reads |
|---|---|---|
| No app | nothing | One public file: its link in `dl=1` form. A public folder: its share page, read for reference imports (`lib/share/folder-files.ts`). Best-effort: it breaks when Dropbox changes the page and sees only what the page holds. |
| Account connection | a Dropbox app (`DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`) and the person's sign-in (Settings → Storage connections) | Any shared link the person can open, through the Dropbox API (`files/list_folder`, `sharing/get_shared_link_file`). Built against Dropbox's documented answers; **not yet tried against the real API**. |

Dropbox's API wants a token even for a public link, so there is no key-only level as Google Drive
has. Without the app, Dropbox sign-in is not offered and pasting a Dropbox folder link as a source
is refused, saying this site cannot read it. With the app but no connection, the person is told to
connect Dropbox in Settings.

A link whose owner turned off downloads is never read, and no-app mode does not work around it.

## Setting up

1. Create a scoped app at <https://www.dropbox.com/developers/apps> (full Dropbox access: a shared
   link can point anywhere).
2. On its Permissions tab tick `account_info.read`, `files.metadata.read`, `files.content.read`,
   `files.content.write` and `sharing.read`. Writing is for a destination (below); a connection
   made before `files.content.write` was asked for still reads links, and choosing it as a
   destination tells the person to connect Dropbox again.
3. Add this site's `https://<host>/api/dropbox/callback` as a redirect URI (and
   `http://localhost:3000/api/dropbox/callback` for local work).
4. Set `DROPBOX_APP_KEY` and `DROPBOX_APP_SECRET`. `DROPBOX_REDIRECT_URI` is only for a site whose
   public address differs from the one requests arrive on.

A new Dropbox app starts in development mode, which caps how many people can link it; apply for
production status in the app console before opening it to everyone.

## Sign-in

`/api/dropbox/auth/start` sends the signed-in person to Dropbox with offline access, and
`/api/dropbox/callback` swaps the code for a refresh token. Who is connecting, where to return
and the redirect address travel in a signed state that expires after 15 minutes. Core stores the
connection encrypted (`storage_connections`); an access token is renewed when it has under five
minutes left, and a connection Dropbox refuses for good is marked "needs connecting again".

Guests are not built yet: they will sign in from their own tab with PKCE (the key only, no secret).

## Saving files there

A person can choose a folder in their Dropbox, in Settings, for what they upload or what they make
(`lib/storage/output-destination.ts`). `writer.ts`:

- the folder is made on the way when missing; saving the choice writes and removes a test file;
- a tab or a box uploads to a temporary upload link (a POST of the bytes, up to 150 MB, with no
  token); the server uploads in one call up to 150 MB, else through an upload session;
- a file of the same name in the folder is replaced, as on S3;
- a file is read through a temporary link that lasts four hours, fetched afresh at each use
  through `/api/storage/output/<token>`.

## Files

- `writer.ts`: `dropboxWriter`, writing to a person's own folder (above). Browser-safe.
- `reader.ts`: the browser-safe API reader and `dropboxStorage`, the provider the registry lists
  (`lib/storage/providers/index.ts`).
- `scrape.ts`: no-app mode: the share-page parser and the `dl=1` rewrite.
- `connect.ts`: `dropboxConnect`: the sign-in address, the code swap and token renewal. Server only.
- `routes/auth/start.ts`, `routes/callback.ts`: the sign-in routes (`app/api/dropbox/*`).
- `index.ts`: what server code imports.

No tables of its own. A pasted link's record is core's `share_links`, and a connection's is core's
`storage_connections` (`lib/storage/connections.ts`).
