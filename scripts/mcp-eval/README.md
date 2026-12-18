# MCP eval

Measures whether a tool description or schema change helps or hurts a model. The model runs an agent loop against the real `tools/list` (full or guided catalog) and the route's instructions. Each call goes through the route's catalog gate and argument repair, and results come from the fixtures in `tasks.json`. Nothing touches Supabase, workers or the app.

**Offline (no network):** `pnpm exec tsx scripts/mcp-eval/run.ts --provider scripted` passes 10/10. With `--scripted-wrong`, each trap fails for its own reason. `test/mcp-eval.test.ts` runs both.

**Haiku and Sonnet (paid).** A full-catalog turn is about 97k input tokens and a guided turn about 13k; after the first turn most of that is cache reads. Run `ANTHROPIC_API_KEY=… pnpm exec tsx scripts/mcp-eval/run.ts --provider anthropic --model claude-haiku-5-5,claude-sonnet-5-5 --out before.json`, make the edit, then rerun with `--out after.json --baseline before.json`.

**The Qwen box.** Run `worker_prefetch bundle=qwen38-27b`, then pin the box with the `worker_llm` MCP tool (support@ only). The box serves an OpenAI-compatible API; get its base URL from the operator.
`OPENAI_COMPAT_URL=http://<box>/v1 OPENAI_COMPAT_KEY=… pnpm exec tsx scripts/mcp-eval/run.ts --provider openai --model <id from GET /v1/models> --catalog guided --out qwen.json`
- The full catalog (~350 tools) is over the OpenAI API's 128-tool cap, so the run refuses it unless you pass `--allow-over-cap`.
- `--extra-body '{"chat_template_kwargs":{"enable_thinking":false}}'` turns Qwen's thinking off.
- A "tool calls as text" failure means the server's tool-call parser is off.

**Reading the report.**
- Each task gets one PASS/FAIL line with the judge's reason, e.g. `editor_history: op: expected "undo", got "list"`.
- Each model then gets a row: success, mean turns, mean tokens in/out (`~` means estimated), `repaired` (calls the server's argument repair fixed, e.g. `quality: fast→draft`), `rejected` (invalid arguments or bad JSON) and `bad tools` (unknown, or outside the catalog).
- The surface lines give each catalog's tool count, bytes and a sha that changes with any description or schema edit.
- The `--out` JSON keeps each task's transcript: every call with raw and repaired args, outcome, corrections and the reply (clipped), plus what the model said.
- Exit codes: 0 all passed, 1 some failed, 2 setup error.
- Runs vary, so use `--repeat 3` before trusting a one-task flip.

**Adding a task.** Append an entry to `tasks.json` with `user`, `catalog`, `trap` and `forbid`, plus:
- `fixtures`: tool → result.
  - An array is a sequence, and its last element repeats.
  - Directives: `$cases`/`$default`, `$sameAs`, `$error`, `$live`, `$workflow`, and `{{args.x}}` placeholders.
  - An unlisted tool returns `{ ok: true }`.
  - A long job returns `{ status: "running", jobId }`, then a done `mcp_job_status` row.
- `expect`: an ordered subsequence of `{tool, args, call}`, `{ask}`, `{final}` and `{anyOf}` steps. `args` match only the keys they list (`"*"`, `$regex`, `$or`, `$in`, `$set`, `$absent` and the rest are in `judge.ts`). `call` is what the scripted model sends.
- `wrong`: the trap mistake, plus the `failReason` regex the judge must produce.

Then run `pnpm exec tsx test/mcp-eval.test.ts`. It checks tool names and catalogs, checks fixtures against output schemas, and checks that the scripted right path passes and the wrong path fails as declared.
