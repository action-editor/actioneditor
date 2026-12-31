# sites/

The site this project serves: what its front door opens, and the title and description every page
starts from. The "theme" of this app, in the WordPress sense.

**One site per project.** This project's site is `action-editor/`. Another brand is another
project with its own `sites/<name>/`, not a second folder here.

**No domain is written here.** The site's address, the old domains that forward to it and its
support email are settings (/admin → Site: `address`, `forwardHosts`, `supportEmail` in
`lib/site/settings.ts`), or `PUBLIC_APP_URL` for the address. The one place the Action Editor
project's own site is named is `lib/site/project-home.ts` (the plugin directory, shared pages and
training every install can follow, the desktop app's default site).

## Files

- `index.ts`: the public surface. Core (`proxy.ts`, `app/`, `src/`, `components/`, `lib/`, the
  packages) imports `@/sites`, never a file inside a site. Client-safe.
- `action-editor/site.ts`: the site's data (its name, the `?site=` value for localhost, metadata).
  Pure.
- `action-editor/host.ts`: the rules that read it (`isActionEditorHost`, `isActionEditorSurface`,
  `frontDoorPath`, `actionEditorReturnOrigin`, the guest-editor and agent-bridge switches).

## Running it under another domain (a fork)

Change `devOverride`, `name` and `metadata` in `action-editor/site.ts`, and enter the address in
/admin → Site (or set `PUBLIC_APP_URL`). While the variable is not set, every host that is not a
forwarding domain is the site, so a preview build works before anything is entered. Set, only its
host and the entered address are, each with and without `www.` (`siteOwnHosts` in `host.ts`).

## Rules (checked)

- `test/import-boundaries.test.ts`: a site imports only `lib/` and its own folder; everything else
  reaches it through `sites/index.ts`.
- `test/proxy-replay.test.ts`: `proxy.ts` answers a table of hosts, paths, methods and frames as
  recorded in `test/fixtures/proxy-replay.json`. A change that means to change an answer
  regenerates it (`pnpm exec tsx test/proxy-replay-table.ts --write`) and says why in its commit.
