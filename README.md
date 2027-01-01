<p align="center">
  <a href="https://www.actioneditor.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="public/action-editor-logo-dark.png">
      <img src="public/action-editor-logo.png" alt="Action Editor" width="440">
    </picture>
  </a>
</p>

<p align="center"><b>The open-source video editor your AI can run.</b></p>

<p align="center">
  Turn long videos into captioned short-form clips, edit them on a timeline in your browser,<br>
  and let Claude, ChatGPT or Gemini do the editing through more than 350 MCP tools.
</p>

<p align="center">
  <a href="https://github.com/action-editor/actioneditor/actions/workflows/ci.yml"><img src="https://github.com/action-editor/actioneditor/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/action-editor/actioneditor/releases/latest"><img src="https://img.shields.io/github/v/release/action-editor/actioneditor" alt="Latest desktop release"></a>
  <a href="https://www.npmjs.com/package/action-editor-mcp"><img src="https://img.shields.io/npm/v/action-editor-mcp?label=action-editor-mcp" alt="action-editor-mcp on npm"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="Pull requests welcome"></a>
</p>

<p align="center">
  <a href="https://www.actioneditor.com"><b>Try it in your browser</b></a> ·
  <a href="https://github.com/action-editor/actioneditor/releases/latest"><b>Get the desktop app</b></a> ·
  <a href="#connect-your-ai"><b>Connect your AI</b></a> ·
  <a href="#run-it-from-source"><b>Run it from source</b></a> ·
  <a href="#run-it-with-docker"><b>Docker</b></a>
</p>

<p align="center">
  <a href="https://www.youtube.com/watch?v=klMtcf5WG2A">
    <img src="https://img.youtube.com/vi/klMtcf5WG2A/maxresdefault.jpg" alt="Demo video: Claude edits a video in Action Editor from a chat" width="720">
  </a>
  <br>
  <a href="https://www.youtube.com/watch?v=klMtcf5WG2A"><b>▶ Watch the 23-second demo</b></a>: Claude edits a video from a chat
</p>

Action Editor is a video editor that runs in the browser. It cuts short clips from long recordings, adds captions and narration, edits on a multi-track timeline, and schedules the finished videos to your social accounts. You can do every step by hand, or connect an AI assistant and have it do them. It is an open-source alternative to tools like OpusClip and CapCut: the code is MIT licensed, and the editor runs on your own device.

