# Security

## Reporting a problem

If you find a security problem in Action Editor, please do not open a public issue or pull request. Email **support@actioneditor.com** with "Security" in the subject line.

Include what you can of:

- what is affected: the web app, the desktop app (and its version), the `action-editor-mcp` bridge, a worker image, or a plugin's sandbox;
- the steps to reproduce it, or a proof of concept;
- what someone could do with it;
- where you saw it: on actioneditor.com, on a site of your own, or only in the code.

We read every report and will write back to say what we found. Please give us time to fix the problem before you describe it in public. If you would like to be credited in the fix, say so.

## What to test, and what not to

- Use your own account, your own files and your own copy of the app. `pnpm dev` runs the editor on your computer with no account: see `README.md`.
- Do not read, change or delete another person's data, and do not send traffic meant to slow or stop actioneditor.com.
- A problem in a service the app connects to (Supabase, HighLevel, a payment or AI provider) belongs to that service. If the problem is in how Action Editor uses it, tell us.

## Which versions get fixes

Fixes are made on `main`. actioneditor.com follows `main`, and a fix to the desktop app ships in the next desktop release. Earlier desktop releases are not patched, so install the latest one.

## If you run your own site

`docs/self-host-ai-studio.md` has a security checklist to go through before you publish. Keep every secret it lists out of the repository.
