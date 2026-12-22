# Hugging Face

A storage plugin. Hugging Face buckets (S3-like object
storage on the Hub, with a CDN) and dataset and model repositories: a pasted link becomes linked
media, read in place, and a person's own bucket can hold what they upload or make.

**Nothing has to be set up on this install.** The plugin is on unless `STORAGE_PROVIDERS` leaves
`huggingface` out, and typed S3 keys work with no app behind them. Connecting by signing in (one
click) appears when the site has its Hugging Face sign-in app (/admin → Site → Hugging Face
sign-in, or `HF_OAUTH_CLIENT_ID`): the same app the My GPU connection uses.

## What works at each level

| | Needs | Works? |
|---|---|---|
| Public bucket, dataset or model: folder or file link | nothing | yes: the Hub's tree listing, files through `resolve` addresses (they redirect to the CDN, serve ranges and answer other sites' pages, so a guest's tab reads them too) |
| Private bucket | the person's Hugging Face connection | yes. With S3 keys: Hugging Face's S3-compatible endpoint, requests signed with SigV4 (`lib/storage/providers/sigv4.ts`), files through presigned GETs (one hour). Signed in: the Hub's bucket API with the sign-in's token, files through the signed CDN address `resolve` redirects to; only buckets this site made |
| Private dataset or model | a Hub access token | not built: refused, saying to make it public or copy the files to a bucket |
| A bucket for uploads or what is made (Settings → Where your uploads / what you make are saved) | the connection: signed in, or keys from a write token | yes, with a My Files browser over the folder chosen. Signed in, only the person's own pages upload there (see below) |

Link shapes read: `huggingface.co/buckets/<owner>/<name>` (with `/tree/<folder>` or
`/resolve/<file>`), `hf://buckets/<owner>/<name>/<path>`, `s3.hf.co/<owner>/<name>/<path>`,
`<owner>.s3.hf.co/<name>/<path>`; `huggingface.co/datasets/<owner>/<name>` and
`huggingface.co/<owner>/<name>` (with `/tree|blob|resolve/<revision>/<path>`), `hf://datasets/…`
and `hf://models/…`. `hf.co` is taken as `huggingface.co`. Only `huggingface.co` and `s3.hf.co`
are ever asked; the request is built from the checked owner, name and path.

## Connecting

Two ways, both on Settings → Storage.

**Signing in (one click).** *Connect Hugging Face* opens Hugging Face's sign-in with the scopes
`openid profile contribute-repos` (`routes/auth/start.ts`, a PKCE public app: no secret). Hugging
Face sends the browser back to `/oauth/hf-callback.html`, the one address the app lists, which
forwards a state starting `srv.` to `routes/callback.ts`; that finishes only in the browser that
started, signed in as the same account (`lib/auth/oauth-browser-binding.ts`), and keeps the
tokens encrypted. The token lasts 8 hours and is renewed with its refresh token when under 75
minutes are left. `contribute-repos` lets this site make repositories and use the ones it made,
nothing else of the person's: a bucket they made themselves answers 404, and the message says to
choose another name or connect with S3 keys. There is no bucket to make first: a destination
saved with no bucket named uses `<site's bucket name>-files`, made private on first use.

**S3 keys.** For buckets the person made themselves, and for files over 16 MB that the server holds (below):
the person's username (or an organization's) and S3 keys. They make the keys at
huggingface.co/settings/tokens: create a token (a **write** token to save files there), open its
menu, choose **Generate S3 credentials**. The key ID starts `HFAK`; the secret is shown once. The
keys act as the token may, on every bucket its owner can reach.

The keys are checked before they are kept: a signed listing of the owner's buckets
(`GET s3.hf.co/<owner>`), which Hugging Face refuses for keys it does not know. They can list any
owner's public buckets, so the owner is not proved here; choosing a destination is (a test write).
The connection's name is "`<owner>` (n buckets)".

## Saving files there

