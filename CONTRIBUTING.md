# Contributing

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
