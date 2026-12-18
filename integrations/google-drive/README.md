# Google Drive

A storage plugin. Drive folders and files shared as "Anyone
with the link" become linked media in a person's library, read in place.

## What works at each level

| Level | Needs | What it reads |
|---|---|---|
| No app | nothing | Public folders and files, from Google's own pages (`embeddedfolderview`). Best-effort: no file sizes, a very large folder may come back short, and it breaks when Google changes the page. Server and desktop app only; a browser tab cannot read these pages. |
| API key | `GOOGLE_DRIVE_API_KEY` | Public folders and files through the Drive API: complete listings, sizes, and files whose owner turned off downloads reported as such. With `PUBLIC_GOOGLE_DRIVE_API_KEY`, a guest's tab reads them too. |
| Account connection | a Google OAuth client and the person's sign-in through Google Picker (`drive.file`) | Items shared with the person only: the ones they pick. **Not built yet** (stage 2, D2). Nothing here uses `drive.readonly`, so no CASA assessment is needed. |

A file whose owner turned off downloads is never read, at any level.

## Setting up the key (recommended, free)

An API key is not an app: it needs no review or verification for public files.

1. In a Google Cloud project, turn on the **Google Drive API**.
2. Create an API key restricted to the Drive API and set it as `GOOGLE_DRIVE_API_KEY`. If you
   restrict it to a site, set `GOOGLE_DRIVE_API_REFERER` to that site so the server sends it.
3. For guests, create a second key restricted to this site's HTTP referrers (and
   `http://127.0.0.1:47615` for the desktop app) and set it as `PUBLIC_GOOGLE_DRIVE_API_KEY`.

Google answering "Permission denied on the service" means the key may not call Drive from here
(a browser key used by a server, or the API off), not a private file. A private file answers 404.

Drive's downloads refuse to load in another site's page (`Cross-Origin-Resource-Policy:
same-site`), so the editor gets a linked Drive file's bytes through `/api/share-links/file/…`,
which streams them.

## Saving files in a person's own Drive

A person can connect their own Drive in Settings and choose a folder there for what they upload or
what they make (`lib/storage/output-destination.ts`). This needs an OAuth client, not just a key:

1. In the same Google Cloud project, create an OAuth client of type **Web application**, with
   `https://<host>/api/google-drive/callback` (and `http://localhost:3000/api/google-drive/callback`)
   as redirect URIs. The consent screen asks for the `drive.file` scope plus `openid` and `email`.
2. Set `GOOGLE_DRIVE_CLIENT_ID` and `GOOGLE_DRIVE_CLIENT_SECRET`. Without them Drive is listed in
   Settings as not set up on this site.

`drive.file` lets the app see and change only the files and folders it made: the destination's
folder is one the app makes (by the path the person typed), and nothing else in their Drive is
read. It needs only Google's ordinary app verification, not a security assessment.
The connection does not read shared links; those stay on the
key or Google's pages.

`writer.ts`: a tab or a box uploads to a resumable session the server opened, naming this site as
its origin, so Google answers the tab (one PUT, any size). The file's id is chosen before the
upload. Two files of the same name sit side by side; nothing is replaced. A file is read through
this site with the token (`portable: false`), as Drive's downloads refuse other sites' pages.

## Files

- `connect.ts`: `googleDriveConnect`: the sign-in address, the code swap and token renewal. Server only.
- `routes/auth/start.ts`, `routes/callback.ts`: the sign-in routes (`app/api/google-drive/*`).
- `writer.ts`: `googleDriveWriter`, writing to a folder in a person's own Drive. Browser-safe.
- `reader.ts`: the browser-safe API reader and `googleDriveStorage`, the provider the registry
  lists (`lib/storage/providers/index.ts`). Plain `fetch`, no env reads.
- `scrape.ts`: no-app mode: the embedded-folder parser, the reader over Google's pages, and the
  single-file download rewrite.
- `index.ts`: what server code imports, with `googleDriveServerCredentials()`.

No tables of its own. A pasted link's record is core's `share_links`, and a connection's is core's
`storage_connections` (`lib/storage/connections.ts`).
