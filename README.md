# Extensible Content

Extensible Content (Action Editor / Content Rewards AI): a TanStack Start app with an in-browser video editor, AI chat, the clip, caption and narration pipeline, social posting, and a GoHighLevel integration, backed by Supabase. `AGENTS.md` has the full list of commands and caveats.

## Finding your way around

`docs/ARCHITECTURE.md` maps the repository: the top-level folders, the `lib/` feature folders, how a request travels, and the import rules CI checks.

## Running locally

1. Install dependencies: `pnpm i`
2. Copy `.env.example` to `.env.local` and fill in the values:
	- **Supabase**: [Supabase dashboard](https://supabase.com/dashboard) → your project → Settings → API (Project URL, `anon` key, and `service_role` key)
	- **GoHighLevel**: [GHL Marketplace](https://marketplace.gohighlevel.com/) → your app → Manage → Secrets (Client ID & Client Secret)
3. Run `pnpm dev` and open `http://localhost:3000`.

## Deploying

The site is hosted on HighLevel AI Studio, which builds the export of this repository written by `scripts/tanstack/ai-studio-export.mjs`. To host it yourself, run `pnpm build` and then `pnpm start` (a Node server from `.output/`) with the variables from `.env.local` set.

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

## GoHighLevel Integration

The app integrates with GoHighLevel via a Marketplace App for media library and social planner access.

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
