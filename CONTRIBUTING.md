# Contributing

Thank you for helping. This page has how to set up, where to start, what to run before a pull request, and the two rules CI enforces on every contribution: sign off your commits, and record third-party files.

## Set up

You need Node 22 and pnpm 9 (`corepack enable` picks the pinned version). Fork the repository, then:

```bash
git clone https://github.com/<your-account>/actioneditor.git
cd actioneditor
pnpm i
pnpm dev
```

Open `http://localhost:3000`. That is the full editor, with no account, no keys and no database, and it is enough for most changes to the editor. The first run needs a network connection: it downloads editor assets into `public/`. To work on something behind sign-in, see "Accounts, hosting and the database" in `README.md`.

`docs/ARCHITECTURE.md` maps the folders, how a request travels, and the import rules CI checks. `AGENTS.md` has the full list of commands and caveats, and large folders have an `AGENTS.md` of their own.

## Where to start

- **Report a bug or suggest something.** Open an issue; the forms ask for what is needed. For a security problem, see `SECURITY.md` instead.
- **Fix something.** Issues labelled `good first issue` or `help wanted` are the ones to pick up first. For anything larger than a small fix, open an issue before you write it, so the approach is agreed first.
- **Write a plugin.** You do not need a site or a server. `docs/developers/create-a-plugin.md` is the short path, `docs/PLUGINS.md` has every call, and `desktop/examples/` has six working samples. The [plugin template](https://github.com/action-editor/action-editor-plugin-template) is the smallest of them as a repository to start from. A plugin does not have to be merged here to be used.
- **Add a case to a list**: a clip kind, a transition, a caption look, a publisher, a storage provider. `docs/PLUGGABLE-SEAMS.md` lists each list and the file that defines it. Add a case to the registry, never an id branch at a call site.
- **Translate.** The interface text is in `lib/i18n/messages/<language>/`, with the same files and keys as `en/`. The comment at the top of `lib/i18n/locales.ts` says how to add a language.

## Before you open a pull request

Run the checks CI runs:

```bash
pnpm exec tsc --noEmit   # typecheck
pnpm lint                # Biome; only errors fail
pnpm check:client        # browser files must not reach Node-only code
pnpm test:unit           # the unit tests
```

- A few unit tests read files that `pnpm dev` builds first (`pnpm assets` builds them without starting the server). On a clone that has run neither, those tests fail with a missing file under `public/generated`.
- A new `test/*.test.ts` file does not run until it is added to the `test:unit` script in `package.json`.
- `pnpm lint` only lints. Do not run a formatter over files you did not change: most files were never formatted by Biome, and a formatter rewrites them whole.
- CI also runs the browser tests (`pnpm test:browser`) when a change touches what they cover, and builds the site and opens its pages (`pnpm build:start`, then `pnpm test:start`).
- Keep a pull request to one change. Say what it does and how you tested it; for something people can see, add a screenshot or a short recording.

## License of contributions

This project is under the MIT license (`LICENSE`). By submitting a contribution (a pull request, patch or commit), you agree that it is licensed under the MIT license, and you certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote it, or otherwise have the right to submit it under that license.

Sign off each commit to record this:

```bash
git commit -s
```

which adds `Signed-off-by: Your Name <you@example.com>` to the message. CI checks every commit in a pull request for a sign-off matching its author's email (`scripts/check-dco.sh`). To sign off commits you already made: `git rebase --signoff origin/main`, then `git push --force-with-lease`.

## Third-party code, models and media

Do not paste in code, models, fonts, images or audio from elsewhere without recording it. CI enforces this (`pnpm licenses:check`):

- **npm dependencies** must be under a license in `third-party/policy.json` `allowed` (MIT, Apache-2.0, BSD, ISC, 0BSD, BlueOak, Unlicense, CC0, and MPL-2.0 for libraries used unmodified). Anything else needs a reviewed exception there, with the reason.
- **Every file under `public/`** must be covered by an entry in `third-party/assets.json` with its `source` URL and `license`. Third-party programs, models and media shipped outside `public/` (desktop binaries, worker-image files) get an entry with an empty `files` list. Our own work goes in an entry with `"owner": "project"`.
- **`THIRD-PARTY-LICENSES.txt`** is generated. After changing dependencies or `third-party/`, run `pnpm licenses:generate` and commit the result.
