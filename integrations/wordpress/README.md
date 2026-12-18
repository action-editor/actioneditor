# WordPress

Action Editor for WordPress: the first host app (`integrations/hosts`).
A site with the Action Editor plugin (a separate GPL plugin, not in this repository) connects to this
app, and its users edit in the hosted editor. wp-admin opens the editor in its own window
(WordPress.org forbids iframes from wp-admin to a service); a public page may frame it.

## How the pieces fit

The connection itself is host-neutral and lives in `integrations/hosts/`: connecting a site by key and
pull proof (`POST /api/hosts/connections` with `host_app: "wordpress"`, OAuth scope `host:connect`),
signed launch tokens (`POST /api/hosts/launch`), the narrow host session (`X-AE-Host-Session`),
own-account linking (`/api/hosts/link*`, the `/host/link` confirm page) and the cloud gate. WordPress's
entry in the host app registry is `WORDPRESS_HOST_APP` in `integrations/hosts/apps.ts` (proof route
`?rest_route=/action-editor/v1/proof`, `blog_id` kept in the connection's `meta`).

This folder is the WordPress side in the browser:

| Where | What |
|---|---|
| `host/` | In the editor a site opened: the host session in the tab, the client for the site's REST routes (`action-editor/v1`), projects kept on the site, saving exports to its Media Library. |
| `components/` | The WordPress panels in that editor (account, media source, project bar, share dialog) and the `/host/editor` page. |
| `pages/` | The pages `app/(embeds)/host/editor` and `app/(embeds)/host/check` re-export. |
| `host.ts` | The public browser surface. The editor page installs the editor's `external` host group from it (packages/editor-host), so editor code never imports this folder. |

It reaches `integrations/hosts` only through `integrations/hosts/browser.ts`, the browser-safe entry.

## Setup

- `GHL_SHARED_SECRET` must be set (host sessions are signed with a key derived from it).
- The site setting "Let other apps open this site's editor" (/admin → Site → Other apps, `hostEditor`)
  serves `/host/editor` and `/host/check` in production. Off by default, locally too.

## Without it

Nothing in the app needs it. With no connected sites, `/api/hosts/*` answers only with refusals, and
the editor never sees a host (`getEditorHost().external` is null), so its WordPress panels stay hidden.
