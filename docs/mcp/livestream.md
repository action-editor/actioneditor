# Livestream playlists (OBS) and Clore sidecar

**Default path — every account.** Named playlists in the editor left rail. Membership is `settings.items`: pipeline **sources** and/or **template groups**. OBS on the user's machine encodes. Cloud MCP never talks to `localhost:4455` and never occupies a Clore box.

**Support@ only.** `livestream_start` / `stop` / speak / template / idle drive the mediaMTX + FFmpeg sidecar on the livestream worker (`LIVESTREAM_WORKER_URL`). Stream keys stay on that box (`worker_rtmp`).

Read this before any `livestream_*` call.

## OBS playlist (all users)

1. `livestream_playlists` or create with `livestream_playlist_create`. Name defaults to Livestream 1, Livestream 2, … if omitted or generic (`New Livestream`, `stream-probe`). New playlists start **Off** — turn them on with `livestream_playlist_set { enabled: true }` (or the Stream toggle) before OBS should play.
2. Add items with `livestream_playlist_add`:
   - `{ kind: "source", url: "https://…" }` — video, photo, or audio
   - `{ kind: "source", pipelineId, fileId }` — file already in that pipeline's source kit
   - Photos hold for `durationSec` (default 8). Audio plays through. They do not become a template group.
   - `{ kind: "template_group", pipelineId, groupId }` — video groups only (folders 400)
3. Local files on the user's machine: `account_upload_link` into the pipeline, then add with `pipelineId` + `fileId`. Do not ask them to paste a local path.
4. `livestream_playlist_reorder { itemIds }` — permutation of current ids. Does not restart the playing item.
5. `livestream_playlist_remove { itemIds }` — playlist item ids. Removing the playing item advances OBS.
6. `livestream_playlist_set` can also set `name`, `canvasRatio` (any `w:h` — `16:9` default, `9:16`, `1:1`, `4:5`, `4:3`, `21:9`, `16:10`, …), optional `canvasWidth`/`canvasHeight` for an exact pixel size, `loop`, `endItem`, `enabled`, `restartEveryHours` (default 24, `null` to disable), `restart: true` to reload the player now. A source or group at a different size should be converted to the playlist canvas (source → new template group at that size; group → add a template at that size).
7. `loop: false` **requires** `endItem` (source or template group). After the last clip that bumper loops until skip or OBS stops. `enabled: false` parks the OBS player (~60s poll, no slot lookups). If `idleImageUrl` is set it shows that still; otherwise a “Livestream is off” card. On again reloads the Browser Source. A 24h restart reloads the player and starts the playlist over — it does not stop OBS RTMP.
8. A **template group is not one clip**. At play time it expands to every non-`ignored` merge row at `canvasRatio` (same count as `generate_run` for that group × that ratio). Empty merge table → one play with authored fallbacks.
9. `livestream_obs_link` → paste into OBS Browser Source sized to the playlist canvas (1080 on the short side unless custom pixels were set). Uncheck shutdown-when-hidden. Check **Control audio via OBS**. Facebook server + key stay in OBS Settings → Stream.
10. `livestream_skip` / `livestream_seek` write the per-playlist playhead (`skip_epoch`). While On, the player preloads the next clip and polls every ~10s (poll revises the queued next; clip-to-clip does not wait). While Off (or after a 401/404) it does not.

Playback: preview compositor unless that group/row already has a generate MP4 at the playlist ratio. Sources play as media. Stale pipeline/source refs are skipped. Before a bake, template MP3s / soundtrack / audio-track clips play via the same mute→play kick as playlist sources (video-clip audio on the template stays silent until generate).

Do **not** call `livestream_start` for this path. Do not enqueue `mcp_jobs`.

## Clore sidecar (support@)

`livestream_start { mode: "playlist" }` resolves `settings.items` to downloadable files and `pushSync`s the box. `mode: "live"` is the OpenReel compositor (exclusive GPU). Hidden from `tools/list` unless the caller is support@.
