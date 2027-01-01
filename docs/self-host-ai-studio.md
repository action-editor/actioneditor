# Run your own Action Editor on HighLevel AI Studio

This repository is an install of Action Editor on HighLevel AI Studio. It is written by `scripts/tanstack/ai-studio-export.mjs` from the Action Editor app's repository: change the app there and export again rather than editing here (edits here are overwritten by the next export, except AI Studio's own files: `.env`, `src/start.ts`, `src/lib/`, `src/integrations/`).

To set up an install of your own, follow the steps below, or the same steps as a walkthrough: open `https://www.actioneditor.com/admin?tutorial=setup`, which needs no sign-in and carries on at your own site's `/admin` once it is up. The **Tutorials** tab of `/admin` also has walkthroughs for updating the site and for payments and email, and a live chat with Action Editor's team. The steps are in `lib/setup/tutorials.ts`: when a step here changes, change it there too.

## 1. Create the AI Studio project

1. In HighLevel, open **AI Studio** and create a project (any starting prompt; its pages are replaced in step 3). Its name becomes its address (`<name>.vibepreview.app`) and the name of its GitHub repository, and cannot be changed later.
2. **More → Git → GitHub**: connect your GitHub account. AI Studio creates a new repository for the project (it cannot use an existing one).
3. **More → Cloud → Enable Cloud**. Cloud is the project's database, sign-in and file storage. It writes its address into the repository's `.env`; the build reads it from there.

## 2. Add the secrets

In **More → Cloud → Secrets**. The **Keys** tab of the `/admin` page lists every secret below and every integration's, says what each is for and links to where you get it; once you are signed in there it marks each one added or missing, so you can work down the list and check again.

| Secret | What it is |
|---|---|
| `SETUP_TOKEN` | Any long random string you make up (for example the output of `openssl rand -hex 32`). It signs you in to the `/admin` page (step 5). |
| `GHL_SHARED_SECRET` | Any long random string. It signs the sign-in cookie: without it nobody can stay signed in. |
| `CRON_SECRET` | Any long random string. Every scheduled route (`app/api/cron/*`) requires `Authorization: Bearer <CRON_SECRET>`. While it is missing they all refuse with 503 (only `localhost` in development is let through), so your scheduled jobs do not run until it is set. |
| `WORKER_TOKEN_SECRET` | Any long random string, different from `GHL_SHARED_SECRET`. Signs the tokens of render machines and the desktop app. |
| `PUBLIC_APP_URL` | Your site's public address, `https://<name>.vibepreview.app` or your own domain once you connect one. Links and callbacks that leave the app are built on it: share links, upload and record links, connect links, invites, emails, the addresses your machines and AI vendors call back. You can enter it in `/admin` → **Site** → **Address** instead; this secret comes first. With neither, a link uses the address the site was opened on. The link in a sign-in email always goes to the domain the person is signing in on, so a site with several domains keeps each person on theirs. |
| `ADMIN_EMAILS` | Your own email address (several, comma separated). Once it is set, `/admin` also needs you signed in to the app with one of these addresses, so the token alone is not enough; the **Site** and **Payments & email** tabs need it in any case. Set it after your first sign-in to the app. |

Cloud supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on its own: do not add them. It does not show you the key either, so to run the app's code on your own computer against this site, see [local-development.md](local-development.md).

### Sign in with Google

Cloud's sign-in settings offer email only: its Google option cannot be turned on. The app runs Google sign-in itself instead (`lib/auth/google-own.ts`), with a Google OAuth client of yours:

