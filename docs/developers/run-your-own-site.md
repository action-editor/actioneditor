# Run your own site

An Action Editor site is an install of the app that you run under your own name and address: your accounts, your settings, your plugin directory, your copy of the code. This page summarises how to set one up on HighLevel AI Studio.

**A site is optional for plugin authors.** You do not need one to write, test or use a plugin: plugins for the desktop app run in the app ([Create a plugin](/developers/create-a-plugin)). You need a site of your own only for:

- the **server-side seams**, which are added in a site's code: [publishers](/developers/publishing), [storage providers and account stores](/developers/storage) and [template sources](/developers/templates);
- **hosting a plugin directory** (`/plugins` on your site), where you decide which plugins are listed and which may run;
- the things a site's owner sets as data: remote training and community sites, course packs, template packs, which rail sections show.

## If you do not have HighLevel

AI Studio is part of HighLevel, so you need a HighLevel account to follow the steps below.

[Sign up for HighLevel](highlevel-signup:) (affiliate link: this site may earn a commission if you sign up through it, at no extra cost to you).

## The walkthrough

The same steps are a walkthrough with copy buttons and checks: open [/admin?tutorial=setup](/admin?tutorial=setup). On actioneditor.com it needs no sign-in, and it carries on at your own site's `/admin` once that is up. The **Tutorials** tab of `/admin` also has walkthroughs for updating the site and for payments and email.

The walkthrough's steps are listed in `lib/setup/tutorials.ts`, and the full written guide is `docs/self-host-ai-studio.md` in the app's repository. This page follows both; when they change, it changes.

## The steps

The first five steps happen before you have a site. The rest happen on your own site's `/admin` page.

### 1. Make your AI Studio project

In HighLevel, open **AI Studio** and create a project. Any starting prompt will do: its pages are replaced in step 4. Choose its name with care: it becomes the site's address (`<name>.vibepreview.app`) and the name of its GitHub repository, and cannot be changed later. You can connect a domain of your own at the end.

### 2. Connect GitHub and turn on Cloud

Open **More → Git → GitHub** and connect your GitHub account. AI Studio makes a new repository for the project; it cannot use one you already have. Then open **More → Cloud** and press **Enable Cloud**. Cloud is the project's database, sign-in and file storage. It supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on its own: do not add them.

### 3. Add the secrets

In **More → Cloud → Secrets**, add the secrets a site cannot run without. The walkthrough makes the random ones for you to copy.

| Secret | What it is |
|---|---|
| `SETUP_TOKEN` | A long random string, at least 32 characters. It signs you in to `/admin`. |
| `GHL_SHARED_SECRET` | A long random string. It signs the sign-in cookie: without it nobody can stay signed in. |
| `CRON_SECRET` | A long random string. Scheduled routes refuse every request until it is set. |
| `WORKER_TOKEN_SECRET` | A long random string, different from `GHL_SHARED_SECRET`. It signs the tokens of render machines and the desktop app. |
| `CREDENTIALS_KEY` | A long random string. It encrypts the keys and connections people keep on their account (else it is derived from `GHL_SHARED_SECRET`). Keep a copy: losing it loses those keys. |
| `PUBLIC_APP_URL` | Your site's public address. Links and callbacks that leave the app are built on it. |
| `ADMIN_EMAILS` | Your own email address. Set it after your first sign-in to the app (step 9). |

Each secret is its own long random value, never the same as another and never one from an example. Everything else is optional and turns on one feature each. AI Studio allows 50 secrets a project, so each integration's keys can be entered as one secret named after it, whose value is a JSON object of its variable names.

### 4. Put the app in your project

You need access to Action Editor's repository; the walkthrough's chat is where to ask for it. On a computer with Node.js 22 and pnpm, clone the app's repository and your project's repository, run the export script, and push:

```sh
git clone <the Action Editor app repository> action-editor
git clone <your AI Studio project's repository> my-install
cd action-editor && pnpm install
node scripts/tanstack/ai-studio-export.mjs ../my-install
cd ../my-install
git add -A && git commit -m "Action Editor" && git push
```

AI Studio pulls the push and builds it. If nothing shows within a minute, use **More → Git → Pull now**, then **Update preview** on the version's card. This is also where your own code goes: a publisher, a storage provider or a template source is a change in the app's repository, exported the same way.

### 5. Open your site

Open `https://<your project>/admin`. From here the walkthrough continues on your own site.

### 6. Sign in to /admin

Sign in with your `SETUP_TOKEN`.

### 7. Set up the database

AI Studio does not apply SQL files from the repository. On the **Database** tab, press **Check database**; the page shows a short SQL statement. Ask AI Studio's assistant to apply it to Cloud exactly as written, then press **Check database** again and **Set up database**. It runs the app's schema in a few batches; if it stops, press it again and it carries on where it stopped.

Until the database is set up, the install runs the guest editor and the public pages, but not sign-in, saving to an account, pipelines or posting.

### 8. Copy the editor's files

The editor needs about 290 MB of files (video tools, AI runtimes, fonts, avatars) that are too big for an AI Studio build. On the **Editor files** tab, press **Check files**, then **Copy files**. Every file is checked against the hash this version expects before it is stored.

### 9. Make yourself the owner

Sign in to the app itself with your email address, then add that address as the `ADMIN_EMAILS` secret. From then on `/admin` also needs you signed in to the app with one of those addresses.

### 10. Check your keys

The **Keys** tab lists every secret the app and each integration can use, says what each is for, links to where you get it, and marks each one added or missing.

### 11. Choose who can use your site

On the **Site** tab: who can use the site (whether anyone can make an account, whether guests can use the editor), whether the site runs work on its own machines, and the shared HighLevel location if you use one. The plugin settings are here too: who may submit to your directory, which plugins may run, whether plugins run in your web editor, and whether every clip must render anywhere.

Other sites, the desktop app and agents read what your site offers at `/.well-known/action-editor`.

### 12. Publish

**Publish** puts the project on its address; **Publish → Add domain** connects your own domain. After pushing a new version, press **Update preview** on the version's card before **Publish → Update**, or the previous build is published.

## After setup

- **Updating.** Export and push again, publish, then on `/admin` check the database (**Update database** if it lists updates) and copy the editor's files again: only files that changed are copied.
- **Payments and email** have their own walkthrough on the Tutorials tab.
- **The desktop app** is the same program for every site. It signs in to the project's site until a person chooses **Use another site** on its sign-in screen and enters yours. When you add its downloads on `/admin` → **Links**, the editor's account panel shows them with your site's address and that step. A build of your own can start on your site: set `AE_DESKTOP_DEFAULT_SITE` when you build it.
- **Your plugin directory** is at `/plugins`, and submissions arrive at `/plugins/submit`. See [Create a plugin](/developers/create-a-plugin) for what a submission is and how a listed version is fixed by its sha256.

## What runs where

- Pages and the server run on AI Studio.
- Editing, transcription, AI models and video export run in the visitor's browser; heavy jobs can also go to the person's own machines (the desktop app, their own cloud GPU).
- Data, sign-in and files are in the project's Cloud.
- The samples you hear when you press play beside a built-in voice are files of the Action Editor project, and every site plays them from the project's file storage (`lib/tts/voice-previews.ts` lists their addresses). Your site keeps no copy. If a sample is ever removed there, it stops playing on your site too. The voice itself still works: it does not need its sample to speak.
