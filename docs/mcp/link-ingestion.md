# Which links can actually be ingested

Every tool that takes a media URL — `source_add_from_url`, `editor_add_media`,
`source_transcribe` — runs the same check before
accepting it. A link that cannot be fetched is **rejected at the call**, with
the reason and the next action, instead of being stored and failing later as a
failed transcript, a throw at export, or a black frame in the finished video.

So a rejection here is the system working. Relay the guidance; don't retry the
same URL through a different tool.

## The matrix

| Link | Verdict | What happens |
| --- | --- | --- |
| `https://…/clip.mp4`, `.mov`, `.webm`, `.mp3`, `.wav`, `.png`, … | **Accepted** | Fetched directly |
| Presigned / no-extension URL (S3, Supabase, HighLevel, CloudFront) | **Accepted** | Content type decides |
| Google Drive `file/d/<id>/view`, `open?id=<id>` | **Normalized** | Rewritten to `uc?export=download&id=<id>`. The file must be shared "Anyone with the link" |
| Dropbox `?dl=0`, `/s/…`, `/scl/fi/…` | **Normalized** | Rewritten to `dl=1` |
| YouTube, Vimeo, Loom, TikTok, Instagram, Facebook, Twitch, X, Wistia | **Rejected** | Player page, not a file — see [Platform links](#platform-links) |
| Google Drive / Dropbox **folder** links | **Rejected** | We can't enumerate them. Share the files individually, or use `account_upload_link`, which takes several files at once |
| Google Docs / Sheets / Slides | **Rejected** | Documents, not media |
| Anything answering `text/html` | **Rejected** | A web page. This is the check that used to be missing, and it is why an "imported" video could render black |
| A URL behind a login, an allow-list, or a VPN | **Rejected** | It has to be open to anyone with the link |
| `file:///…` or a path on someone's machine | **Rejected** | Not reachable. Use `account_upload_link` |

Content type is authoritative. `video/*`, `audio/*`, `image/*`,
`application/mp4`, `application/ogg`, HLS playlists, and opaque
`application/octet-stream` all pass; `text/*`, `application/json`, and
`application/xhtml+xml` do not. A URL that reports no content type at all is
accepted — some storage backends simply don't set one.

Asking for the wrong kind is also rejected: `mediaType: "video"` against a URL
that serves `image/png` fails, rather than adding a still that decodes to
nothing on a video track.

## An accepted link becomes a copy, not a bookmark

`source_add_from_url` doesn't store the user's URL. Once the link is verified, the
file is copied into their own storage, and the permanent URL is what the media row
points at. The user's own computer makes that copy, on every plan: an open, idle
Action Editor tab or the desktop app downloads the file and uploads it. Our
servers never open another site for it. The desktop app reads any public address;
a browser tab reads only what the site lets a browser read.

That matters beyond tidiness. Everything downstream fetches the media *from a
browser*: transcription, hydrate, the renderer. A URL can be a genuine MP4, pass
every check here, and still fail that fetch because the host sends no
`Access-Control-Allow-Origin` — which surfaces as a black frame in the export,
not as an error at ingestion. Copying to a CDN we control removes the whole class
of failure, and it also means the source survives the original link expiring.

- With no tab or desktop app open, or a site the tab cannot read, the call fails
  and nothing is stored. Ask the user to open Action Editor (the desktop app for a
  site that blocks browsers) and call again, or use `account_upload_link`.
- The download and upload have about two and a half minutes. For a file too large
  for that, use `account_upload_link`.
- `hosted: false` skips the copy and stores the link unchecked. Only worth it for
  a URL already on permanent, CORS-readable storage.
- The answer's `item` names the file for the tools that work on it: pass its
  `provider`, `sourceId` and `fileId` to `source_transcribe`, `source_index_vision`
  and `source_select_for_pipeline`. A link kept as it is, and a copy in the user's
  own Google Drive, Dropbox or Hugging Face folder, is `provider: "url"` with the
  item's own `id` as `fileId`; it needs no pipeline to be transcribed or indexed.
  `folder_browse { provider: "project" }` gives the same names for older files.
- A HighLevel media URL is already in storage: it needs no tab. Our server
  copies it, up to 400 MB a file; a file over 400 MB is not copied and keeps
  its link, with a `warning`.
- A file sent to `source_upload_url`'s address is already in My Files: pass the
  `receipt` from the upload's answer (or the `uploadRef` it gave) in place of
  `url`, and it is registered where it is, never copied.
- Past ~500 MB the result points at `source_rechunk`, since one giant file makes
  every deep clip seek through the whole thing.

## When the upload is blocked

`source_upload_url` only works when the agent's own machine can reach the upload
host. A chat sandbox usually reaches an allow-list of hosts and nothing else, so
the upload fails before it connects (blocked host, proxy 403, timeout). Retrying
does not help, and no file has been stored.

The result carries `uploadHost` and `ifBlocked`. Relay both ways forward:

1. **Upload from chat next time.** The user allows the host once. In Claude:
   Settings → Capabilities → Code execution and file creation → allow network
   egress, and add the `uploadHost` value (the site itself for HighLevel, which
   our relay forwards, or the host of the person's own folder) to the additional
   allowed domains. On Team and Enterprise plans an owner sets
   this. Then start a new chat, since a running sandbox keeps its old list.
2. **Finish now.** Call `account_upload_link` and give the user the link.

An upload that reaches the host and is refused (400, 403 or 413) is a
different problem: report the status and body instead.

## A whole folder at once

A connected provider (HighLevel, SharedStorage) can be added in bulk with
`source_add_folder`. It lists the folder server-side using the account's stored
OAuth tokens, then copies each file from that folder into storage (up to 400 MB a
file). It is the user's own folder, so no browser tab is involved.

It is a dry run unless you pass `confirm: true`. The first call adds nothing and
returns the manifest: how many media files it found, their combined size, their
names, and what it would skip. That is the number to put in front of the user
before ingesting 40 files. The second call adds them one at a time and reports
`added`, `skipped`, and `failed` separately, so a folder where three files fail
does not read as a success.

- Files already in the library are skipped by provider file id, which
  makes re-running after a partial failure the way to finish the job.
- Non-media files are skipped, not failed.

## Platform links

We do not download from YouTube, Vimeo, or the other platforms above. They
serve a player page rather than a media file, and we don't run an extractor.

The user can retrieve the file themselves with **yt-dlp**, either way:

- **No install:** [ytdlp.online](https://ytdlp.online) — hosted front end
- **Local install:** [yt-dlp releases](https://github.com/yt-dlp/yt-dlp/releases)

**Say the caveat plainly when you relay this.** Only do it for content the user
owns or has the rights to. Using a downloader may breach a platform's
terms of service, and copyright still applies — this is for retrieving their
own uploads, not for taking someone else's work.

Then call `account_upload_link` and give them the URL, so the downloaded file
comes back in.

## Documents: PDF, spreadsheets, Word, PowerPoint, text

A pipeline reads documents as source text: PDF, Excel (.xlsx, .xls, .ods),
CSV/TSV, Word (.docx, .doc), PowerPoint (.pptx, .ppt), RTF, markdown and
plain text, up to 25 MB.

- **A file at a URL:** `source_add_from_url { url, name, mediaType: "document",
  pipelineId? }`. The user's open tab or desktop app downloads it, checks that it
  reads as text and copies it into My Files (`charCount`; a scanned PDF with no text layer comes back with a warning),
  and selected on `pipelineId` when given. A Google Docs, Sheets or Slides
  link is fetched as its .docx, .xlsx or .pptx export, so it must be shared as
  "Anyone with the link". With nothing open, use `account_upload_link`.
- **A file on the agent's own machine:** `source_upload_url` (filename +
  contentType + sizeBytes), send the bytes as its `nextStep` says, then
  `source_add_from_url { receipt | uploadRef, name, mediaType: "document" }`.
- **Text the agent writes itself:** `source_create_document` (markdown).

To **read or edit** documents later:

1. `source_list_documents` (`pipelineId` optional) — file ids, URLs, `format`
   (text, pdf, xlsx, xls, csv, tsv, docx, doc, pptx, ppt, rtf) and `editable`.
2. `source_get_document` — the text (`fileId`, `url`, or `name`): a
   spreadsheet as rows of ` | `-joined cells as Excel shows them, a deck as
   `## Slide N` sections, a PDF's text layer.
3. `source_update_document` — full replacement body, for an `editable`
   (.md / .txt) document only. HighLevel stores a new file; pass `pipelineId`
   so that pipeline's selection points at the new version. To change a PDF or
   Office file, save an edited copy with `source_create_document`.

A spreadsheet can also drive merge fields directly:
`generate_videos_from_csv { fileUrl }` imports its rows (see publish-workflow).

## When a link is rejected

1. Read the reason — it says what the link actually is.
2. Follow the guidance. For almost everything unfetchable that means
   `account_upload_link`: a bounded, single-session URL the user opens in any
   browser, with no app login.
3. For a folder of files, one upload link handles the whole set; there is no
   need to mint one per file.

## Google Drive, specifically

Normalization gets a Drive share link to its download endpoint, but Drive still
answers larger files with an HTML virus-scan interstitial instead of bytes.
That is detected and reported as its own case, because normalizing and then
trusting the result would quietly reintroduce the HTML-as-video bug. The fix is
either to share the file as "Anyone with the link", or to use an upload link.

---

MCP resource: `action-editor://skills/link-ingestion`