1. In [Google Cloud Console](https://console.cloud.google.com/auth/clients) (the account needs 2-step verification), make or open a **Web application** client. Under **Authorized redirect URIs** add `https://<your site's address>/api/auth/google/callback`, one for each address people sign in on: the published `*.vibepreview.app` address, the preview address, and every domain you connect with **Publish → Add domain**. Google refuses a sign-in from an address the client does not list.
2. Add three secrets: `PUBLIC_AUTH_GOOGLE` = `1`, `GOOGLE_SIGN_IN_CLIENT_ID` = the client ID, `GOOGLE_SIGN_IN_CLIENT_SECRET` = a client secret (Google shows a new secret only once; **Add secret** makes another without stopping the old one). To save a secret slot, one secret `GOOGLE_SIGN_IN` = `{"GOOGLE_SIGN_IN_CLIENT_ID":"…","GOOGLE_SIGN_IN_CLIENT_SECRET":"…"}` does the same. Without them, a Google Drive client (`GOOGLE_DRIVE_CLIENT_ID` / `_SECRET`) is used if you set one.

The secrets work without a rebuild. With `PUBLIC_AUTH_GOOGLE` set but no client, the sign-in page shows no Google button.

### Storage people connect

Under **Settings → Storage connections** people can connect their own Google Drive, Dropbox, S3 bucket or Hugging Face bucket, read files from it, and save uploads and exports there. S3 and Hugging Face need nothing from you: people enter their own keys. With the Hugging Face sign-in set (step 6), people can also connect a Hugging Face bucket with one click, no keys: the site makes a private bucket in their account and reaches only the buckets it made. Google Drive and Dropbox need an app of yours that people sign in to; until you add its keys, Settings shows "sign-in is not set up on this site" for it.

With no shared HighLevel location (below), this is the only place people's files are kept: the site's Cloud storage holds the app's own files (editor assets, models), never people's uploads or exports.

**Google Drive**

1. In [Google Cloud Console](https://console.cloud.google.com/), in the project of your Google client (the one for **Sign in with Google** above can be reused), turn on the **Google Drive API** (APIs & Services → Library).
2. Under **APIs & Services → Credentials**, make an **API key** restricted to the Drive API. The server reads shared Drive links with it.
3. On your **Web application** OAuth client, add `https://<your site's address>/api/google-drive/callback` under **Authorized redirect URIs**, one for each address people use (published, preview, your own domains). Under **Data access**, add the scope `https://www.googleapis.com/auth/drive.file`: the app sees only the files it makes or that people open with it. It is not a sensitive scope, so Google asks for no review; if the app's **Audience** is still *Testing*, only the test users listed there can connect.
4. Add one secret `GOOGLE_DRIVE` = `{"GOOGLE_DRIVE_API_KEY":"…"}`. When you already set `GOOGLE_SIGN_IN_CLIENT_ID` and `_SECRET`, Drive uses that client too; to use another client for Drive, add `GOOGLE_DRIVE_CLIENT_ID` and `GOOGLE_DRIVE_CLIENT_SECRET` to the same secret. Optional, in the same secret: `PUBLIC_GOOGLE_DRIVE_API_KEY`, a second key restricted to your site's addresses, so guests and the desktop app read Drive links from the browser.

**Dropbox**

1. At [dropbox.com/developers/apps](https://www.dropbox.com/developers/apps) choose **Create app** → **Scoped access** → **Full Dropbox**.
2. On its **Permissions** tab tick `account_info.read`, `files.metadata.read`, `files.content.read`, `files.content.write` and `sharing.read`, then **Submit**.
3. On its **Settings** tab, add `https://<your site's address>/api/dropbox/callback` under **Redirect URIs**, one for each address people use.
4. Add one secret `DROPBOX` = `{"DROPBOX_APP_KEY":"…","DROPBOX_APP_SECRET":"…"}`. A new Dropbox app lets only its owner and up to 500 people connect until you **Apply for production** on its Settings tab.

**S3 by role (optional).** People can always connect S3 with an access key. To also offer connecting with a role in their AWS account, add one secret `S3` = `{"S3_CONNECT_ACCESS_KEY_ID":"…","S3_CONNECT_SECRET_ACCESS_KEY":"…"}`, the keys of an IAM user in your AWS account that may only call `sts:AssumeRole`.

**Hugging Face sign-in (optional)** is a site setting: see step 6.

After adding the secrets, **Settings → Storage connections** shows a **Connect** button for each. Try one connection and one upload before telling people about it.

Everything else is optional and turns on one feature each: PayPal (`PAYPAL_*`, `PUBLIC_PAYPAL_*`), HighLevel app (`GHL_CLIENT_ID`, `GHL_CLIENT_SECRET`, …), email (`RESEND_API_KEY`, `AUTH_EMAIL_FROM`), newsletters (`BEEHIIV_*`), Google Drive and Dropbox storage (see above), and so on. `.env.example` in the app's repository lists them. For payments (PayPal, Stripe, USDC) and email (Resend), `docs/payment-and-email-providers.md` in the app's repository says what each one needs, and once you are signed in as an admin, the **Payments & email** tab of `/admin` shows which keys are set, gives the webhook addresses and tests the connection.

HighLevel workflow triggers and actions (steps such as **Render finished** or **Render a template** in your sub-accounts' workflows) belong to your own HighLevel app and call your own address: the **Webhooks** tab of `/admin` walks through the setup and lists every entry to register, with copy buttons. Their work runs on the machines and AI keys the agency or the sub-account connects. To also offer your site's own machines and AI, at a price HighLevel charges for each finished run, set up the **Paid workflow runs** tab (off by default). There you can also set a price for each workflow run itself, charged once whatever its steps run on (none by default). Machines, the agency's or yours, work only once `WORKER_TOKEN_SECRET` and your site's public https address (`PUBLIC_APP_URL`, or **Address** on the **Site** tab) are set: until then a step that needs one is refused with the reason, and the pages say what is missing.

### One secret per integration

AI Studio allows 50 secrets a project. Instead of one secret per variable, enter each integration's keys as **one secret named after it**, whose value is a JSON object of its variable names, on one line:

```
PAYPAL     {"PAYPAL_ENV":"live","PAYPAL_CLIENT_SECRET":"…","PAYPAL_WEBHOOK_ID":"…","PUBLIC_PAYPAL_CLIENT_ID":"…","PUBLIC_PAYPAL_PLAN_STARTER":"P-…"}
HIGHLEVEL  {"GHL_CLIENT_ID":"…","GHL_CLIENT_SECRET":"…","GHL_REDIRECT_URI":"https://…/api/ghl/auth/callback"}
```

The group names are the integrations' ids in capitals (`PAYPAL`, `STRIPE`, `RESEND`, `BEEHIIV`, `DROPBOX`, `GOOGLE_DRIVE`, `SHOTSTACK`, `AGENTCASH`, `FREDIRECT`, `FIRSTPROMOTER`, `UPLOAD_POST`, `S3`, …): each may set only the names its `integrations/<id>/manifest.ts` lists. Two more are the app's own (`lib/env/groups.ts`): `HIGHLEVEL` also takes the HighLevel app's `GHL_*` keys, and `FLEET` takes the render-machine keys (`CLORE_*`, `SALAD_*`, `FLEET_ADMIN_TOKEN`, `WORKER_TOKEN_SECRET`, `WORKER_APP_BASE_URL`, `WORKER_PAGE_ORIGIN`, `HF_MIRROR_BASE`, `MODEL_PROXY_TOKEN`). A name a group may not set is ignored and logged. A variable entered as a secret of its own wins over the same name in a group.

`PUBLIC_*` values work as secrets too: the server hands them to the page when it serves it (`lib/env/public-env.ts`), so no rebuild is needed after changing one.

Switches such as `ENTITLEMENTS_ENFORCE` and `SOURCE_STORE_*` have defaults (`lib/env/defaults.ts`, Action Editor's own production values) and need no secret; enter one only to change it. Plans are enforced unless `ENTITLEMENTS_ENFORCE` is `0`.

The fleet tools and the livestream (support only) answer to `LIVESTREAM_ADMIN_EMAIL` if you set it, else to the `ADMIN_EMAILS` addresses, else to nobody.

Render machines of your own (the `FLEET` group) fetch model files from `HF_MIRROR_BASE` when you set it (`<your Cloud address>/storage/v1/object/public/models`), else straight from Hugging Face; a SaladCloud container group you set up by hand needs `HF_MIRROR_BASE` in its own environment too (`https://huggingface.co` when you keep no copy), because the published images name the project's copy. `MODEL_PROXY_TOKEN` guards `/api/model-proxy`, which fetches Hugging Face files for them through your site; without it that route refuses every request.

## 3. Put the app in the repository

On a computer with Node.js 22, pnpm and bun:

```sh
git clone <the Action Editor app repository> action-editor
git clone <your AI Studio project's repository> my-install
cd action-editor && pnpm install
node scripts/tanstack/ai-studio-export.mjs ../my-install
cd ../my-install
bun install && bun run build        # optional: the same build AI Studio runs
git add -A && git commit -m "Action Editor" && git push
```

AI Studio pulls the push and builds it. If the project does not show the new version within a minute, use **More → Git → Pull now**, then **Update preview** on the version's card.

## 4. The database

The whole database is in one file, `supabase/schema.sql`: tables, functions, row-level security, access rules, storage buckets and the app's reference rows. (`scripts/tanstack/schema-file.mjs` in the app's repository writes it from the schema the app runs on.)

AI Studio does not apply SQL files from the repository; only its assistant changes the database. So:

1. Open `https://<your project>/admin` (`/setup` leads there), sign in with your `SETUP_TOKEN` (the page can make one for you first), open the **Database** tab and press **Check database**.
2. The page shows a short SQL statement. Ask AI Studio's assistant: *"Apply this SQL to Cloud exactly as written"* and paste it. It creates a function that only the project's server key can call.
3. Back on the **Database** tab, press **Check database**, then **Set up database**. It runs `schema.sql` in a few batches (each one all or nothing, so a failure leaves nothing half done). If it stops, press it again: it carries on where it stopped.

The function stays, so the assistant is needed only this once. After setup, anyone who holds the project's service-role key, or the `SETUP_TOKEN` through `/admin`, can run SQL in this database with it: rotate `SETUP_TOKEN`, or remove the secret, whenever you are not updating. `SETUP_TOKEN` must be at least 32 characters; a shorter one counts as not set. Each version of the app that changes the database brings its changes as files in `supabase/upgrades/`. After updating the app, open the **Database** tab of `/admin`, press **Check database**, and, if it lists updates, **Update database**. Each update runs as one transaction, is recorded in `ae_schema_versions`, and never runs twice; your data stays. Do not ask the assistant to apply them: it also rewrites the project's files when it saves its work.

If the assistant will not create the function, ask it instead to *"apply supabase/schema.sql to Cloud exactly as written, in file order"*. That works but is slow (it copies the file by hand, in chunks): tell it to start every chunk with the file's session settings (lines 5–14, which include `SET check_function_bodies = false;`) and check what it applied against the file.

Until the database is set up, the install runs the guest editor (`/guest`) and the public pages, but not sign-in, saving to an account, pipelines or posting.

## 5. Copy the editor's files

The editor needs about 290 MB of files (video tools, AI runtimes, fonts, avatars) that are too big for an AI Studio build. They load from the project's own Cloud storage (public bucket `assets`, under **More → Cloud → Storage** in AI Studio), and the **Editor files** tab of `/admin` copies them there from Action Editor's public copy on Hugging Face ([actioneditor/editor-files](https://huggingface.co/datasets/actioneditor/editor-files), with each file's licence). The `ASSET_SOURCE` secret names another source.

On that tab, press **Check files**, then **Copy files**. It takes a few minutes. Every file is checked against the hash this version expects before it is stored. Run it again after each update of the app: only files that changed are copied.

The files are copied from Action Editor's published copy unless you add an `ASSET_SOURCE` secret with another address that serves the same files under the same paths.

## 6. Your site's settings

Signed in to the app with an `ADMIN_EMAILS` address, open the **Site** tab of `/admin`:

- **Who can use this site:** whether anyone can make an account (off: only existing accounts, team seats and the site's owners sign in) and whether guests can use the editor.
- **Backend:** whether this site runs work on its own machines at all, and which kinds. Off: people run everything in their browser, on their own computer with the desktop app, or on machines they connect. Paid HighLevel workflow runs have a switch and machines of their own, on the **Paid workflow runs** tab.
- **Shared HighLevel location:** a HighLevel location of yours, connected to your HighLevel app, that holds My Files and social accounts for people without a HighLevel of their own. Empty (the default): the site keeps no files of its own, so people's uploads and exports are saved only to a folder they choose in their own storage (see *Storage people connect* above); until they choose one, an upload stops and says so. The `GHL_SHARED_LOCATION_ID` secret wins over this field. If you use one, also add `PUBLIC_GHL_SHARED_LOCATION_ID` with the same id, so the pipeline's Sources tab in the browser knows it.

- **Hugging Face sign-in:** the client id of your site's own Hugging Face OAuth app, so people can press *Sign in with Hugging Face* under Settings → My GPU → Connections and *Connect Hugging Face* under Settings → Storage. Make the app on huggingface.co (signed in as you) → Settings → Connected Apps → Developer applications → Create: tick *Public app (no client secret)*, redirect URL `https://<your site's address>/oauth/hf-callback.html` (add one per address people use, your own domain included), scopes `openid`, `profile`, `inference-api`, `jobs` and `contribute-repos`. Paste its Client ID here, or set it as the `HF_OAUTH_CLIENT_ID` secret (which wins). Each site needs its own app: Hugging Face only sends a sign-in back to an address the app lists. Empty: people connect Hugging Face by pasting a token. Connections kept on accounts are encrypted with `CREDENTIALS_KEY` if you set one, else with `GHL_SHARED_SECRET`.

The settings are kept in the `site_settings` table and reach every server within 30 seconds. Other sites, the desktop app and agents read what your site offers at `/.well-known/action-editor`.

## Security checklist before you publish

Each of these is a secret of its own: long and random (`openssl rand -hex 32` makes one), never the same value as another, never one from an example or another install.

- `GHL_SHARED_SECRET`: signs the sign-in cookie.
- `WORKER_TOKEN_SECRET`: signs machine and desktop tokens. Different from `GHL_SHARED_SECRET`.
- `CRON_SECRET`: scheduled jobs. Unset, they do not run.
- `SETUP_TOKEN`: signs in to `/admin`. Changing it signs every admin out. Change it after the database is set up if anyone else saw it.
- `CREDENTIALS_KEY`: encrypts the keys and connections people keep on their account (else derived from `GHL_SHARED_SECRET`). Keep a copy: losing it loses those keys.
- `SETTINGS_ENCRYPTION_KEY`, if you type payment or email keys into the **Payments & email** tab of `/admin`.
- `MODEL_PROXY_TOKEN`, if you run render machines of your own.
- `CSP_ENFORCE`: leave unset at first. Pages send their content policy as report-only and each would-be block is logged as a `[csp] …` line. When a week of normal use logs none from your own pages, set `CSP_ENFORCE=1`.
- Every webhook secret of an integration you turn on (`STRIPE_WEBHOOK_SECRET`, `RESEND_WEBHOOK_SECRET`, `BEEHIIV_WEBHOOK_TOKEN`, `FIRSTPROMOTER_POSTBACK_SECRET`).

Also set `PUBLIC_APP_URL` to your own address and `ADMIN_EMAILS` to your own email, and check that nothing in your secrets names someone else's site, location or bucket.

## 7. Publish

**Publish** puts the project on its address; **Publish → Add domain** connects your own domain. After pushing a new version, press **Update preview** on the version's card before **Publish → Update**, or the previous build is published.

## 8. Updating to a new version

Your site's name, address, colours, pages and keys are in its database and secrets, not in the code, so an update does not change them.

**By hand:** repeat section 3 with the new version of the app (`git pull` in `action-editor`, run the export into your install's clone, commit, push), then **Update preview** and **Publish → Update**.

**From GitHub, without a computer set up for it:**

1. Fork the Action Editor repository on GitHub. A fork of a public repository is public, and GitHub does not charge for its workflow runs; the runs use your account, not Action Editor's.
2. Make an SSH key pair (`ssh-keygen -t ed25519 -N "" -f ai-studio-key`). In your **AI Studio project's** repository, add `ai-studio-key.pub` under Settings → Deploy keys with **Allow write access**.
3. In **your fork**, under Settings → Secrets and variables → Actions, add the secret `AI_STUDIO_DEPLOY_KEY` (the contents of `ai-studio-key`) and the variable `AI_STUDIO_REPO` (`owner/name` of the AI Studio project's repository).
4. In your fork, open Actions → **Update my AI Studio install** → **Run workflow**. Choose the version (a release tag, or `main`). Tick *dry run* to see what would change without pushing.
5. In AI Studio: **Update preview** on the new version's card, then **Publish → Update**.

After either way:

- `/admin` → **Database** → **Check database**, and **Update database** if it lists updates.
- `/admin` → **Editor files** → **Check files**, and **Copy files** if any changed.

**Changes made in the install's repository are not kept.** The export replaces the app's folders (`app`, `components`, `integrations`, `lib`, `packages`, `sites`, `src`, `public` and a few more) with the version being installed. If a file there was changed or added by hand, or by AI Studio's assistant, the update stops before writing anything and lists the files; run it again with **Replace files that were changed…** ticked (`--overwrite` by hand) to go ahead and lose them. To keep a change through updates, make it in your fork of Action Editor and install from the fork (below). Plugins, pages and everything set in `/admin` are not in these folders and are never touched. The check starts with the second update: the first one has no record of an earlier export to compare with.

The workflow takes the app from the main Action Editor repository, not from your fork, so the fork does not have to be kept in step. To install from another copy (your own changed version), set the variable `AE_UPSTREAM` to its `owner/name`.

## What runs where

- Pages and the server run on AI Studio (Cloudflare Workers).
- Editing, transcription, AI models and video export run in the visitor's browser; heavy jobs can also go to the user's own machines (the desktop app, their own cloud GPU).
- Data, sign-in and files are in the project's Cloud.
