# Connecting HighLevel (optional)

The app can connect to HighLevel (GoHighLevel, GHL) through a Marketplace app, for the media library and social planner. Skip this page if you do not use HighLevel.

What the app does with HighLevel once it is connected (account storage, posting, marketing tags) is described in `integrations/highlevel/README.md`.

## Required environment variables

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

## GHL Marketplace app setup

1. Create a Private app at [marketplace.gohighlevel.com](https://marketplace.gohighlevel.com)
2. Target User: Sub-Account, Who Can Install: Both Agency & Sub-Account
3. Add scopes: `medias.readonly`, `medias.write`, `socialplanner/post.readonly`, `socialplanner/post.write`, `socialplanner/account.readonly`, `socialplanner/oauth.readonly`, `socialplanner/oauth.write` (a connect link adds the channel or page a sign-in ended on with these two; a location linked before they were asked for has to be unlinked and linked again), `oauth.readonly`, `oauth.write`
4. Set Redirect URL to `GHL_REDIRECT_URI`
5. Set Webhook URL to `https://your-domain.com/api/ghl/webhooks`
6. Generate Client Keys and store in `.env.local`

## Who can use which location

An agency's install gives the app all of its locations (sub-accounts), and its clients each have an account of their own here. The clients of one agency do not see each other's locations, files, posts or accounts. An account can use:

- a location it was signed in at (it opened the app's page inside that location in HighLevel), one it connected itself with this site's link, and one whose workflows run as it;
- all of the agency's locations, if it belongs to the agency: it installed the app for the agency, or was signed in in the agency's own view in HighLevel.

A person's uploads and videos go to a location of the first kind, or to this site's shared location. They never go to a location the person can use only because they belong to the agency.

The settings page inside HighLevel lists the accounts connected to a location and can disconnect them. The people of that location, the agency's people and the account itself can do that. The rule is `lib/ghl/location-access.ts`.
