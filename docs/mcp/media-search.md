# Media search

`media_search` finds files, and the moments inside them, across everything the caller can reach. `media_find_similar` finds what is like one file or one moment of it.

## What is searched

The caller's reachable set, and nothing else: files selected on a pipeline they can open, media on those pipelines' templates, files shared with them, their own My Files, and files they indexed on a pipeline they can still open. `pipelineId` narrows to that pipeline's selected files and `fileIds` to those ids. Past 20,000 files the result says `truncated: true`: some files were not searched. When a matcher fills its row cap it says `moreMatches: true`: every file was searched, but more matched than were ranked, so more specific words will help.

## Matchers (`sources`)

| Source | Finds | Needs |
|---|---|---|
| `name` | the query, or every word of it, in the file name | nothing |
| `transcript` | spoken words: a phrase at its exact time, else the words said close together | a transcript (`source_transcribe`) |
| `caption` | what the vision pass described: scene, action, setting | `source_index_vision` or a `media_understand` describe of the file |
| `ocr` | on-screen text | `source_index_vision` |
| `object` | COCO objects ("dog", "laptop", "phone" → cell phone) | `source_index_vision` |
| `entity` | named people, logos and products | `source_tag_entities` |
| `visual` | footage that looks like the words | a sentence index; starts a job |

Default: every source but `visual`. Words that only say what kind of search it is ("find the shot with", "where does she say") are dropped before matching. Quotes, `or` and `-word` work as in a web search.

## Moments

Every matcher returns time ranges on the source clock. Hits in one file that land within 3 s of each other are one moment, scored as the sum of weight × best score per source (transcript 1, caption 0.9, ocr 0.8, entity 0.8, visual 0.7, object 0.5) plus 0.35 for each extra source that agrees. `matchedOn` lists the sources, strongest first; `snippet` says why (`**bold**` marks the matched words); `stillUrl` is a frame when a caption or visual hit has one. A transcript that matches without word timings gives a moment at 0 s.

`results` lists files: name matches first (names that start with the query first, then by name), then by best moment. `moments: false` returns files only (names and whole-file transcript matches) and runs nothing per moment.

## visual: true

The query is embedded with CLIP: first on a vision box's control route, which answers beside whatever job the box runs; failing that, as one embed job for the user's tab or an editor box's Chrome. Files whose only windows are from the model CLIP replaced on 2026-11-14 are skipped and counted in `visual.skippedFiles`, with `visual.skippedNote` saying to run the Vision Index on them again.

- `visual.status: "done"`: the job finished during the call and its hits are already fused into `moments`.
- `visual.status: "running"`: poll `mcp_job_status` with `visual.jobId`. The finished job's `result.moments` are the looks-like matches (their `name` is the file id).
- `visual.status: "none"`: `reason` says why there was no pass, usually that no file has a sentence index yet.

## media_find_similar

Pass `provider` and `fileId`, plus `tSec` for one moment. Returns other reachable files with the same people (face and appearance matches from the vision index), the same objects and entities, and captions in the same words. With `visual: true` it also compares this file's own sentence windows with the others'. That needs no job, but this file needs a sentence index. A file the caller cannot reach is a 404.

## After a search

- Check a moment: `source_get_transcript` (`format: "words"`) around `t0`, or `media_understand` with the file's `url` as `videoUrl` and `times` between `t0` and `t1`.
- Use the file: `source_select_for_pipeline` with `provider`, `sourceId`, `fileId` and `name` from the result.
- Clip the moment: `clip_add_idea` with `provider`, `fileId`, `start_sec: t0`, `end_sec: t1`.
- Nothing found: transcribe the files (`source_transcribe`) or index them (`source_index_vision`), then search again.
