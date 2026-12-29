# MCP Tool Reference

Generated from `lib/mcp/registry.ts` by `scripts/generate-tool-reference.ts` — do not edit by hand. 363 tools: **server** tools run on the API; **browser** tools relay to a signed-in editor tab.

## Finding the right tool

- **`capabilities_find`** — a few words of what the user wants in, the matching recipe and tools with their arguments out. Cheaper than reading this page.
- **`nextStep` on results.** Publish, clip and editor checkpoints return `nextStep` with the next tool and its arguments. Follow it.
- **Skills.** `action-editor://skills/<slug>` holds the rules a schema cannot: read the one a tool description names before calling it. Append `#<heading>` to read one section.
- **Guided catalog.** Connect with `?catalog=guided` on the MCP URL for the macro tools plus ~30 primitives (under the OpenAI API's 128-tool cap).

## Structured output

Results are compact JSON in `content[0].text` and the same object in `structuredContent`. `outputSchema` is not advertised by default (set `MCP_ADVERTISE_OUTPUT_SCHEMA=1` to add it to `tools/list`); each description's `Returns { ... }` line states the shape. Arguments are repaired before a tool runs (near-miss keys, enum spellings, types) and a rejected call returns `{ ok: false, error, missing, retry: { tool, args } }`.

## Publish workflow (template → schedule)

| Step | Tool | Runtime |
|------|------|---------|
| 1 | `editor_save_template` (or `template_author`) | browser |
| 2 | `pipeline_set_generate_section` | server |
| 3 | `generate_run` | browser |
| 4 | `mcp_job_status` (poll) | server |
| 4.5 | `queue_qc_render` | server |
| 5 | `generate_social_meta` | browser |
| 6 | `queue_approve` | server |
| 7 | `queue_auto_schedule` (not when After videos is Leave in review) | server |

Or one call: `publish { queueItemIds }`. Full guide: `action-editor://skills/publish-workflow`.

## Editor sessions

`editor_begin` (new canvas) returns `sessionId` for that template's tab, and so does `editor_open` (saved template). Every `editor_*` call takes an optional `sessionId`; omit it to keep using this connection's own session, pass it when more than one template is open. A hibernated saved session wakes on the next call.


## Guided catalog (macro tools)

| Tool | Runtime | What it does |
|------|---------|--------------|
| `capabilities_find` | server | Which tool does this? |
| `check_status` | server | Wait for a running job and return its result. |
| `narrate` | server | Add a narration voiceover with synced karaoke captions to the open template. — `preset`: tiktok-talking-head \| shorts \| youtube-landscape \| square-feed \| portrait-feed |
| `add_captions` | server | Add captions to the open template: from a clip's audio (pass clipId; transcribed with Whisper) or from plain text (pass text). — `preset`: tiktok-talking-head \| shorts \| youtube-landscape \| square-feed \| portrait-feed |
| `talking_scene` | server | Make a still image talk: Wan 2.2 S2V draws the motion and lip-sync in one pass on a GPU box, one line of speech per call (~5 s of motion). — `quality`: draft \| standard \| final; `preset`: tiktok-talking-head \| shorts \| youtube-landscape \| square-feed \| portrait-feed |
| `publish` | server | Take rendered videos through QC, social copy and approval in one call. — `after`: review \| auto \| now |
| `video_from_clips` | server | Cut a long video into clips and render them: find clip ideas, like the best ones, and generate videos on the pipeline. |
| `undo` | server | Undo the last change in the open editor (steps: how many). |

## Pipelines & projects

| Tool | Runtime | What it does |
|------|---------|--------------|
| `pipeline_list` | server | List pipelines the caller owns plus pipelines shared with them (`shared: true`, `role`), paged (25 a page): when hasMore is true, call again with cursor set to the reply's nextCursor for the next page; limit sets the pa… — `detail`: summary \| full |
| `pipeline_get` | server | Get a single pipeline by id, including its generation settings. |
| `pipeline_create` | server | Create a new content pipeline. |
| `pipeline_update` | server | Rename a pipeline. |
| `pipeline_delete` | server | Delete a pipeline. |
| `pipeline_duplicate` | server | Copy a pipeline you own into a second pipeline that is switched off: Auto generation off, After videos on Leave in review, RSS feeds paused. |
| `pipeline_get_settings` | server | Read a pipeline's generation settings, source kit, template groups and brand guide. |
| `pipeline_set_brand_guide` | server | Set this pipeline's brand guide. |
| `pipeline_set_kit_ids` | server | Replace this pipeline's object / voice / set membership. |
| `pipeline_update_setting` | server | Change one allowlisted pipeline generation setting by dot-path (affects future clips). |
| `pipeline_set_template_group` | server | Create or replace one template group on a pipeline. — `kind`: video \| folder |
| `pipeline_adapt_ratio` | server | Create or rebuild one template-group size from a sibling using template-component zones (9:16 → 16:9 side-by-side, not a squeezed clone). — `mode`: fill-missing \| make \| recompose-from |
| `pipeline_select_template_group` | server | Set which template group generate and the Generate tab edit. |
| `pipeline_move_template_group` | server | Reorder or nest a template group (video or folder). |
| `pipeline_delete_template_group` | server | Delete a template group. |
| `pipeline_fork_row` | server | Give one Merge Data row its own templates (a copy of each group master with that row's values as fallbacks; {{KEY}} bindings stay). |
| `pipeline_unfork_row` | server | Clear a row's template override so generate uses the group masters again. |
| `pipeline_set_generate_section` | server | Assign templates to aspect ratios and write the Merge Data table for one video group (groupId; folders are refused). |
| `pipeline_set_ai_platform_override` | server | Set (merge) a per-platform social-copy override on a pipeline, so social_meta generation writes platform-tuned copy that overrides the base aiSettings for that platform only. — `platform`: facebook \| instagram \| youtube \| tiktok \| linkedin \| pinterest \| google_business; `length`: short \| medium \| long |
| `pipeline_set_required_text_rules` | server | Replace a pipeline's required-text rules — mandatory text merged into (or replacing) generated social copy per platform/account, e.g. |
| `pipeline_set_publishing_profiles` | server | Replace generation_settings.publishingProfiles — the drawer source of truth for per-account / per-platform publish settings and AI copy. |
| `pipeline_share` | server | Owner: add/remove a collaborator or mint an invite link for a pipeline. — `role`: viewer \| editor |
| `pipeline_set_agent` | server | Enable or update Auto generation (timeSlots / activeDays / timezone / ideasPerRun / brandIdeasPerRun / narrateSlides / karaokeCaptions + karaoke style) and Auto posting (postingEnabled / postingTimeSlots / postingTimezo… — `publish`: review \| post_now \| next_slot \| scheduled_for; `documentTreatment`: slideshow \| storyline; `ctaKind`: visit_website \| comment \| like \| share \| buy \| subscribe \| join \| follow \| save \| custom |
| `pipeline_plan_from_sources` | server, long-running | Run the Qwen 3.8 planner on a pipeline now: read selected PDFs/text, RSS article body_text, and footage, emit a JSON plan, apply template groups + merge rows, and enqueue sibling jobs (OCR / SVG / T2V / generate_run). |
| `pipeline_generate_ai_content` | server, long-running | Generate a Wan T2V/I2V clip from chosen avatar and object stills. — `layout`: alternate \| shared_scene; `ratio`: 16:9 \| 9:16 \| 1:1 |
| `pipeline_set_avatars` | server | Set which avatars this pipeline uses, whether they are required, presence, and uniqueness. — `requirePresence`: full \| appearance; `uniqueness`: off \| generative \| strict \| strictest |
| `pipeline_set_objects` | server | Set which objects this pipeline uses, whether they are required, and presence. — `requirePresence`: full \| appearance |
| `pipeline_set_places` | server | Set the place ids selected on this pipeline. |
| `pipeline_attach_sets` | server | Set which Sets this pipeline uses. |

## Avatars, objects, places & sets

| Tool | Runtime | What it does |
|------|---------|--------------|
| `avatar_list` | server | List avatars you own or that were shared with you (use-only). |
| `avatar_get` | server | Get one avatar you can access. |
| `avatar_create` | server | Create an avatar. — `subjectKind`: ai \| human; `talkingStyle`: auto \| photo \| stylized |
| `avatar_update` | server | Owner-only patch of an avatar. — `subjectKind`: ai \| human; `talkingStyle`: auto \| photo \| stylized |
| `avatar_delete` | server | Delete an avatar you own. |
| `avatar_add_clip` | server | Attach a video this avatar appears in. — `kind`: source \| output |
| `avatar_remove_clip` | server | Remove a clip from an avatar you own. |
| `avatar_set_clip_posts` | server | Set which social connection ids a clip has been posted on (manual uniqueness ledger). |
| `avatar_share` | server | Owner: add/remove a share or mint an invite link. |
| `object_list` | server | List product/prop objects you own or that were shared with you. |
| `object_get` | server | Get one object you can access. |
| `object_create` | server | Create a product/prop object (photos, videos, glb, prompts, site name/url). |
| `object_update` | server | Owner-only patch of an object. |
| `object_delete` | server | Delete an object you own. |
| `object_share` | server | Owner: add/remove a share or mint an invite link. |
| `avatar_expand_clip` | server, long-running | Append a new hop as its own MP4. — `talkingStyle`: auto \| photo \| stylized; `quality`: draft \| standard \| final |
| `avatar_regenerate_segment` | server, long-running | Regenerate one hop as a new version of that MP4. — `talkingStyle`: auto \| photo \| stylized; `quality`: draft \| standard \| final |
| `avatar_set_generation_mode` | server | Flag a generation as individual hops (default). — `treatAs`: joined \| individual |
| `avatar_assemble_clips` | server | When every hop is done, return each MP4 as sequential placements (startSec / durationSec) plus the recipe (prompts, start/end stills). |
| `avatar_assemble_in_editor` | browser, long-running | Place every finished hop on the current editor timeline as one AI Scene (recipe, start/end stills, storyline binding). |
| `avatar_uniqueness_preview` | server | Dry-run uniqueness against the avatar post ledger for this pipeline. |
| `object_generate_mesh` | server | Bake a TRELLIS packshot GLB onto a library object. |
| `object_bake_blender` | server, long-running | Import an owner's stored GLB into Blender, recenter/unit-scale, and add it to a library object, beside the model it uses. |
| `object_edit_mesh` | server, long-running | Apply named Blender ops (recenter, unitScale, flipY, decimate, reexport) to the model a library object uses; the result is added beside it. |
| `avatar_generate_mesh` | server | Bake a TRELLIS character GLB onto a library avatar (sets model_url): low-res still + watertight except the mouth, Mixamo rig + speech/idle face morphs, upscaled still painted on the TRELLIS charts. |
| `place_list` | server | List places you own (name, address, coordinates, scene stills). |
| `place_create` | server | Create a place. |
| `set_list` | server | List 3D Sets you own or that were shared with you. |
| `set_get` | server | Get one Set (rooms, portals, placements, tour flag). |
| `set_create` | server | Create an empty Set. |
| `set_update` | server | Rename a Set, set walkerAvatarId, startRoomId, or tourEnabled (owner). |
| `set_delete` | server | Delete a Set you own. |
| `set_share` | server | Create an account-share invite token for a Set (not the buyer tour link). |
| `set_add_room` | server | Add a room, door (stub adjoining room), stairwell, or elevator. — `op`: room \| door \| stairs \| elevator |
| `set_update_room` | server | Put photos on a room's walls, floor or ceiling, take them off, rename the room or change its size. |
| `set_set_portal` | server | Link or clear a portal (creates the reverse doorway). |
| `set_generate_room` | server | Bake a photo-mapped cuboid GLB for one room. |
| `set_place_object` | server | Place a library object or avatar in a room (metres). — `kind`: object \| avatar |
| `set_enable_tour` | server | Turn the public buyer WASD tour on or off. |
| `set_build_tour` | browser | Place the Set on the open editor canvas as a Scene3D listing video (camera path through rooms, interior ambient bed from the sound catalog). |

## Storylines

| Tool | Runtime | What it does |
|------|---------|--------------|
| `storyline_list` | server | List AI content storylines you own or that were shared with you. |
| `storyline_get` | server | Load one storyline: scenes (prompt, voiceovers, current take, in-progress job id), generation id, and combined outputs. |
| `storyline_create` | server | Create a named storyline (account-scoped). — `layout`: alternate \| shared_scene |
| `storyline_update` | server | Rename a storyline or update its default avatars/objects/layout. — `layout`: alternate \| shared_scene |
| `storyline_delete` | server | Delete a storyline you own. |
| `storyline_fork` | server | Copy a shared or owned storyline into your account (drafts only, not GPU takes). |
| `storyline_pin_pipeline` | server | Pin a storyline to a pipeline so AI content reopens it next session. |
| `storyline_add_output` | server | Attach a combined/exported video (or clip URL list) to a storyline after a timeline place or template save. — `kind`: joined \| timeline_export \| template |
| `storyline_set_scenes` | server | Replace or reorder a storyline's draft scenes (editor). |
| `storyline_share` | server | Owner: add/remove a collaborator or mint an invite link for a storyline. — `role`: user \| editor |

## Inspiration

| Tool | Runtime | What it does |
|------|---------|--------------|
| `inspiration_list` | server | List currently-viral embeds (official players only) plus this week's topics. — `scope`: overall \| vertical; `window`: 7 \| 30 |
| `inspiration_get_card` | server | Read the 7-day (or 30-day) format card for a niche: rising/fading formats and Active topics. — `window`: 7 \| 30 |
| `inspiration_library_list` | server | List inspiration libraries you own or that were shared with you (viewer or editor). |
| `inspiration_library_create` | server | Create a named inspiration library (embeds and accounts to follow — not My Files). |
| `inspiration_library_add` | server | Add a video URL (embed only — never ingested as a Source) or an account handle to a library. — `kind`: video \| account |
| `inspiration_library_share` | server | Share a library (owner only). — `role`: viewer \| editor |

## Sources & folders

| Tool | Runtime | What it does |
|------|---------|--------------|
| `folder_browse` | server | Navigate folders. |
| `source_add_from_url` | server | Load a source file from a public URL into your library. — `mediaType`: video \| audio \| image \| document |
| `source_add_folder` | server | Add EVERY media file in a connected provider folder (HighLevel or SharedStorage), or in a pasted shared link (url: a Google Drive, Dropbox or S3 folder or file link, including one you can only view), to your library in … — `provider`: HighLevel \| SharedStorage |
| `folder_create` | server | Create a folder in your library. |
| `folder_delete` | server | Delete an EMPTY folder from your library. |
| `source_delete` | server | Remove a media item from your library. |
| `source_move` | server | Move a file into another folder. — `provider`: HighLevel \| SharedStorage |
| `source_upload_url` | server | Get an address to upload your OWN local video/audio/image file, or a document (PDF, Excel, CSV, Word, PowerPoint, RTF, markdown, text), into My Files (HighLevel, or the folder you chose for uploads in Settings). |
| `source_select_for_pipeline` | server | Select a file as a source for a pipeline (adds it to the pipeline's selectedFiles). |
| `source_create_document` | server | Create a markdown document in this MCP account's My Files (HighLevel) and optionally select it on a pipeline (pipelineId) so it appears in that pipeline's Sources. |
| `source_list_documents` | server | List the documents in this MCP account's My Files: markdown and text, PDF, spreadsheets (Excel, CSV/TSV), Word, PowerPoint and RTF. |
| `source_get_document` | server | Read a document from My Files as text: a .txt / .md body as stored; a PDF's text layer; a spreadsheet as rows of " \| "-joined cells, as Excel shows them, one "## Sheet" per sheet; Word and RTF as paragraphs; PowerPoint… |
| `source_update_document` | server | Rewrite a .txt / .md document you can already see (My Files or a pipeline's selected documents; not a PDF, spreadsheet, Word, PowerPoint or RTF file: save an edited copy of those with source_create_document). |
| `source_delete_document` | server | Permanently delete a My Files document by fileId or url from source_list_documents. |
| `media_search` | server | Search the caller's media by name, spoken words, captions, on-screen text, objects and entities; returns file results plus time-ranged `moments` (t0/t1, matchedOn[], snippet, stillUrl) fused across sources. — `fileMatch`: mostly \| contains |
| `media_find_similar` | server | Files and moments like this one: same people (face/appearance matches), same objects, same caption, and with visual:true the nearest CLIP windows. |
| `source_cards` | server | Find moments in your videos as numbered cards, then cut. — `op`: find \| open \| evidence \| cut; `as`: cards \| clips; `order`: given \| time |
| `source_add_rss_feed` | server | Add an RSS or Atom feed as a pipeline source. — `cadence`: daily \| weekly \| biweekly \| monthly |
| `source_list_rss_feeds` | server | List RSS/Atom feeds on a pipeline, with next due, paused, last fetch via, and item/pending counts. |
| `source_update_rss_feed` | server | Partial update of an RSS feed: title, cadence/timeSlots/timezone/activeDays/monthDay, or paused. — `cadence`: daily \| weekly \| biweekly \| monthly |
| `source_delete_rss_feed` | server | Delete an RSS feed from a pipeline. |
| `source_check_rss_feed` | server | Manually check an RSS feed now. |
| `source_get_rss_item` | server | Read one RSS item: full article body_text, media URL/status, title, and link. |
| `source_add_website` | server | Add a website as a pipeline source. — `mode`: page \| pages \| discover |
| `source_list_websites` | server | List website sources on a pipeline, with page counts, last fetch via (browser, or worker for the owner's own machine), and any script-rendered warning. |
| `source_set_website_pages` | server | Replace the page list on a website source. — `mode`: page \| pages \| discover |
| `source_refresh_website` | server | Fetch the website's pages again: the owner's idle Action Editor tab or desktop app, then their own Hugging Face machine for what a tab cannot read (our servers read no website). |
| `source_delete_website` | server | Delete a website source from a pipeline. |
| `source_get_website_page` | server | Read one website page: full body text, hosted image/video/audio URLs, title, and link. |
| `source_get_transcript` | server | Read a source file's Whisper transcript. — `format`: text \| words; `layer`: effective \| shared |
| `source_edit_transcript` | server | Edit a source file's transcript the same way the preview modal does. — `op`: save \| apply \| revert |
| `source_index_vision` | server, long-running | Index videos on a vision box, or in a strong connected desktop tab. |
| `source_vision_status` | server | Whether one video's sentence index is none, running, done, or error. |
| `source_list_text` | server | On-screen text in one indexed video: burned-in captions, titles, lower thirds, signs. |
| `source_list_entities` | server | Named people, logos, and products seen in one video, each with a time on the source clock (from source_tag_entities or a media_understand objects pass). — `kind`: person \| logo \| product |
| `source_tag_entities` | server | Record named people, logos, or products seen in a video, with the time each was seen: tags [{ tSec, kind: person \| logo \| product, label, score? |
| `source_search_vision` | server, long-running | Search one video's stored sentence windows. |
| `source_find_character` | server | Search persisted face/appearance embeddings for a character on provider+fileId. |
| `source_list_objects` | server | COCO labels + file counts on this user's indexed sources. |
| `source_list_characters` | server | Character clusters (file ids) across indexed sources. |
| `source_files_for_avatar` | server | Persisted source files that match an avatar. |
| `source_files_for_object` | server | Persisted source files for an objectId or COCO label. |
| `source_transcribe` | browser, long-running | Transcribe a source file's audio (Whisper, word-level timestamps) and save the transcript; clip_generate_ideas and the clip_* tools need it. — `mediaType`: video \| audio |
| `source_rechunk` | browser, long-running | DO NOT CALL unless the user already has the app open on a desktop browser. — `uploadProvider`: SharedStorage \| HighLevel |

## Clips

| Tool | Runtime | What it does |
|------|---------|--------------|
| `clip_list_ideas` | server | List clip ideas already saved for one source video (provider + fileId). — `scope`: account \| pipeline |
| `clip_swap_slot` | server | Swap one stretch of a joined clip idea for one of its alternates. |
| `clip_links` | server | The links between moments of analysed video. — `op`: topics \| pin \| hide \| unpin \| why \| cards \| people \| link_person; `state`: linked \| rejected \| none; `cardKind`: speech \| scene \| appearance \| text \| gap |
| `clip_choose_ideas` | server | Mark clip ideas as liked (chosen) or unliked by their index, so they can be generated into videos later. |
| `clip_get_context` | server | Get the transcript words surrounding a clip idea so you have context to extend/shorten it. |
| `clip_edit_bounds` | server | Extend or shorten a clip idea word-by-word. |
| `clip_add_idea` | server | Add a clip idea directly (without running the LLM), by transcript word range (startWordIdx + endWordIdx) or time range (start_sec + end_sec). |
| `clip_generate_ideas` | browser | Generate clip ideas from a source file's transcript using the local AI model in the connected browser. |

## Queue & review

| Tool | Runtime | What it does |
|------|---------|--------------|
| `queue_list` | server | List clips in the pipeline queue: your own, or a shared pipeline's when you pass its pipelineId. |
| `queue_approve` | server | PUBLISH WORKFLOW step 6: Approve a clip in the review queue after generate_social_meta, once the user said yes to it (userApproved). |
| `queue_schedule` | server | Schedule a clip for a SPECIFIC date/time and sync it to the GHL Social Planner. |
| `queue_post_now` | server | Immediately post an approved or scheduled clip to its selected social accounts via GHL. |
| `queue_get_social_meta` | server | Read the saved social copy (per-platform title, description, tags, CTA + platform_settings) for a review-queue clip. |
| `queue_set_social_meta` | server | Set the post text on a review-queue clip (exact text, no AI). |
| `queue_set_platform_settings` | server | Set per-post publishing options (post type, privacy, and platform toggles) for ONE platform on a review-queue clip. — `platform`: facebook \| instagram \| youtube \| tiktok \| linkedin \| pinterest \| google_business |
| `queue_reject` | server | Reject a clip in the review queue: takes back its scheduled posts, then removes it (the UI's Reject button). |
| `queue_delete` | server | Delete ANY queue item regardless of status (reviewing, approved, scheduled, or posted). |
| `queue_render_frames` | browser | QC step after a render finishes and before queue_approve: extracts stills from the clip's PRODUCED video (trimmed_video_url), so you see the real reframe, the row's own merge values and its resolved clip lengths, which … — `format`: jpg \| png \| webp |
| `queue_qc_render` | server, long-running | QUALITY-CONTROL step: run AFTER a render finishes and BEFORE queue_approve. |
| `queue_set_source_spans` | server | Record where a rendered clip was cut from: the ordered spans [{ provider, providerFileId, fromSec, toSec }] on the review item, so a multi-source cut keeps its provenance. |
| `queue_reorder` | server | Reorder queue items (drag-and-drop). |
| `queue_auto_schedule` | server | PUBLISH WORKFLOW step 7 (final): Auto-schedule approved clips into the next open posting slots from schedule rules, then sync to GHL Social Planner. |
| `queue_add_video` | server | Add a finished video to the review queue (To review) of one of the caller's pipelines, with its title, description and hashtags, so it can be approved, scheduled, auto-posted or posted now like any generated clip. |
| `queue_add_post` | server | Add a post to the review queue (To review) of one of the caller's pipelines: kind 'video', 'image' (text optional) or 'text' (text only, no media). — `kind`: video \| image \| text |
| `generate_social_meta` | browser | PUBLISH WORKFLOW: Generate platform-specific social copy for a review-queue item after queue_qc_render (title, description, hashtags, CTA). |

## Schedule

| Tool | Runtime | What it does |
|------|---------|--------------|
| `schedule_get_rules` | server | Read the recurring posting schedule (cadence) for your account or a specific pipeline: posts_per_day (frequency), time_slots (24h 'HH:MM'), timezone (IANA), active_days (0=Sun..6=Sat). |
| `schedule_set_rules` | server | Set the recurring posting schedule for a pipeline (its Auto post times under Publish settings) or, without pipelineId, the account default. |
| `calendar_get_week` | server | Read one avatar's look calendar week. |
| `calendar_set_day` | server | Write one calendar day or one hour: source photo, placeId, objectIds, clothes, activity. |
| `calendar_shift_week` | server | Return the Monday of the week delta weeks from the given Monday. |

## Social

| Tool | Runtime | What it does |
|------|---------|--------------|
| `social_accounts_list` | server | List the connected social accounts the caller can post to (their own + accounts shared with them; pass pipelineId to instead list the pipeline OWNER's accounts, which is what a shared pipeline actually posts through). |
| `social_accounts_import_own` | server | Import the social accounts in the Social Planner of the caller's own HighLevel (every location they linked by signing in to HighLevel, not our shared one) so they can be posted to. |
| `social_plan_get` | server | Support@ only. |
| `social_plan_attach_template` | server | Support@ only. |
| `social_plan_find_templates` | server | Support@ only. |
| `social_plan_attach_template_group` | server | Support@ only. |
| `social_plan_attach_video` | server | Support@ only. |
| `social_plan_import_clip_ideas` | server | Support@ only. |
| `social_plan_add_account` | server | Support@ only. |
| `social_plan_import` | server | Support@ only. |
| `social_plan_from_pipeline` | server | Support@ only. |

## Account, links & handoff

| Tool | Runtime | What it does |
|------|---------|--------------|
| `account_upload_link` | server | Mint a link the user opens in any browser to upload files (video/audio/images) straight into their account — use this whenever the user has a file you cannot fetch: a local recording, a camera card, or anything behind a… |
| `account_record_link` | server | Mint a link that opens a recording page in the user's browser so they can capture microphone audio, system/computer audio, their screen, or their webcam straight into their account — use this when the user needs to reco… — `purpose`: general \| voice-clone |
| `account_upload_links` | server | Follow up on links minted by account_upload_link: op:'list' shows the caller's recent links with how much of each budget has been spent (files/bytes used, whether a browser has claimed it, expiry) — use it to answer "di… — `op`: list \| revoke |
| `account_recordings` | server | List what the user has actually recorded through an account_record_link, newest first — this is how you answer "are they done?" and how you get the URL a recording landed on. — `kind`: recording \| voice-clone-sample \| any |
| `account_connect_link` | server | Return the link the user opens to connect a social account (TikTok, Instagram, YouTube, …) so clips can actually publish. |
| `translate` | server | Translate a script between English and a Kokoro language (en, es, fr, hi, it, ja, pt, zh). |
| `provider_browse` | browser | DO NOT CALL unless the user already has the app open on a desktop browser. — `provider`: HighLevel \| SharedStorage |

## AI models & voices

| Tool | Runtime | What it does |
|------|---------|--------------|
| `ai_account` | server | The person's own AI accounts (HeyGen, Higgsfield), connected with their own key in Settings. — `op`: list \| browse \| import \| models \| estimate |
| `ai_account_generate` | server | Make an image or video in the person's own HeyGen or Higgsfield account, paid from their balance there with their own key. |
| `ai_list_models` | server | List the available local (in-browser) AI models and the task categories (clipping, contentWriting, svgGraphics) they can be assigned to, plus which model is compatible with each category. |
| `ai_get_model_preferences` | server | Read the current per-task local AI model preferences. |
| `ai_set_model_for_task` | server | Choose which local AI model a task category uses (clipping, contentWriting, or svgGraphics), or set localImages / localVideos (AI pictures and videos for slides made in the user's browser; off composes the slide with a … — `category`: clipping \| contentWriting \| svgGraphics; `localImages`: on \| off; `localVideos`: on \| off |
| `ai_list_voices` | server | List TTS voices for narration (editor_add_voiceover) and AI presenters (editor_add_presenter): built-in Kokoro voices plus the caller's account-level Chatterbox clones (owned and shared). — `gender`: male \| female |
| `ai_list_image_prompts` | server | List this account's recent text-to-image prompts (Generate Image window Text / From images / Local + editor_generate_image + editor_compose_image). |
| `ai_load_model` | browser, long-running | Warm a model and report where work can run. — `category`: clipping \| contentWriting \| svgGraphics \| talkingPortrait |
| `ai_preview_voice` | browser, long-running | AUDITION TTS voices (Kokoro or Chatterbox clone: ids): synthesize a short spoken sample in the connected browser, upload each, and return a public audio URL. |
| `ai_create_cloned_voice` | browser, long-running | Create an account-level Chatterbox voice clone from one or more reference audio URLs. — `gender`: male \| female |
| `ai_content_generate_scenes` | server, long-running | Generate a Storyline's scenes in order in one call (what Generate remaining scenes sends; schedulable with scheduledFor). — `layout`: alternate \| shared_scene |
| `ai_content_compose_still` | server, long-running | Generate Image → From images, as one server call (schedulable with scheduledFor): compose a still from 1–6 photos and a prompt, keeping each photo's pose, body and room (keepScene, the default). |

## Generation

| Tool | Runtime | What it does |
|------|---------|--------------|
| `generate_videos_from_clips` | browser, long-running | Render a pipeline's liked clip ideas through the Merge Data table. |
| `generate_videos_from_csv` | browser, long-running | Add a CSV, or a spreadsheet by fileUrl, as a new merge import on the group (earlier imports stay, unchecked), select only it, and render it. |
| `generate_run` | browser, long-running | Render the Merge Data rows of the selected group (or groupId / groupIds / slots). — `mode`: all \| one \| range |
| `slide_plan` | server | Draft or build an ordered slideshow. — `narration`: off \| read \| explain; `captionStyle`: karaoke \| word-highlight; `sceneTransition`: cut \| crossfade \| dipToBlack |

## Video size

| Tool | Runtime | What it does |
|------|---------|--------------|
| `video_format_resolve` | server | Work out the exact canvas from whatever the user said, before building anything. — `orientation`: portrait \| landscape \| square; `resolution`: 720p \| 1080p \| 1440p \| 4k \| auto |

## Templates & components

| Tool | Runtime | What it does |
|------|---------|--------------|
| `template_list` | server | List the caller's video templates (ShotStack edits), newest first. — `kind`: authoring \| instance \| all |
| `template_get` | server | Inspect a saved template by id. |
| `template_clone` | server | Copy a template you can read into a new row you own. |
| `template_rename` | server | Rename a template. |
| `template_delete` | server | Delete one of the caller's templates by id. |
| `template_sources_list` | server | List the places a new template can be taken from on this site (the site's starter templates, and template packs its owner approved) with one page of one source's items. |
| `template_from_source` | server | Make the caller a template of their own from one item of a template source (template_sources_list): a copy they can edit, rename and delete, made the same way as any new template. |
| `template_author` | browser | Author a NEW whole-video template for one aspect ratio from a declarative element list (background, text, image, video) and save it as a template group on a pipeline. — `orientation`: portrait \| landscape \| square; `resolution`: 720p \| 1080p \| 1440p \| 4k \| auto |
| `template_render_image` | browser | Render one frame of a saved template to a still image in the connected browser and return its public URL. — `format`: jpg \| png \| webp |
| `template_render_video` | browser, long-running | ESCAPE HATCH: Render a single saved template directly to a video file in the connected browser — bypasses the pipeline's Merge Data table, so every merge field renders as its authored fallback and you get exactly one vi… — `outputQuality`: 480p \| 720p \| 1080p \| 1440p \| 4k \| auto \| project; `format`: mp4 \| webm \| mov; `codec`: h264 \| h265 \| vp9 \| av1 |
| `template_render_gif` | browser, long-running | Render a saved template to a short silent looping ANIMATED GIF, upload it, and return its public URL. — `frameRate`: 8 \| 12 \| 15; `quality`: 480p \| 720p \| 1080p \| 1440p \| 4k \| project |
| `template_render_audio` | browser, long-running | Export a saved template's audio mix (every audio track, voiceover and clip soundtrack) to a file, upload it, and return its public URL. — `format`: wav \| aac \| mp3 \| flac \| ogg; `sampleRate`: 44100 \| 48000 \| 96000 |
| `template_component_list` | server | List template component kinds and motion recipes; pick slugs, never coordinates. — `family`: scene \| graphic; `owner`: me \| shared \| all |
| `template_component_get` | server | Get one template component (zones + recipe specs). |
| `template_component_compose` | server | Compose picked template components into one ShotStack master per ratio. — `sceneTransition`: cut \| crossfade \| dipToBlack |
| `template_component_insert` | browser | Insert a scene kind or a motion graphic kind onto the open timeline at the playhead (or atTime). |
| `template_component_pick` | server | Deterministic picker: given source hints, return an ordered scene list of template component kinds. |
| `template_component_save` | browser | Save clips on the open timeline as my graphic: a user kind (slug user_<id>) with media and text slots inferred from the clips. |
| `template_component_put` | server | Store a user graphic kind (the shape template_component_save builds) on this account, replacing the one with the same slug. |
| `template_component_share` | server | Share a user graphic you own with everyone on your team (teamWide: true), or make it private again (teamWide: false or left out). |

## Editor (browser)

| Tool | Runtime | What it does |
|------|---------|--------------|
| `editor_begin` | browser | Start a FRESH editor project (empty canvas, optional solid background) in the connected browser; later editor_* calls build on it until editor_save_template. — `orientation`: portrait \| landscape \| square; `resolution`: 720p \| 1080p \| 1440p \| 4k \| auto |
| `editor_open` | browser | Load a SAVED template into the connected browser editor — the counterpart to editor_begin. |
| `editor_import_pptx` | browser, long-running | Turn a PowerPoint deck (.pptx) into a NEW saved template: each slide a scene, every text box, picture, shape, table cell, video and background its own clip named as the deck names it ("Title 1", "Group 2 / Picture 3"). — `size`: deck \| landscape \| vertical \| square |
| `editor_state` | browser | Inspect the CURRENT in-browser editor project: name, dimensions, timeline duration, and every track with its clips (id, type, start, duration, and when set mergeKey + timing policy); tracks[].index 0 is the front (top r… |
| `editor_get_clip` | browser | Read the full Inspector-level detail of a single clip in the CURRENT in-browser project by clipId: start/duration, the clip's timing *policy* (`timing.length` / `timing.anchor` — source/fill/end, not just the authored s… |
| `editor_add_track` | browser | Add an empty track of a given type to the current project. — `type`: video \| audio \| image \| text \| graphics \| captions \| presenter \| background |
| `editor_add_media` | browser | Upload/add an image, video, or audio file (by URL) to the current project. — `kind`: image \| video \| audio; `fit`: cover \| contain |
| `editor_add_text` | browser | Add an editable text clip to a text track (auto-created unless trackId given). — `textAlign`: left \| center \| right; `animation`: none \| typewriter \| fade \| slide-left \| slide-right \| slide-up \| slide-down \| scale \| blur \| bounce \| rotate \| wave \| shake \| pop \| glitch \| split \| flip \| word-by-word \| … |
| `editor_add_svg` | browser | Add an SVG (raw markup) to a graphics track (auto-created unless trackId given), fit to a fraction of the canvas. — `whiteboardHand`: hand \| marker \| pen \| pencil \| none \| realistic-hand \| realistic-hand-light \| realistic-hand-tan \| realistic-hand-brown \| realistic-hand-dark \| cartoon-hand |
| `editor_add_lottie` | browser | Add a LOTTIE (Bodymovin) animation to a graphics track, auto-created unless trackId is given — the animated counterpart to editor_add_svg, for the sort of looping motion graphic you find on LottieFiles: badges, ticks, l… — `op`: add \| update \| remove \| list |
| `editor_plugin_clip` | browser | Clips of an installed clip kind, such as a countdown timer (builtin/countdown). — `op`: kinds \| add \| update |
| `editor_add_captions` | browser | Add karaoke/rich captions to a captions track (auto-created; set newTrack:true to force a new one). — `position`: top \| center \| bottom; `animationStyle`: none \| word-highlight \| word-by-word \| karaoke \| bounce \| typewriter \| pop \| fade \| slide \| highlight |
| `editor_captions_from_audio` | browser | BEST-EFFORT speech-to-text: transcribe an existing audio/video clip with the in-browser Whisper model and add word-timed captions on a new captions track. |
| `editor_set_props` | browser | Set Inspector properties on a clip in one call (all optional): pipPreset layout (position + scale together), transform (x, y, scale/scaleX/scaleY, rotation, opacity, anchorX/anchorY, fit), align {h, v}, blendMode/blendO… — `pipPreset`: top-left \| top-right \| bottom-left \| bottom-right \| split-left \| split-right \| split-top \| split-bottom \| center-small \| center-medium \| fullscreen; `fit`: cover \| contain |
| `editor_set_transition` | browser | Apply Entry/Exit transitions to a clip, or a cross-clip transition over a cut. — `type`: crossfade \| dipToBlack \| dipToWhite \| wipe \| slide \| zoom \| push; `direction`: left \| right \| up \| down |
| `editor_set_keyframes` | browser | Set RAW keyframes on any clip — text, media, or svg/shape/sticker — for full manual animation. — `units`: px \| fraction |
| `editor_set_motion_path` | browser | Move a clip along a path by generating position keyframes from waypoints. |
| `editor_animate_text` | browser | Apply a text-animation preset to a text clip (fade, slide-up/down/left/right, scale, pop, bounce, blur, flip, typewriter, word-by-word, wave, glitch, rainbow, …, or the owner/name id of one a plugin registered in that e… — `preset`: none \| typewriter \| fade \| slide-left \| slide-right \| slide-up \| slide-down \| scale \| blur \| bounce \| rotate \| wave \| shake \| pop \| glitch \| split \| flip \| word-by-word \| … |
| `editor_add_scene3d` | browser | Add a 3D SCENE: a rectangle of the canvas (x, y, width, height as 0..1 canvas fractions; 1 x 1 fills the frame) into which a live Three.js world is drawn, with its own camera, lights and background. — `op`: add \| update \| remove \| list; `followMode`: aim \| track |
| `editor_add_object3d` | browser | Put an OBJECT in a 3D scene: a primitive, a GLB/GLTF model, or a rigged .vrm avatar (kind avatar, lip-syncs). — `op`: add \| update \| remove \| list \| action \| take \| speech; `gait`: walk \| jog \| run; `kind`: primitive \| glb \| avatar |
| `editor_add_particle` | browser | Attach a particle effect (dissolve, explode, implode, confetti, dust, sparkle, disintegrate, pixelate, shatter, morph — or a preset id, built in or the owner/name id of one a preset pack or plugin registered in that edi… |
| `editor_add_presenter` | browser, long-running | Add an AI PRESENTER that narrates a script: Kokoro TTS speech, a baked talking-presenter video, the narration audio and karaoke captions, synced and re-editable in the Inspector. — `mode`: talking-object \| avatar; `position`: corner \| side \| center \| full; `talkingObjectSource`: ai \| upload |
| `editor_add_voiceover` | browser, long-running | Add a NARRATION VOICEOVER with no on-screen presenter: Kokoro TTS speaks the script into an audio clip and by default adds karaoke captions (Whisper-aligned timing, your script as the text). — `position`: top \| center \| bottom; `animationStyle`: none \| word-highlight \| word-by-word \| karaoke \| bounce \| typewriter \| pop \| fade \| slide \| highlight |
| `editor_render_preview` | browser | Render the CURRENT project to a still IMAGE at a time, upload it, and return its public URL: the way to VERIFY authoring as you go, and the still-export path (jpg/png/webp). — `format`: jpg \| png \| webp |
| `editor_render_gif` | browser, long-running | Render a short silent looping ANIMATED GIF of the CURRENT in-browser project, upload it, and return its public URL. — `frameRate`: 8 \| 12 \| 15; `quality`: 480p \| 720p \| 1080p \| 1440p \| 4k \| project |
| `editor_export_video` | browser, long-running | Export the CURRENT project to a video file (mp4, webm, mov) at any size, upload it, and return its public URL, without saving a template first. — `format`: mp4 \| webm \| mov; `codec`: h264 \| h265 \| vp9 \| av1; `quality`: 480p \| 720p \| 1080p \| 1440p \| 4k \| project |
| `editor_export_audio` | browser, long-running | Export the CURRENT in-browser project's audio mix (every audio track, voiceover and clip soundtrack) to a file, upload it, and return its public URL. — `format`: wav \| aac \| mp3 \| flac \| ogg; `sampleRate`: 44100 \| 48000 \| 96000 |
| `editor_list_export_sources` | browser | List the footage on the CURRENT timeline that is BELOW a given export size and would be upscaled — read-only, no jobs started. — `quality`: 480p \| 720p \| 1080p \| 1440p \| 4k \| project |
| `editor_prepare_export_sources` | browser, long-running | Persist-upscale every timeline source that is below a given export size, ONCE, then re-point the clips at the sharp copies. — `quality`: 480p \| 720p \| 1080p \| 1440p \| 4k \| project |
| `editor_save_template` | browser | Save the CURRENT project as a re-editable template (ShotStack-shaped edit JSON) and return its templateId. |
| `editor_edit_clip` | browser | Timeline surgery on one clip: delete (leave a hole; later clips keep their times), rippleDelete (close the gap on that track only — later clips on the same track slide left; other tracks stay put), rippleDeleteRange (re… — `op`: delete \| rippleDelete \| rippleDeleteRange \| split \| duplicate \| move \| trim \| trimToPlayhead \| slip \| slide \| roll \| separateAudio \| copy \| paste \| setVolume \| setPan \| nest |
| `editor_edit_track` | browser | Track-level operations: delete, rename, reorder, lock/unlock, hide/show, mute/unmute, solo, setVolume, setPan, and addAdjustmentLayer (an effect layer that grades the whole frame while it is on screen, whatever its trac… — `op`: delete \| rename \| reorder \| lock \| hide \| mute \| solo \| setVolume \| setPan \| addAdjustmentLayer |
| `editor_set_text` | browser | Restyle an EXISTING text clip: change its wording and every typography property. — `fontStyle`: normal \| italic; `textDecoration`: none \| underline \| line-through \| overline; `textAlign`: left \| center \| right \| justify |
| `editor_set_effects` | browser | Set how a clip LOOKS, in one call: the filter chain, colour grading, a 3D LUT, chroma key and background removal. |
| `editor_set_mask` | browser | Mask a clip so only part of it shows. — `op`: add \| update \| delete \| clear \| list; `shape`: rectangle \| ellipse \| polygon \| freehand |
| `editor_set_crop` | browser, long-running | Crop a clip, or reframe it automatically. — `fillMode`: blur \| black; `ratio`: 9:16 \| 1:1 \| 16:9 \| 4:5 \| 4:3 |
| `editor_set_audio` | browser, long-running | Set how a CLIP sounds: level, pan, fades, a volume envelope, its EQ/compressor/reverb/delay/noise-reduction chain, and ducking under a voice track. |
| `editor_add_sound` | browser | Browse the built-in royalty-free MUSIC and SOUND-EFFECTS catalog and drop a sound onto the timeline. — `op`: list \| add; `category`: music \| sfx \| ambient \| vocals \| foley |
| `editor_set_speed` | browser | Retime a CLIP: a constant speed, reverse, a speed ramp, freeze frames, and pitch correction. |
| `editor_auto_edit` | browser, long-running | Automatic editing passes over a clip. — `op`: analyzeSilence \| cutSilence \| analyzeBeats \| splitOnBeats \| syncToBeats; `syncMode`: smart \| one-per-beat \| preserve-duration; `beatSubdivision`: 1 \| 2 \| 4 |
| `editor_track_motion` | browser, long-running | Track a moving object in a video clip, then pin another clip (text, shape, logo, blur) to it so it follows. — `op`: track \| attach \| detach \| list; `algorithm`: opticalFlow \| face |
| `editor_add_shape` | browser | Add a vector shape or an emoji to the timeline, or restyle a shape you already added. — `op`: add \| restyle; `shape`: rectangle \| circle \| ellipse \| triangle \| arrow \| line \| polygon \| star |
| `editor_captions_io` | browser | Read, write and edit the caption track as SRT. — `op`: import \| export \| list \| update \| updateGroup \| remove \| clear \| stylePreset \| listStylePresets |
| `editor_add_marker` | browser | Put labelled markers on the timeline, and read them back. — `op`: add \| update \| remove \| list |
| `editor_set_project` | browser | Project-level settings and in-project media housekeeping, one op per call. — `op`: updateSettings \| rename \| bindMergeField \| setTiming \| listMedia \| deleteMedia \| renameMedia \| replaceMedia; `orientation`: portrait \| landscape \| square; `resolution`: 720p \| 1080p \| 1440p \| 4k \| auto |
| `editor_history` | browser | Undo, redo, and read the edit history. — `op`: list \| undo \| redo \| snapshot \| listSnapshots \| restore |
| `editor_generate_image` | browser, long-running | Generate stills from a text prompt (same flow as the editor Generate Image window). — `provider`: chrome \| comfy \| heygen \| higgsfield; `shape`: portrait \| square \| landscape; `fit`: cover \| contain \| fill \| none |
| `editor_compose_image` | browser, long-running | Compose one still from 1–6 source photos plus a prompt on the cloud worker (needs comfy_image_edit=pass). — `editModel`: klein \| qwen-edit-2511 |
| `editor_compare_media` | server | Score image URLs against a reference (or the first image with a face): AuraFace face cosine plus a histogram body score. |
| `editor_animate_image` | browser, long-running | Turn a still image into a short moving clip in the connected browser tab, and add it to the timeline (add:false leaves it in the media library). — `videoModel`: wan-14b \| wan-5b; `provider`: chrome \| comfy \| heygen \| higgsfield; `resolution`: 480p \| 720p |
| `editor_generate_portrait` | browser, long-running | Make a talking-head clip from one photo and a script, in the connected browser tab: Kokoro speaks the script, then the face is animated to it, and the clip is added to the timeline (add:false leaves it in the media libr… — `quality`: preview \| quality; `fit`: cover \| contain \| fill \| none |
| `editor_generate_mesh` | browser, long-running | Turn a still into a rigged 3D character GLB on the cloud worker: TRELLIS mesh, Real-ESRGAN texture, a Mixamo rig, and face morphs on the mouth: speech (aa/ih/ou/ee/oh + jawOpen) plus idle blinks, look, brows and smile w… |
| `editor_generate_product_mesh` | browser, long-running | Turn a product still into a textured packshot GLB on the cloud worker: Real-ESRGAN 4× (or 2×) the source still when it is under 1536px on the long side, a plain-backdrop cutout (a busy photo is redrawn on a plain backdr… |
| `editor_replay_generation` | server | Replay a finished Clore Comfy image or video at a new resolution or aspect ratio, using the seed and the other inputs stored on that result. — `ratio`: 16:9 \| 9:16 \| 1:1; `shape`: portrait \| square \| landscape |
| `editor_interview` | server, long-running | Street Interview: two people drawn from a description or a photo each, placed on a described or photographed place, speaking lines in turn with a reporter's microphone between them. — `leftEngine`: kokoro \| chatterbox; `rightEngine`: kokoro \| chatterbox |
| `editor_animate_scene` | browser, long-running | Turn a still into a short 2D scene video on the cloud worker: Wan 2.2 I2V 14B walks the character, or T2V 14B invents the clip (backend t2v). — `videoModel`: wan-14b \| wan-5b; `talkingStyle`: auto \| photo \| stylized; `ratio`: 16:9 \| 9:16 \| 1:1 |
| `editor_open_saved_job` | browser | The jobs the person's Hugging Face saved to their own bucket (every Hugging Face job is saved there before it starts; Settings → My GPU → Connections), guests included. — `op`: list \| open |
| `editor_upscale_video` | browser, long-running | 2× (default) or 4× a finished clip on the cloud worker with Real-ESRGAN ncnn (Video2X-style: extract frames → upscale → remux audio). — `scale`: 2 \| 4; `model`: animevideov3 \| x4plus \| x4plus-anime |
| `editor_photo` | browser | Layered photo editing on an image: layers with blend modes and opacity, the three retouch tools, and the eight adjustments — then `export`, which renders the composite into the media library as an ordinary image. — `op`: list \| open \| create \| addLayer \| removeLayer \| reorderLayers \| setLayer \| duplicateLayer \| retouch \| addAdjustment \| updateAdjustment \| removeAdjustment \| flatten \| export; `blendMode`: normal \| multiply \| screen \| overlay \| softLight \| hardLight \| colorDodge \| colorBurn \| difference \| exclusion \| hue \| saturation \| color \| luminosity; `tool`: spotHeal \| cloneStamp \| redEyeRemoval |
| `editor_ai_scene` | browser, long-running | Author an AI Scene on the timeline: a run of AI-generated video clips (hops) that play end to end and move as one block, plus the recipe behind them (cast, stills, prompts, narration, voice). — `op`: get \| create \| set \| add_hop \| remove_hop \| reorder_hops \| import \| composeStill \| generate \| regenerate \| delete; `mode`: t2v \| i2v \| local; `talkingStyle`: auto \| photo \| stylized |
| `editor_ai_image` | browser, long-running | Author an AI Image on the timeline: a generated still that keeps the recipe that made it, so it can be regenerated after a prompt or reference change instead of rebuilt. — `op`: get \| create \| set \| generate \| delete; `mode`: t2i \| i2i \| compose |
| `editor_preview_merge_row` | browser | Preview one Merge Data row on the open template, or list the rows and their values. |
| `editor_set_motion` | browser | Set any clip's motion from enum knobs (enter, rest, idle, exit, frame, path, emphasis, speed, follow) or mark it 'custom'. — `look`: clean \| punchy \| playful \| corporate \| cinematic |
| `editor_set_look` | browser | Set the project Look (clean, punchy, playful, corporate, cinematic). — `look`: clean \| punchy \| playful \| corporate \| cinematic |
| `editor_graphics_contact_sheet` | browser, long-running | One strip of 320 px frames (8 per row) at each graphic clip's midpoint on the timeline (timeline: true), or at the given beat times. |

## Visual understanding

| Tool | Runtime | What it does |
|------|---------|--------------|
| `media_understand` | server, long-running | Ask a vision model what is in stills or sampled video frames (describe, objects, OCR, a question, or compare pictures). — `mode`: describe \| objects \| ocr \| ask \| compare |

## Jobs

| Tool | Runtime | What it does |
|------|---------|--------------|
| `mcp_job_status` | server | Poll a longRunning job by jobId (only a result with status running; editor_state is sync). |
| `mcp_job_list` | server | List this account's recent mcp_jobs (pending, running, paused, done, error). — `status`: pending \| running \| paused \| done \| error |
| `mcp_job_cancel` | server | Cancel one pending, running, or paused mcp_job you own (does not cascade to dependents — use mcp_job_delete for that). |
| `mcp_job_pause` | server | Pause a pending or running mcp_job you own, or pass all:true to pause every live job. |
| `mcp_job_resume` | server | Resume a paused mcp_job you own, or pass all:true to resume every paused job. |
| `mcp_job_reorder` | server | Set the drain order of this account's pending and paused mcp_jobs. |
| `mcp_job_delete` | server | Remove a pending, running, or paused mcp_job you own. |

## Product Lab

| Tool | Runtime | What it does |
|------|---------|--------------|
| `product_lab_catalog` | server | Product Lab type catalog and strategy copy. |
| `product_lab_list` | server | List Product Lab offers the caller owns or that were shared with them. |
| `product_lab_get` | server | Get one Product Lab offer: plan, intake, strategy, stack items, listing kit. |
| `product_lab_create` | server | Create a Product Lab offer from optional intake and/or an existing plan JSON. |
| `product_lab_update` | server | Patch offer name, intake, plan JSON, collaboratorsMayGenerate (owner), or outline. |
| `product_lab_delete` | server | Delete a Product Lab offer. |
| `product_lab_duplicate` | server | Copy an offer you can view. |
| `product_lab_plan` | server | Plan a low-ticket offer with AI (two passes on a cloud editor box) or a starter outline if no box is free. |
| `product_lab_rewrite_listing` | server | Rewrite sales copy / email / social posts for an offer (one extra Qwen pass). |
| `product_lab_add_item` | server | Add a generated draft stack item (title, kind, role, brief). — `kind`: pdf \| worksheet \| images \| slideshow \| talking_avatar \| t2v \| i2v \| file; `role`: core \| bonus \| extra |
| `product_lab_attach_file` | server | Attach an existing library file (url or media file id) as a ready stack extra. — `kind`: file \| pdf \| worksheet; `source`: attached \| uploaded |
| `product_lab_update_item` | server | Patch one item title/brief/value. |
| `product_lab_remove_item` | server | Unlink a stack item. |
| `product_lab_build_item` | server | Build or regenerate one stack item as the offer owner. |
| `product_lab_build` | server | Build every draft/failed stack item. |
| `product_lab_zip` | server | Build a listing-kit zip (README, listing/, human filenames) and return a signed zipUrl plus per-file URLs. |
| `product_lab_share` | server | Owner: share with a user identifier or email (pending invite), or mint an open link (link:true). — `role`: editor \| viewer |
| `product_lab_unshare` | server | Remove a share (owner, or leave your own). |
| `product_lab_list_shares` | server | Owner: list collaborators and pending email/link invites for an offer. |
| `product_lab_revoke_invite` | server | Owner: revoke an unused invite by invite id from product_lab_list_shares, or by the email it was sent to. |
| `product_lab_accept_invite` | server | Accept a Product Lab invite token (from product_lab_share link or email). |
| `product_lab_status` | server | Poll an offer: item statuses, mcp_jobs for image/video, ownerEntitled, canGenerate. |
| `product_lab_list_local_documents` | browser | DO NOT CALL unless the user already has the app open on a desktop browser. |
| `product_lab_attach_local_document` | browser | DO NOT CALL unless the user already has the app open on a desktop browser. |

## Livestream

| Tool | Runtime | What it does |
|------|---------|--------------|
| `livestream_status` | server | Livestream sidecar status for the support box: live flag, playlist vs live compositor, active playlist, now playing, playheadSec, GPU mode, speak queue, and the RTMP ingest block (including the stream key). |
| `livestream_start` | server | Start a livestream on the livestream worker (LIVESTREAM_WORKER_URL). — `mode`: playlist \| live |
| `livestream_stop` | server | Stop outbound RTMP and the current publisher (file ffmpeg or live page). |
| `livestream_playlists` | server | List this user's named livestream playlists (id, name, itemCount, active, enabled, loop, canvasRatio). |
| `livestream_playlist_create` | server | Create an OBS livestream playlist. |
| `livestream_playlist_delete` | server | Delete a named livestream playlist. |
| `livestream_playlist_switch` | server | Select which playlist the editor/MCP treat as current. |
| `livestream_playlist_get` | server | Ordered playlist items (id, kind, name, pipelineId, groupId, fileId, url, rowCount, missing). |
| `livestream_playlist_set` | server | Replace membership and/or name, canvasRatio (any w:h — 16:9, 9:16, 1:1, 4:5, 16:10, …), optional canvasWidth/canvasHeight pixels, loop, endItem, enabled (Off idles the OBS player at ~60s), idleImageUrl (HTTPS still show… |
| `livestream_playlist_add` | server | Append items: {kind:source, url\|pipelineId+fileId, mediaKind?, durationSec?} (video, photo, or audio — photos default to 8s hold) or {kind:template_group, pipelineId, groupId}. |
| `livestream_playlist_remove` | server | Remove by playlist item id (not pipeline group id). |
| `livestream_playlist_reorder` | server | Same membership, new order (itemIds permutation). |
| `livestream_obs_link` | server | Mint the OBS Browser Source URL for a playlist (authorize hop + ot=). |
| `livestream_skip` | server | Skip the current OBS playlist slot (bumps skip_epoch). |
| `livestream_seek` | server | Seek the OBS playlist playhead (slot index and/or timeSec). |
| `livestream_set_loop` | server | Set loop on a playlist (omit playlistId = active). |
| `livestream_set_template` | server | Pick or swap the live-mode OpenReel template. |
| `livestream_set_idle` | server | Looping hold clip while playlist speak bakes (character sitting, bumper). |
| `livestream_captions` | server | Live-mode only. |
| `livestream_speak` | server | Speak a turn on the livestream worker (LIVESTREAM_WORKER_URL). — `delivery`: live \| playlist |
| `livestream_speak_queue` | server | Pending/playing/rendering speak turns (id, text, voiceId, delivery, status, queueItemId). |
| `livestream_speak_cancel` | server | Cancel one speak turn by id, or all not-yet-playing / not-yet-inserted turns. |

## Workers (fleet)

| Tool | Runtime | What it does |
|------|---------|--------------|
| `worker_status` | server | List Clore/Salad GPU boxes with lifecycle status, what they are doing (idle / Chrome / Comfy / Qwen 3.8 27B / livestream), whether this account can occupy one (usable — false while gpuMode=llm), and which closed weight … — `provider`: clore \| salad \| manual |
| `worker_use` | server | Occupy one GPU box for this account's Chrome / editor session. — `provider`: clore \| salad \| manual |
| `worker_prefetch` | server | Support@: ask a GPU box to pull (or retry) a closed weight bundle (others: boxes pull it at start-up): retry a failure, start the TRELLIS packshot on a box that already finished first-boot, pull qwen38-27b before worker… — `bundle`: realesrgan \| trellis \| qwen-image \| flux2-klein \| qwen-image-edit \| wan-i2v-14b \| wan-t2v-14b \| wan-s2v-14b \| wan-draft-lora \| wan-ti2v-5b \| qwen38-27b \| qwen3vl-8b \| nsfw-384 \| vision-index |
| `worker_recycle` | server, support@ | Support@ only. |
| `worker_fleet` | server, support@ | Support@ only. |
| `worker_rent` | server, support@ | Support@ only. — `family`: ai-image-video \| browser-editor |
| `worker_test` | server, support@ | Support@ only. — `kind`: probe \| txt2img \| image_edit \| i2v \| t2v \| transcribe \| render_transcript \| llm \| set_cuboid |
| `worker_llm` | server, support@ | Support@ only. |
| `worker_chrome_reload` | server, support@ | Support@ only. |
| `worker_rtmp` | server, support@ | Support@ only. |
| `worker_dedicate` | server, support@ | Support@ only. |
| `worker_cordon` | server, support@ | Support@ only. |

## Short links

| Tool | Runtime | What it does |
|------|---------|--------------|
| `link_list` | server | List the short links in one of the person's fRedirects (the default unless fredirect names another): id, publicUrl, destinationUrl, title, qrImageUrl (public PNG) and clicks/sales so far. |
| `link_domains` | server | List the hostnames the person's fRedirects can make links on, each with the fRedirect it belongs to (fredirect) and whether that is their default. |
| `link_create` | server | Make a short link in the person's fRedirect: domainId (from link_domains; the link is made on that domain's fRedirect) and destinationUrl (http or https). — `mode`: redirect \| bonus; `socialStyle`: logos \| logos_names \| avatars_names |
| `link_stats` | server | Clicks, uniques, sales (conversions, amount) and sign-ups for one link in the person's fRedirect (pass the fredirect link_list answered with), with byDay. |

## Other

| Tool | Runtime | What it does |
|------|---------|--------------|
| `scheduled_call` | server | Calls kept to run later (sent with scheduledFor). — `op`: list \| update \| pause \| resume \| cancel \| run_now; `runOn`: auto \| tab \| cloud \| machine |
| `tool_server` | server | The person's own tool servers: remote MCP servers (Higgsfield's, HeyGen's, any other) they connected in Settings, reached through Action Editor. — `op`: list \| tools \| save |
| `tool_server_call` | server | Call one tool on one of the person's own tool servers (a remote MCP server they connected in Settings). |
| `voice_share` | server | Owner: add/remove a Chatterbox clone share or mint /cloned-voice-invite/{token}. |
| `voice_update` | server | Owner: rename a Chatterbox clone or set stored exaggeration (0–1.5). |
| `content_plan_get` | server | The person's own content plan: a review of their website and social accounts, the public accounts to watch in their industry and what to study there, what is working in their market (market, and marketPosts: posts that … — `format`: talking-head-captions \| pov \| listicle-text \| green-screen \| stitch-reaction \| before-after \| day-in-the-life \| tutorial-screen \| storytime \| skit \| product-demo \| street-interview \| montage-vo; `vote`: 1 \| 0 \| -1 |

## Runtime summary

- **278 server tools** — no browser tab required
- **85 browser tools** — require a signed-in tab + relay
- **47 long-running** — return `{ status: 'running', jobId }`; poll `mcp_job_status` (or `check_status`) until `done`

These counts are asserted against the registry by `test/mcp-tool-registry-parity.test.ts`.

## Skills

- [Overview](./overview.md)
- [Publish workflow](./publish-workflow.md)
- [Clip pipeline](./clip-pipeline.md)
- [Template authoring](./template-authoring.md)
- [Template components](./template-components.md)
- [Motion graphics](./motion-graphics.md)
- [AI content](./ai-content.md)
- [3D scenes](./scene3d.md)
- [Sets](./sets.md)
- [Choose a voice](./choose-a-voice.md)
- [Link ingestion](./link-ingestion.md)
- [Visual understanding](./media-understand.md)
- [Media search](./media-search.md)
- [Product Lab](./product-lab.md)
- [Livestream](./livestream.md)
- [Where jobs run](./where-jobs-run.md)
- [Image to template](./image-to-template.md)

Human pages (not MCP resources): [ChatGPT setup](./chatgpt-setup.md), [Local AI inventory](./local-ai-inventory.md).