A destination is `{ namespace, bucket, prefix }`: the bucket as its name (the connection's owner)
or `owner/name`, or a pasted bucket address, and an optional folder. The bucket must exist
(huggingface.co/new-bucket); saving the choice writes and removes `.action-editor-write-check`.

With S3 keys:

- A tab or a box uploads through a presigned PUT; the endpoint answers any site (CORS `*`), so
  the bucket needs no setting.
- The server writes bytes it holds with a signed PUT. A file of the same name is replaced.

Signed in, the Hub's own API is used, and a bucket's files go in through Xet (chunks to Hugging
Face's content store, then the file added by its hash):

- A page uploads with `@huggingface/hub` (`sendXetUpload` in `lib/storage/direct-upload.ts`,
  loaded only then). The offer is `POST /api/huggingface/hub` with `x-ae-upload-protocol: xet`
  and a ticket in place of a token: signed, good for an hour, for one path in one bucket. The
  library is pointed at this site for its two Hub calls (`routes/hub/xet-write-token.ts`, which
  returns Hugging Face's 15-minute pass for the content store, and `routes/hub/batch.ts`, which
  lets through exactly one `addFile` at the ticket's path); the bytes go from the page straight
  to Hugging Face. The person's token never reaches a page.
- The server sends bytes it holds with the same library and the sign-in's own token
  (`hub-send.ts`), up to 16 MB: the library works on the whole file in memory (about three times
  its size while it runs) and the host has some 100 MB. A larger file is refused with a message,
  and the caller falls back to the account's storage. The library finds chunk boundaries with
  `gearhash-jit`, which compiles WebAssembly as it runs; the host forbids that, so the server
  build swaps in `gearhash-plain.ts` (`SERVER_STAND_INS` in `src/web/vite-browser-only.ts`), the
  same hash in plain JavaScript. The library's BLAKE3 falls back to plain JavaScript by itself.
  An empty file (a folder's `.keep` marker, the test write) is one request: `hubAddEmptyFile`.
- An agent cannot run the library: `source_upload_url` gives it `POST /api/huggingface/hub/upload`
  (`routes/hub/upload.ts`) with the same ticket. It sends the bytes there and this site uploads
  them, up to 16 MB.
- The training lesson form sends its video as any page does (`sendDirectUpload`).
- Stat is `paths-info`, copy and delete are one `batch` line each, a folder is listed with `tree`.
- A file is read through `/api/storage/output/<token>`, which makes a presigned GET (one hour) at
  each use; it redirects to the CDN, which serves ranges, so a video plays and seeks in place.
- Files there are the person's: not counted against their storage, never deleted by us. Hugging
  Face's own limits apply (free: 100 GB private; PRO: 1 TB private, more pay-as-you-go).

What was proved on a real private bucket (2026-12-05): PUT, HEAD, ListObjectsV2 with a delimiter,
ranged GET, CopyObject, multipart, DELETE, names with spaces and accents; presigned GET and PUT;
in Chrome on actioneditor.com a presigned video played, sought and drew to a canvas untainted,
and a page uploaded with a presigned PUT. The path form (`s3.hf.co/<owner>/<bucket>/<key>`)
answers as the host form does, so an owner's name is never a host name.

What was proved for a signed-in connection (2026-12-22, a local server against Hugging Face):
connecting with no key typed, a destination saved with no bucket named (the bucket made), a 3 MB
and a 64 MB upload from a page, read back whole and by range, move, delete, a folder made and
removed, an export saved there, and the ticket refusing another path, a delete, two lines, a
changed ticket and another bucket.

Not built: multipart uploads from a tab with S3 keys (a presigned PUT takes one request; S3's
limit for that is 5 GB), server-held bytes over 16 MB into a signed-in bucket, and private
repositories.

## Files

- `reader.ts`: link parsing, the browser-safe reader (Hub API or S3) and `huggingFaceStorage`,
  the provider the registry lists (`lib/storage/providers/index.ts`).
- `writer.ts`: `huggingFaceWriter`: the location, the test write, presigned PUT for a tab or
  box, signed PUT, HEAD, CopyObject, DELETE, presigned GET; and each of those through the Hub for
  a signed-in connection. Browser-safe like the reader.
- `hub.ts`: the Hub's bucket API with a token (browser-safe). `hub-upload.ts`: the upload ticket
  (server only).
- `connect.ts`: `huggingFaceConnect`: the sign-in's tokens and their renewal, and typed keys
  checked against Hugging Face.
- `routes/`: the sign-in's start and callback, and the two Hub calls a page's upload asks.
- `account-my-files.ts`: My Files on the person's bucket: S3's browser (`integrations/s3`) over
  this plugin's writer and listing.
- `index.ts`: what server code imports.

One migration adds
`huggingface` to the provider checks on `share_links`, `storage_connections` and
`shotstack_renders`.
