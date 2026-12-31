# Action Editor desktop app

An Electron app with two ways of showing the editor:

- **Offline or signed out:** a copy of the editor bundled into the app, served
  by a local Node server on `http://127.0.0.1:47615`. It is the guest editor
  built with `PUBLIC_DESKTOP=1` and needs no network.
- **Signed in and online:** the live site, `https://www.actioneditor.com`,
  loaded in the app's window. A person with an account on another Action Editor
  site names it on the sign-in screen (**Use another site**), and the app then
  signs in to that one. `AE_DESKTOP_DEFAULT_SITE=https://video.example.com` when
  the app is built makes that site the one it starts with.

`src/preload.ts` puts `window.actionEditorDesktop` on both, and on nothing else.

This folder has its own `package.json` and is not part of the pnpm workspace:
Electron and its packager are installed here only.

## Run it from source

```sh
pnpm desktop:build:web          # the bundled copy, into .output-desktop/
pnpm desktop:fonts              # once: every font the editor offers (9 MB)
pnpm desktop:models             # once: the voice model and the two captions models (--whisper adds the window's own, 801 MB)
pnpm desktop:binaries           # once: llama-server, whisper.cpp and FFmpeg, from checksum-pinned downloads
                                # and source (needs cmake; an Intel Mac also needs nasm)
(cd desktop && npm install)     # once
pnpm desktop:dev                # builds src/ and starts Electron
```

Switches (environment variables):

| Variable | Effect |
|---|---|
| `AE_DESKTOP_OFFLINE=1` | Refuses every request that is not to this computer, and logs each one. For checking that nothing needs the network. |
| `AE_DESKTOP_START=live` | Opens the live site instead of the bundled copy. |
| `AE_DESKTOP_DEVTOOLS=1` | Opens the developer tools. |
| `AE_DESKTOP_USER_DATA=<folder>` | A data folder of its own for a test run, so the real one is left alone. |
| `AE_DESKTOP_PLUGIN_PICK=<path>` | Tests only: answers the "Add plugin…" and "Load a folder" file dialogs with this path. |
| `AE_DESKTOP_PLUGIN_APPROVE=1` (or `0`) | Tests only: answers a plugin's permission prompt with Allow (or Don't Allow). |

## The bundled copy

`pnpm desktop:build:web` builds the editor as a TanStack Start server (Nitro's
`node-server`) into `.output-desktop/`, and the app starts its
`server/index.mjs` as a child on a fixed loopback address (`src/server.ts`).

How this build differs from the website's:


- The browser's files are under `public/assets/`, beside the copied `public/`
  files. The server holds a list of every file in `public/`, so a file added
  to the folder after the build is not served.
- The public switches it was built with (`PUBLIC_*`) are in
  `desktop-env.json` beside the server. The browser's files have them written
  in; the server reads its environment when it runs, so the app passes it the
  same ones.
- `sharp` is taken out after the build. It is the only native module the
  server would carry, only for the system that built it, and no route the
  desktop copy answers loads it.
- Files under `public/` are answered before the app's own rules run, so the
  check that a request is addressed to this app (`lib/desktop/proxy-rules.ts`)
  covers pages and not those files. They are the same files the website serves
  to anyone.

## What works with no network

Requests the editor makes for a font (Google Fonts) or a model file (Hugging
Face) are answered from files inside the app when it has them
(`src/assets.ts`, `lib/desktop/model-mirror-map.ts`), and go to the network
when it does not. The files come from `desktop/resources/fonts` and
`desktop/resources/models` (not tracked; the two fetch scripts fill them), and
from `models/` in the app's data folder for anything downloaded later.

## Native programs

Three programs ship beside the app in `resources/bin/` and do the heavy work
that would otherwise run as WebAssembly in the window:

| Program | Does | Comes from |
|---|---|---|
| `llama-server` (llama.cpp, MIT) | the language model | llama.cpp's release builds, by checksum |
| `whisper-cli` (whisper.cpp, MIT) | captions with word times | compiled from pinned source |
| `ffmpeg` (LGPL build) | sound out of a video, MP4 and M4A conversion, re-encoding a video the browser cannot play, smaller working copies, single stills, joining pieces | Windows and Linux: our LGPL build from `scripts/desktop/ffmpeg-lgpl`, kept in `vendor/ffmpeg/` by checksum. Mac: compiled from pinned source |

`src/native/` starts them; a page reaches them through
`window.actionEditorDesktop` (`llm`, `stt`, `media`), which hands out a
loopback address and a key made for that launch. Each has a fallback: when a
program, a model file or an encoder is missing, the editor does the same work
in the window as it does in a browser. The conversions and their exact arguments are a fixed
table (`lib/desktop/node/media-operations.ts`); the editor's two FFmpeg modules
both try them first (`lib/desktop/native-media.ts`). An LGPL build has no
libx264, so H.264 is the system's encoder (VideoToolbox, or Media Foundation
on Windows) or Cisco's OpenH264 at a named bitrate, and a request for WebM
stays in the window.

