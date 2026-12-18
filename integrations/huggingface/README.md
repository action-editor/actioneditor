# Hugging Face

A storage plugin. Hugging Face buckets (S3-like object
storage on the Hub, with a CDN) and dataset and model repositories: a pasted link becomes linked
media, read in place, and a person's own bucket can hold what they upload or make.

**Nothing to set up on this install.** There is no Hugging Face app, key or env var behind this
plugin; it is on unless `STORAGE_PROVIDERS` leaves `huggingface` out.

## What works at each level

| | Needs | Works? |
|---|---|---|
| Public bucket, dataset or model: folder or file link | nothing | yes: the Hub's tree listing, files through `resolve` addresses (they redirect to the CDN, serve ranges and answer other sites' pages, so a guest's tab reads them too) |
| Private bucket | the person's Hugging Face connection | yes: Hugging Face's S3-compatible endpoint, requests signed with SigV4 (`lib/storage/providers/sigv4.ts`), files through presigned GETs (one hour) |
| Private dataset or model | a Hub access token | not built: refused, saying to make it public or copy the files to a bucket |
| A bucket for uploads or what is made (Settings → Where your uploads / what you make are saved) | the connection, with keys from a write token | yes, with a My Files browser over the folder chosen |

Link shapes read: `huggingface.co/buckets/<owner>/<name>` (with `/tree/<folder>` or
`/resolve/<file>`), `hf://buckets/<owner>/<name>/<path>`, `s3.hf.co/<owner>/<name>/<path>`,
`<owner>.s3.hf.co/<name>/<path>`; `huggingface.co/datasets/<owner>/<name>` and
`huggingface.co/<owner>/<name>` (with `/tree|blob|resolve/<revision>/<path>`), `hf://datasets/…`
and `hf://models/…`. `hf.co` is taken as `huggingface.co`. Only `huggingface.co` and `s3.hf.co`
are ever asked; the request is built from the checked owner, name and path.

## Connecting

Hugging Face's sign-in has no permission for buckets, so a connection is typed: the person's
username (or an organization's) and S3 keys. They make the keys at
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

- A tab or a box uploads through a presigned PUT; the endpoint answers any site (CORS `*`), so
  the bucket needs no setting.
- The server writes bytes it holds with a signed PUT. A file of the same name is replaced.
- A file is read through `/api/storage/output/<token>`, which makes a presigned GET (one hour) at
  each use; it redirects to the CDN, which serves ranges, so a video plays and seeks in place.
- Files there are the person's: not counted against their storage, never deleted by us. Hugging
  Face's own limits apply (free: 100 GB private; PRO: 1 TB private, more pay-as-you-go).

What was proved on a real private bucket (2026-12-05): PUT, HEAD, ListObjectsV2 with a delimiter,
ranged GET, CopyObject, multipart, DELETE, names with spaces and accents; presigned GET and PUT;
in Chrome on actioneditor.com a presigned video played, sought and drew to a canvas untainted,
and a page uploaded with a presigned PUT. The path form (`s3.hf.co/<owner>/<bucket>/<key>`)
answers as the host form does, so an owner's name is never a host name.

Not built: multipart uploads from a tab (a presigned PUT takes one request; S3's limit for that
is 5 GB), creating buckets, and private repositories.

## Files

- `reader.ts`: link parsing, the browser-safe reader (Hub API or S3) and `huggingFaceStorage`,
  the provider the registry lists (`lib/storage/providers/index.ts`).
- `writer.ts`: `huggingFaceWriter`: the location, the test write, presigned PUT for a tab or
  box, signed PUT, HEAD, CopyObject, DELETE, presigned GET. Browser-safe like the reader.
- `connect.ts`: `huggingFaceConnect`: typed keys, checked against Hugging Face.
- `account-my-files.ts`: My Files on the person's bucket: S3's browser (`integrations/s3`) over
  this plugin's writer and listing.
- `index.ts`: what server code imports.

No routes of its own. One migration adds
`huggingface` to the provider checks on `share_links`, `storage_connections` and
`shotstack_renders`.
