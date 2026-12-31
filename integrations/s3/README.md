# Amazon S3

A storage plugin. A person pastes a link to an S3 bucket or
folder and its media becomes linked files in their library, read in place.

**Nothing to set up for public buckets or for access keys.** Public buckets are read with unsigned
`ListObjectsV2` and `GetObject` requests, so there is no AWS account, key or app behind this
plugin, and it is always on unless `STORAGE_PROVIDERS` leaves `s3` out.

| | Works? |
|---|---|
| Public bucket or prefix, from the server or the desktop app | yes |
| Public bucket, from a guest's browser tab | only when the bucket's CORS rules allow this site |
| Private bucket, with the person's access keys | yes: Settings → Storage connections. Requests are signed (SigV4) and a file is read through a presigned address that works for an hour |
| Private bucket, with a role in the person's account | yes, once this install has its own AWS identity (below) |
| Private bucket, from a guest's browser tab | not built: keys typed into the tab and signed there |

## Private buckets

A bucket that refuses an unsigned listing is tried with each of the person's S3 connections; the
one that reads it is remembered on the link (`share_links.connection_id`). A public bucket is
always read unsigned, even when the person has a connection.

- **Access keys.** The person enters an IAM user's access key ID and secret. They are checked with
  STS `GetCallerIdentity` before they are kept, stored encrypted, and never shown again. Temporary
  keys (`ASIA…`) are refused because they stop working within hours. The IAM user needs
  `s3:ListBucket` on the bucket and `s3:GetObject` on its files, nothing more.
- **A role** (no secret of the person's is stored). Set `S3_CONNECT_ACCESS_KEY_ID` and
  `S3_CONNECT_SECRET_ACCESS_KEY` to an IAM user in **this install's** AWS account whose only
  permission is `sts:AssumeRole`. Settings then shows each person the AWS account to trust and
  their own external ID. They create a role with this trust policy and paste its ARN:

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<this install's account id>:root" },
      "Action": "sts:AssumeRole",
      "Condition": { "StringEquals": { "sts:ExternalId": "<their external ID>" } }
    }]
  }
  ```

  The role is assumed for an hour at a time and the session reused until it has 20 minutes left.
  The external ID is derived from the account's id and `GHL_SHARED_SECRET`, so one person cannot
  name another's role. `S3_CONNECT_ACCOUNT_ID` is optional (the account id is asked of AWS when
  unset). Without these variables only access keys are offered.

Not built: a personal install reading with the server's own AWS credential chain (env keys, a
profile, an instance role).

Link shapes read: `s3://bucket/prefix`, the virtual-host and path-style `https` addresses, and AWS
console links to a bucket or folder. Only AWS's own hosts are ever asked: the request host is built
from the checked bucket and region, never taken from the pasted link.

## Writing exports to a bucket

A person can send finished exports to a bucket of their own (Settings → Storage connections →
Where exports are saved; core's rules are in `lib/storage/output-destination.ts`). They choose one
of their S3 connections, a bucket and an optional folder. Saving writes and removes a small marker
file (`.action-editor-write-check`) to prove the connection can write there.

What the bucket needs:

- The connection's keys or role allowed `s3:PutObject` and `s3:GetObject` on the folder
  (`arn:aws:s3:::BUCKET/FOLDER/*`). `s3:DeleteObject` only tidies the marker file; without it the
  marker stays.
- A CORS rule allowing `PUT` from this site's origin, since the tab uploads straight to the bucket
  through a presigned address (no key reaches the tab or a box):

  ```json
  [{ "AllowedOrigins": ["https://<this site's address>"], "AllowedMethods": ["PUT"], "AllowedHeaders": ["*"] }]
  ```

  Without it the browser refuses the upload, the export is saved to account storage instead, and
  the person is told why.

An export is one PUT (S3's limit for that is 5 GB); multipart upload is not written. The file is
named `<template name>-<date>-<time>-<id>.<ext>`. Its address in the app is
`/api/storage/output/<signed token>`, which makes a presigned GET (one hour) at each use, so the
bucket stays private.

## This install's bucket as account storage

An install can keep accounts' own files (renders, exports, uploads) in an S3 bucket of its own
instead of, or before, Supabase. Name `s3` in
`ACCOUNT_STORES` (for example `s3,supabase`: S3 first, Supabase when S3 fails) and set
`ACCOUNT_S3_BUCKET`, `ACCOUNT_S3_ACCESS_KEY_ID` and `ACCOUNT_S3_SECRET_ACCESS_KEY` (optional:
`ACCOUNT_S3_REGION`, `ACCOUNT_S3_PREFIX`, `ACCOUNT_S3_PUBLIC_URL`; `.env.example`). Without the
three the store is left out, with one line in the log.

- Files go to `<prefix><caller's path>/<name>`, written with a signed PUT from the server or a
  presigned PUT from the tab (the bucket's CORS rules must allow `PUT` from this site, as for
  exports above). The keys need `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject`.
- They count against the account's storage cap, like Supabase's buckets (the ledger's
  `store_bytes`). The storage reconcile deletes unused ones through the store.
- Read: `ACCOUNT_S3_PUBLIC_URL` + key when set (a CloudFront or public bucket base); otherwise
  `/api/storage/account/<signed token>`, which makes a presigned GET (one hour) at each use.
- My Files: with S3 first in `ACCOUNT_STORES`, a person's My Files is the folder
  `<prefix><user id>/my-files/` (`account-my-files.ts`): listed with ListObjectsV2 (the keys then
  also need `s3:ListBucket` on the bucket), folders kept by an empty `<folder>/` object, a move a
  CopyObject then a delete. Free-trial results stay outside it, uncounted.

## A person's own bucket as their storage

In Settings a person can choose one of their S3 connections and a folder for what they upload
(My Files then browses that folder) and/or for what is made for them (exports and generated
files): `lib/storage/account/connection-store.ts`. Files there are not counted against their
storage and never deleted by us. Besides `s3:PutObject` and `s3:GetObject`, their keys or role
need `s3:ListBucket` for My Files and `s3:DeleteObject` to move or delete files there.

## Files

- `writer.ts`: `s3Writer`: the location (bucket, folder), the test write, presigned PUT for a tab
  or box, signed PUT for bytes the server holds, HEAD, DELETE, CopyObject, presigned GET. Browser-safe like the reader.
- `account-store.ts`: `s3AccountStore`, this install's bucket as an account store. Server only.
- `account-my-files.ts`: its My Files browser (list, folders, move, delete). Server only.
- `reader.ts`: the browser-safe reader and `s3Storage`, the provider the registry lists
  (`lib/storage/providers/index.ts`). Plain `fetch`, no env reads.
- Request signing is core's `lib/storage/providers/sigv4.ts` (AWS Signature Version 4: signed headers, presigned GET and PUT; browser-safe, Web Crypto), shared with Hugging Face buckets.
- `connect.ts`: `s3Connect`: keys and role connections, checked with STS. Server only.
- `index.ts`: what server code imports.

No tables or routes of its own. A pasted link's record is core's `share_links`, and a connection's
is core's `storage_connections` (`lib/storage/connections.ts`, `/api/storage/connections`).