No account is needed to try it. Open [actioneditor.com](https://www.actioneditor.com) and the editor is on the page.

<p align="center">
  <a href="https://www.actioneditor.com">
    <img src="public/landing/editor-1600.webp" alt="The Action Editor workspace: a video preview, the timeline, and the pipeline panel">
  </a>
</p>

## What it does

- **Long video in, short clips out.** It finds the best moments in webinars, podcasts and interviews and makes vertical clips with captions. You review them before anything is posted.
- **A full timeline.** Tracks for video, audio, images, text, graphics, captions, presenters and 3D scenes, with keyframes, masks, transitions, effects and motion graphics. Preview and export run in the browser, on WebCodecs and WebGPU.
- **An AI that does the work.** The MCP server gives Claude, ChatGPT, Gemini or any other MCP client more than 350 tools: browse files, cut and arrange clips, write captions, add narration, render, schedule. Ask for "Turn my 1-hour webinar into 15 TikToks", then review the result.
- **AI on your own computer.** Transcription (Whisper), narration (Kokoro, 54 voices), translation, background removal and small language models run in the browser tab or the desktop app. Heavier jobs can run on compute you connect: your own Hugging Face Space or GPU machine.
- **Posting from the same place.** Write the copy for each platform, then schedule to the accounts you connect through your own HighLevel or Upload-Post account.
- **Made to be extended.** Plugins add commands, panels, clip kinds, export destinations and tools for the AI. Preset packs, template packs and server integrations plug in beside them.
- **Eight languages.** English, Español, Français, Italiano, Português, हिन्दी, 日本語 and 中文.

<table>
  <tr>
    <td width="50%"><img src="public/landing/short-form-950.webp" alt="A vertical clip in the editor's preview with the spoken word highlighted in its caption"></td>
    <td width="50%"><img src="public/landing/schedule-852.webp" alt="The bar at the bottom of the editor, open on its upcoming posts: each with its time, its account, and buttons to change the time, pause it or post it now"></td>
  </tr>
  <tr>
    <td align="center">A vertical clip, with the spoken word highlighted in its caption</td>
    <td align="center">Upcoming posts, by day and time, in the bar at the bottom of the editor</td>
  </tr>
</table>

## Try it

### In your browser

Open [actioneditor.com](https://www.actioneditor.com). The editor is on the page and needs no account; editing runs in your browser. A free account keeps your work across your devices.

### Connect your AI

**An AI app on your computer** (Claude Desktop, Claude Code, Cursor), with no account. The bridge program opens the editor in a browser tab, where you press **Allow**. The work runs in that tab: your tool calls and files do not pass through Action Editor's servers.

```bash
claude mcp add action-editor -- npx -y action-editor-mcp
```

For Claude Desktop or Cursor, put the same command in the app's MCP config:

```json
{
  "mcpServers": {
    "action-editor": { "command": "npx", "args": ["-y", "action-editor-mcp"] }
  }
}
```

**An AI in your browser** (Claude in Chrome), with or without an account. Open a video in the editor and ask your AI to change it. It uses the editor's own tools in that tab, after you press **Allow** there, and you can undo what it does. `await actionEditorTools.help()` in the page shows it how.

**An AI on the web** (claude.ai, ChatGPT, Gemini). Sign up free, create a key under **Settings → Connect AI apps** in the editor, then paste this address into your client's connector page:

```
https://www.actioneditor.com/api/mcp
```

[`docs/mcp/overview.md`](docs/mcp/overview.md) has the details, and [`docs/mcp/tool-reference.md`](docs/mcp/tool-reference.md) lists every tool.

### Desktop app

[Download the latest release](https://github.com/action-editor/actioneditor/releases/latest) for macOS (Apple silicon or Intel), Windows or Linux. The app bundles the editor, works offline, and runs AI models on your own computer.

The installers are not signed yet. On macOS, right-click the app and choose **Open** the first time; if macOS still refuses, run `xattr -dr com.apple.quarantine "/Applications/Action Editor.app"`. On Windows, choose **More info**, then **Run anyway**.

### Run it from source

You need Node 22 and pnpm 9 (`corepack enable` picks the pinned version).

```bash
git clone --depth 1 https://github.com/action-editor/actioneditor.git
cd actioneditor
pnpm i
pnpm dev
```

Open `http://localhost:3000`. That is the full editor, with no account, no keys and no database. The first run needs a network connection: it downloads editor assets into `public/`.

### Run it with Docker

```bash
docker run -p 3000:3000 ghcr.io/action-editor/action-editor
```

Open `http://localhost:3000`: the same editor, served from a container, with no account, no keys and no database. The image is built from the [`Dockerfile`](Dockerfile) on every push to `main`, for Intel/AMD machines (`linux/amd64`) and ARM ones (`linux/arm64`, Apple Silicon included); Docker picks the one for your machine. To build it yourself, run `docker build -t action-editor .` in a clone; the build needs about 8 GB of memory.

## Accounts, hosting and the database

The editor works without any of this. A copy of the app needs a database only for accounts: signing in, work kept across devices, and posting.

| To do this | Read |
|---|---|
| Sign in on your own copy | Create a [Supabase](https://supabase.com/dashboard) project and apply `supabase/schema.sql` to it. Copy `.env.example` to `.env.local` and set `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `GHL_SHARED_SECRET` (any long random string: it signs the sign-in cookie). [`docs/database.md`](docs/database.md) covers the database. |
| Host your own site on HighLevel AI Studio, and keep it updated | [`docs/self-host-ai-studio.md`](docs/self-host-ai-studio.md). This is how actioneditor.com is hosted. |
| Host it anywhere else | One command with Docker: `docker run -p 3000:3000 --env-file .env.local ghcr.io/action-editor/action-editor`. The container reads the variables when it starts, so no key is built into the image; Docker reads the file as written, so leave values unquoted. On a domain of your own, set `PUBLIC_APP_URL` to the site's address (or enter it in `/admin` → **Site** → **Address**) before anyone signs in: without it, sign-in emails carry a code and no link, and the link in the email Supabase sends while `RESEND_API_KEY` is not set leads to the Site URL in Supabase (**Authentication** → **URL Configuration**). A proxy in front has to pass on the `Host` header and send `X-Forwarded-Proto: https`. Without Docker: `pnpm build`, then `pnpm start` (a Node server from `.output/`) with the same variables set. |
| Run the app on your computer against your site | [`docs/local-development.md`](docs/local-development.md) |
| Connect HighLevel (optional) | [`docs/highlevel-app.md`](docs/highlevel-app.md) |
| Use your own payment and email providers | [`docs/payment-and-email-providers.md`](docs/payment-and-email-providers.md) |
| Build the desktop app | `pnpm desktop:build` builds it for the system you are on, into `desktop/release/`. The "Build desktop app" GitHub workflow builds the macOS, Windows and Linux installers. [`desktop/README.md`](desktop/README.md) has the rest. |

Never commit `.env.local`; it is gitignored. If a signed-in editor says it saved and the edit is gone after a reload, `GHL_SHARED_SECRET` is missing: the save is refused without it.

## Extend it

You do not need a site or a server to write a plugin. A plugin is a folder of web files that runs in a locked frame inside the editor.

| To do this | Read |
|---|---|
| Write a plugin | [`docs/developers/create-a-plugin.md`](docs/developers/create-a-plugin.md) is the short path and [`docs/PLUGINS.md`](docs/PLUGINS.md) has every call. Five sample plugins and a sample tool server are in [`desktop/examples/`](desktop/examples). To start from files that already work, press **Use this template** on the [plugin template](https://github.com/action-editor/action-editor-plugin-template). |
| See everything that can be extended | [`docs/developers/index.md`](docs/developers/index.md), also at [actioneditor.com/developers](https://www.actioneditor.com/developers) |
| Drive Action Editor from an AI assistant | [`docs/mcp/overview.md`](docs/mcp/overview.md) |
| Find your way around the code | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) maps the folders, how a request travels, and the import rules CI checks. [`AGENTS.md`](AGENTS.md) has the full list of commands and caveats. |

## What is in this repository

- **The web app**: TanStack Start (Vite) and React 19, with a Supabase database. The editor and its media engine are in `packages/`.
- **The desktop app** (`desktop/`): an Electron app that bundles the editor and runs AI models on your own computer.
- **The agent bridge** (`bridge/`): `action-editor-mcp`, the npm program that lets an AI app on your computer drive the editor.
- **Worker images** (`workers/`): optional GPU machines for transcription, vision and image or video generation.
- **Integrations** (`integrations/`): HighLevel, payments, storage and other services, each one optional.

## Contributing

Bug reports, fixes, plugins and translations are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) has the setup, where to start, and the rules for commits and third-party files. To report a security problem, see [`SECURITY.md`](SECURITY.md).

If Action Editor is useful to you, a star helps other people find it.

## License

The code is MIT licensed ([`LICENSE`](LICENSE)). Third-party software, models and media included in or shipped with this project are under their own licenses: see [`THIRD-PARTY-LICENSES.txt`](THIRD-PARTY-LICENSES.txt).

The editor began as [OpenReel Video](https://github.com/Augani/openreel-video) (MIT).
