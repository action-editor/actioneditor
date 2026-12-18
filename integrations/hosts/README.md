# Hosts

External programs that open the hosted editor for their own users: WordPress first, later Framer,
Shopify and apps from other developers. The wire contract is in `docs/hosts/PROTOCOL.md`.

| File | What |
|---|---|
| `apps.ts` | The host app registry: id, auth method, external-id normaliser, proof URL, proof meta. WordPress is `WORDPRESS_HOST_APP`. |
| `connections.ts`, `proof.ts`, `external-id.ts` | Connecting a host (`POST/DELETE /api/hosts/connections`, OAuth scope `host:connect`). The key is the host's identity; its address is a claim, proved by one pull request at connect time. |
| `launch-token.ts`, `launch.ts` | The host signs a launch token (Ed25519) naming its app, the user and the tier; `POST /api/hosts/launch` turns it into a host session. |
| `session.ts` | The narrow host session (`X-AE-Host-Session`, prefix `aehs1`). Never an Action Editor login. |
| `billing.ts` | Which account pays and which tier a launch gets. The site tier needs `site_billing` on the connection (off by default). |
| `cloud-gate.ts`, `cloud-routes.ts`, `usage.ts` | The routes that take a host session, the gate each one calls first, and the ledger of work on the owner's account. |
| `link*.ts` | Own-account linking: a host user does cloud work on their own Action Editor account (`/api/hosts/link*`, the `/host/link` confirm page). |
| `store.ts`, `supabase-store.ts` | `host_connections`, `host_users`, `host_launch_nonces`. |
| `browser.ts` | The browser-safe entry for a host app's editor code: the session header name and the allow-list. |
| `routes/`, `pages/` | Handlers for `app/api/hosts/*` and the link page for `app/(embeds)/host/link`, which only re-export them. |

A host app's browser side (the editor page, where its projects and media live) belongs to its own
integration, `integrations/wordpress/` for WordPress. Code here never imports it.

## Setup

- `GHL_SHARED_SECRET` must be set: host sessions are signed with a key derived from it.
- The site setting "Let other apps open this site's editor" (/admin → Site → Other apps, `hostEditor`)
  serves `/host/editor` and `/host/check` in production. It is off by default, locally too (tick it on
  your local Site page, or `AE_DEV_SITE_SETTINGS='{"hostEditor":true}'`). There is no variable for it: AI Studio allows only 50.

## Without it

Nothing in the app needs it. With no connections, `/api/hosts/*` answers only with refusals.