The Windows and Linux FFmpeg has no H.264 code of its own: its libopenh264 is
linked to a stand-in, because only Cisco's own OpenH264 binary carries a
patent licence. Where the system has no encoder (Linux, Windows "N"), the app
downloads Cisco's file in the background into `<user data>/codecs/` and runs
FFmpeg so it loads that file instead (`src/native/openh264.ts`). Help → "H.264
Video: OpenH264 Video Codec provided by Cisco Systems, Inc." turns it off
(removing the file) and on again, as Cisco's licence asks.

FFmpeg's source travels with it: `resources/bin/ffmpeg/source/` in every
installer holds the 8.1.3 release tarball, our patch and the build scripts
(`scripts/desktop/ffmpeg-source.mjs`, about 11 MB), as the LGPL asks.
`scripts/desktop/check-binaries.mjs` and
`scripts/desktop/check-transcribe.ts` run the real programs and are part of
the installer workflow on every system.

## Livestream playlists and streaming out

A guest's livestream playlist is kept in the app's own storage (IndexedDB
`openreel-local-livestreams`, `packages/actioneditor-editor/services/local-livestreams.ts`)
and plays in a window of its own, the player page `/guest/live?id=…`. Nothing
about it goes to a server. In a browser that page is a pop-out window for OBS
Window Capture; an OBS Browser Source cannot be used, because it is a different
browser profile and cannot read the playlist or its files.

The app can also send the playlist out itself (`src/live.ts`,
`window.actionEditorDesktop.live`). The player window records its own picture
and sound: its screen-capture request is answered with the window itself, and
only while a stream is wanted, so no picker is shown and no other request is
granted. The recording goes to FFmpeg in pieces, and FFmpeg sends H.264 and AAC
as FLV to the RTMP address the person typed. The address and stream key are
checked and the arguments built in `lib/desktop/node/live-stream.ts`; the key
is kept with the playlist on this computer and is never logged.

One playlist can go to up to five addresses at once: it is encoded once and
FFmpeg's `tee` output copies the same stream to each, so an address that fails
is marked stopped while the others carry on (it is not tried again). Several
playlists can also be sent at the same time, each from its own player window
with its own FFmpeg: two on a computer with fewer than 8 processor cores,
three from 8, four from 12 (`maxConcurrentStreams`, a guess that errs low).
The panel says when a stream is not keeping up, which is when more than 6 MB
of recording has waited for FFmpeg for five seconds.

`rtmps://` addresses (Facebook Live takes nothing else) need TLS in FFmpeg. The
Mac build gets it from the system's Security framework
(`--enable-securetransport`), with one patch to FFmpeg's source
(`scripts/desktop/patches/ffmpeg-securetransport-nonblock.patch`): without it
an rtmps stream stops after its first packets. On Windows and Linux it depends
on the downloaded build; the app reads `ffmpeg -protocols` at run time and
refuses an rtmps address with a message when the build cannot send to one. The
picture is the player window's, so it must stay open and not minimised. Sent
at 30 frames a second, 1080p at most.

## Project library

Projects are files in `Documents/Action Editor` (`AE_DESKTOP_LIBRARY` points
it elsewhere for a test), because the bundled editor and the live site are two
web origins and cannot share browser storage:

```
Projects/<name> (<id tail>)/
  project.json    name, id, times
  template.json   the edit
  media/          files with no other home (recordings, voiceovers, generated images)
  versions/       earlier saves: ten at most, one per ten minutes at most
links.json        files used where they are (`disk://<id>`), never copied
.removed/         deleted projects, moved here, not erased
```

`lib/desktop/node/library.ts` is the store, `src/library.ts` serves it:
project rows through the bridge (`library.*`), media bytes over the local
server with the launch key. A page never names a path. A file is linked only
from a `File` the user dropped or picked (the preload reads its path), and a
page is told its name and a URL, not where it is on the disk.

A project with its media travels as `<name>.aeproject.zip`
(`lib/project-bundle/format.ts`).

Logs are in the app's data folder under `logs/` (Help → Show Logs).

## Package it

```sh
pnpm desktop:build              # an unpacked app in desktop/release/
pnpm desktop:dist               # installers for this system
```

Installers are unsigned. macOS needs right-click → Open the first time (or
`xattr -dr com.apple.quarantine "/Applications/Action Editor.app"`); Windows
shows a SmartScreen notice with "Run anyway" under "More info".
