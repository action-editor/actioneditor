# Action Editor

Action Editor is an open-source video editor that runs in the browser. It edits video on a timeline, cuts clips from long recordings, adds captions and narration, has an AI assistant that can do the editing for you, and posts finished videos to social accounts. It also runs as a desktop app (macOS, Windows, Linux) and inside HighLevel.

The live site is [actioneditor.com](https://www.actioneditor.com). The code is MIT licensed (`LICENSE`). Third-party software, models and media included in or shipped with this project are under their own licenses: see `THIRD-PARTY-LICENSES.txt`.

## What is in this repository

- **The web app**: TanStack Start (Vite) and React 19, with a Supabase database.
- **The desktop app** (`desktop/`): an Electron app that bundles the editor and runs AI models on your own computer.
- **Worker images** (`workers/`): optional GPU machines for transcription, vision and image or video generation.
- **Integrations** (`integrations/`): HighLevel, payments, storage and other services, each one optional.

`docs/ARCHITECTURE.md` maps the folders, how a request travels, and the import rules CI checks. `AGENTS.md` has the full list of commands and caveats.

## Guides

| To do this | Read |
|---|---|
| Host your own site on HighLevel AI Studio, and keep it updated | `docs/self-host-ai-studio.md` |
| Run the app on your computer against your site | `docs/local-development.md` |
| Change the database | `docs/database.md` |
| Write a plugin for the editor | `docs/PLUGINS.md` |
| Drive Action Editor from an AI assistant (MCP) | `docs/mcp/overview.md` |
| Contribute | `CONTRIBUTING.md` |

## Running locally

1. Install dependencies: `pnpm i`
2. Copy `.env.example` to `.env.local` and fill in the values:
	- **Supabase**: [Supabase dashboard](https://supabase.com/dashboard) → your project → Settings → API (Project URL, `anon` key, and `service_role` key)
	- **HighLevel** (optional): [HighLevel Marketplace](https://marketplace.gohighlevel.com/) → your app → Manage → Secrets (Client ID & Client Secret)
3. Run `pnpm dev` and open `http://localhost:3000`.

## Deploying

actioneditor.com is hosted on HighLevel AI Studio, which builds the export of this repository written by `scripts/tanstack/ai-studio-export.mjs`; `docs/self-host-ai-studio.md` has the steps for an install of your own. To host it anywhere else, run `pnpm build` and then `pnpm start` (a Node server from `.output/`) with the variables from `.env.local` set.

## Database

The whole database is one file, `supabase/schema.sql`. Apply it once to a new, empty Supabase project, in the SQL editor or with `psql`:

```bash
psql "<your project's connection string>" -f supabase/schema.sql
```

Changes made after that file was written are migrations in `supabase/migrations/`. Link your project (one-time) and run them:

```bash
supabase link --project-ref <your-project-ref>
pnpm db:migrate
```

`docs/database.md` has how to change the database and how the one file is rebuilt.

## Troubleshooting

**Every page returns 500?** Make sure `.env.local` exists. Never commit `.env.local` or `.env.development`; they are gitignored.

## Desktop app

`pnpm desktop:build` builds the app for the system you are on, into `desktop/release/`. The "Build desktop app" GitHub workflow builds the macOS, Windows and Linux installers.

## HighLevel integration (optional)

The app can connect to HighLevel (GoHighLevel, GHL) through a Marketplace app, for the media library and social planner. Skip this section if you do not use HighLevel.

### Required Environment Variables

| Variable | Source |
|---|---|
| `GHL_CLIENT_ID` | GHL Marketplace → Manage → Secrets → Client Keys |
| `GHL_CLIENT_SECRET` | Generated alongside Client ID (copy immediately, shown once) |
| `GHL_REDIRECT_URI` | Your OAuth callback, e.g. `https://your-domain.com/api/ghl/auth/callback` |
| `GHL_APP_VERSION_ID` | GHL Marketplace → your app → Versions tab → Live version row → 24-char hex id (for a Draft app it equals the app id, the prefix of `GHL_CLIENT_ID`, which is also the fallback). Sent as `version_id` on the `marketplace.gohighlevel.com/v2/oauth/chooselocation` install URL, the one the portal shows under "Install link"; the old `appVersionId` form fails with `error.noAppVersionIdFound`. |
| `GHL_API_BASE` | `https://services.leadconnectorhq.com` |
| `GHL_SHARED_SECRET` | GHL Marketplace → Manage → Secrets → Shared Secret Key |
| `GHL_EXT_AUTH_CLIENT_ID` | Self-generated (`openssl rand -hex 16`), entered in GHL External Auth config |
| `GHL_EXT_AUTH_CLIENT_SECRET` | Self-generated (`openssl rand -hex 32`), entered in GHL External Auth config |
| `GHL_EXT_AUTH_REDIRECT_URI` | GHL's External Auth callback URL (provided by GHL in the form) |

### GHL Marketplace App Setup

1. Create a Private app at [marketplace.gohighlevel.com](https://marketplace.gohighlevel.com)
2. Target User: Sub-Account, Who Can Install: Both Agency & Sub-Account
3. Add scopes: `medias.readonly`, `medias.write`, `socialplanner/post.readonly`, `socialplanner/post.write`, `socialplanner/account.readonly`, `oauth.readonly`, `oauth.write`
4. Set Redirect URL to `GHL_REDIRECT_URI`
5. Set Webhook URL to `https://your-domain.com/api/ghl/webhooks`
6. Generate Client Keys and store in `.env.local`
