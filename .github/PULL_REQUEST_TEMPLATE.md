## What this changes

<!-- What it does and why. If there is an issue for it, add "Fixes #123". -->

## How it was tested

<!-- What you ran or clicked through. For something people can see, add a screenshot or a short recording. -->

## Before you submit

- [ ] Every commit is signed off (`git commit -s`). CI checks this; see [CONTRIBUTING.md](https://github.com/action-editor/actioneditor/blob/main/CONTRIBUTING.md).
- [ ] `pnpm exec tsc --noEmit`, `pnpm lint`, `pnpm check:client` and `pnpm test:unit` pass.
- [ ] Any new `test/*.test.ts` file is in the `test:unit` script in `package.json`. It does not run until it is.
- [ ] Any new dependency, or file under `public/`, has its license recorded as CONTRIBUTING.md describes.
