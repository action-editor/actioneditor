# lib/mcp — the MCP server

The repo map and the import rules are in `docs/ARCHITECTURE.md`.

This folder holds the MCP server's tool registry and everything around a tool call: the tool definitions (`tools/`), argument repair, catalogs (`full`, `guided`, `links`), the browser relay that turns a browser-runtime call into an `mcp_jobs` row, the job queue math (lanes, leases, claims, pause/cancel/reorder), `nextStep` hints, idempotency, rate limits, API keys and the call log. It does not hold the HTTP routes (`app/api/mcp/`), the browser-side handlers that run editor tools (`packages/actioneditor-editor/services/mcp-relay-handlers.ts`), the worker fleet and claim RPC callers (`lib/fleet/`, `app/api/worker/`), the in-app AI chat's own loop (`lib/ai-director/`), or the skill pages agents read (`docs/mcp/*.md`). The `mcp_jobs` table is defined in `supabase/migrations/` (start at supabase/schema.sql).

## Entry points

- `app/api/mcp/route.ts`: the remote MCP server (Streamable HTTP, JSON-RPC handled by hand). It authenticates a Bearer key or OAuth token, serves `tools/list`, `tools/call`, `resources/list` and `resources/read`, and exports `MCP_INSTRUCTIONS` and `GUIDED_INSTRUCTIONS`.
- `app/api/mcp/invoke/route.ts`: the in-app AI chat's cookie-authenticated way in. The work is in `lib/mcp/invoke-core.ts` (`invokeToolForUser`).
- `app/api/mcp/jobs/` (with `[jobId]`, `pause`, `resume`, `reorder`, `queue`, `pause-all`, `resume-all`): the job queue endpoints the app and tabs use.
- `lib/mcp/registry.ts`: the one list of tools (`ALL_TOOLS`), plus `getTool`, `listToolDescriptors` and `BROWSER_TOOL_NAMES`. Every `tools/*.ts` array is spread into `ALL_TOOLS` here.
- `lib/mcp/types.ts`: `ToolDef` (`name`, `description`, `runtime: "server" | "browser"`, `inputSchema`, optional `outputSchema`, `longRunning`, `handler`), `McpToolError`, `NEXT_STEP_SCHEMA`, `RUNNING_JOB_SCHEMA` and the small arg readers (`reqString`, `optString`, `optNumber`, `optBool`).
- Example to copy: `lib/mcp/tools/video-format.ts`. It has one server tool (`video_format_resolve`) with an input schema, an output schema and a handler that has no side effects.

## Layout

- `tools/`: one file per tool family, each exporting a `ToolDef[]` (for example `pipelines.ts`, `editor.ts`, `jobs.ts`, `guided.ts`).
- `tools/editor.ts`: the browser-runtime `editor_*` tools. They have no handler. The definitions are in `tools/editor/`, one file per group in tools/list order; `editor.ts` joins them, and `editorToolNames` is built from `editorTools`.
- `tools/guided.ts`: the macro tools and `capabilities_find` (its recipes are in `CAPABILITY_RECIPES`).
- `guided-names.ts`: the tool names the `guided` catalog shows. `link-catalog.ts`: `allowMcpTool` and `resolveCatalog`.
- `validate-args.ts`: checks arguments against `inputSchema` and repairs near-miss keys, enum spellings and types.
- `relay.ts`: `dispatchBrowserJob` inserts an `mcp_jobs` row for a browser tool and waits for it, or hands back `{ status: "running", jobId }`.
- `job-queue.ts` (pure math, no I/O), `job-queue-server.ts`, `job-lanes.ts`, `job-leases.ts`, `page-claim-v2.ts`, `job-pause.ts`, `job-cancel.ts`, `job-delete.ts`: the queue.
- `job-labels.ts`: `MCP_JOB_TOOL_LABELS`, the human labels the status bar and the queue show.
- `editor-session.ts`: sends each `editor_*` call to the template (session) it is meant for.
- `workflow.ts`: the `nextStep` hints added to results (`enrichToolResult`).
- `idempotency.ts`: decides which tools take `idempotencyKey` (`isIdempotentTool`) and finds the job a repeated call already started.
- `markdown-loader.ts` and `resources.ts`: serve `docs/mcp/*.md` as `action-editor://skills/<slug>` (the pages are listed in `MCP_DOCS`).
- `live-blocklist.ts`: `MCP_LIVE_BLOCKED_TOOLS`, the tools a live audit must never call. `coverage-matrix.ts`: the tools × tests × tours matrix.
- `api-key.ts`, `worker-auth.ts`, `rate-limit.ts`, `call-log.ts`: keys, worker tokens, per-key and per-template rate limits, and one log row per call.

## Adding or changing a tool

1. Add the `ToolDef` to the right `tools/*.ts` array. If you create a new file, import its array into `registry.ts` and spread it into `ALL_TOOLS`. Tool names must be unique.
2. Server tool: give it a `handler(args, ctx)` and throw `McpToolError` for errors the caller should see. Browser tool: leave out `handler` and add a handler with the same key to `defaultMcpRelayHandlers` in `packages/actioneditor-editor/services/mcp-relay-handlers.ts` (or register it with `registerMcpRelayHandler` in `packages/actioneditor-editor/editor/BulkGenerateSection.tsx`). Set `longRunning: true` if the work can outlast one request.
3. `inputSchema` must have `type: "object"`. The description must be longer than 20 characters. If you give an `outputSchema`, its root must be `type: "object"` (`anyOf` alone is not enough).
4. A long-running tool must be named in `docs/mcp/overview.md`. A long-running `editor_*` tool needs a label in `MCP_JOB_TOOL_LABELS`.
5. A tool that queues GPU or render work gets `idempotencyKey` added to its schema automatically, but only if its name matches the pattern in `isIdempotentTool` or it is `longRunning`. Check that pattern when you name the tool.
6. If the tool belongs in the guided catalog, add it to `guided-names.ts`. If `capabilities_find` should suggest it, add or change a recipe in `tools/guided.ts`. A recipe must not name a tool that its catalog does not carry.
7. Support-only tools go in `SUPPORT_OPS_TOOLS` (`tools/worker-fleet.ts`), `SUPPORT_LIVESTREAM_TOOLS` (`registry.ts`) or `SOCIAL_PLAN_TOOLS` (`tools/social-board.ts`). A tool that posts, schedules or changes the fleet goes in `MCP_LIVE_BLOCKED_TOOLS`.
8. Regenerate the catalog page with `pnpm gen:tool-reference`. It writes `docs/mcp/tool-reference.md` from the registry, and `--check` (`pnpm exec tsx scripts/generate-tool-reference.ts --check`) exits 1 when the page is out of date. Commit the page with the change.
9. Update any skill page in `docs/mcp/` that describes the tool. `test/mcp-skill-docs.test.ts` checks facts those pages state against the code. A new skill page also needs an entry in `MCP_DOCS` in `markdown-loader.ts`.
10. Run `pnpm test:unit`, `pnpm exec tsc --noEmit` and `pnpm lint` (`pnpm lint` runs `biome lint`; do not run `biome check --write`).

## Tests

All of these are in the `test:unit` chain in `package.json`. That chain is a list kept by hand, so a new `test/*.test.ts` file has to be added to it, and `test/unit-test-list.test.ts` fails if a test file is missing from it.

- `test/mcp-tool-registry-parity.test.ts`: every browser tool has a relay handler and every handler has a tool; browser tools have no server handler; no duplicate names; descriptions and object schemas; `docs/mcp/tool-reference.md` matches `renderToolReference()`; long-running tools are named in `overview.md`.
- `test/tool-discovery.test.ts`: `nextStep` hints, skill descriptions, job labels, the `tools/list` size limit and `outputSchema` roots.
- `test/mcp-guided-catalog.test.ts`: the guided catalog (under 128 tools, all names real), argument repair, `capabilities_find` recipes, skill sections.
- `test/mcp-skill-docs.test.ts`: the skill pages against the code (run with `tsx --test`).
- `test/feature-coverage-matrix.test.ts`: every tool has a coverage row, blocked tools are marked, every `editor_*` tool is in the tool reference.
- `test/mcp-eval.test.ts` (offline eval harness in `scripts/mcp-eval`), `test/mcp-live-blocklist.test.ts`, `test/mcp-quality-defaults.test.ts`, `test/mcp-shares-paging.test.ts`, `test/mcp-live-test-fixes.test.ts`, `test/mcp-tool-behaviour-fixes.test.ts`, `test/mcp-signup-upgrade-replies.test.ts`.
- Queue: `test/mcp-jobs.test.ts`, `test/mcp-job-progress.test.ts`, `test/mcp-jobs-scan-indexes.test.ts`, `test/mcp-jobs-lanes-migration.test.ts`, `test/mcp-relay-claim-v2.test.ts`, `test/job-lanes.test.ts`, `test/save-first.test.ts`.
- One family each: `test/video-format.test.ts`, `test/product-lab-mcp.test.ts`, `test/social-board.test.ts`, `test/source-transcript-mcp.test.ts`, `test/editor-set-motion.test.ts`.

## Traps

- `tools/list` is sent whole on every connection. `test/tool-discovery.test.ts` fails at 450,000 bytes. Keep long explanations in the skill pages rather than in descriptions. The test's comment says to lower the limit after shrinking the list and never to raise it to make room.
- `outputSchema` is not sent in `tools/list` unless `MCP_ADVERTISE_OUTPUT_SCHEMA=1` is set (`advertiseOutputSchemaByDefault`). `app/api/mcp/route.ts` still checks every result against it strictly. A result that does not match becomes an error the caller sees, so keep schemas permissive and leave out `additionalProperties: false` (`nextStep` and other fields are added after the handler returns).
- A changed tool description makes `docs/mcp/tool-reference.md` out of date, and the parity test fails until you run `pnpm gen:tool-reference`.
- Browser tools must not have a `handler`. Their names must match the relay handler keys exactly, or the tool is listed but fails when called. The parity test reads the handler names from the source file, because that module pulls in browser-only code, so a commented-out entry does not count.
- Handlers with no tool, such as `source_index_segments` and `editor_save_for_render`, are listed in `INTERNAL_ONLY` in the parity test. Workers or crons insert these jobs into `mcp_jobs` directly.
- `guided-names.ts` is a plain list of names, so `link-catalog.ts` can filter without importing the tool definitions (importing them would create a registry → catalog import cycle). Do not import `registry.ts` from `guided-names.ts` or `link-catalog.ts`.
- The `links` catalog comes from the account's product access, never from the client. A client can narrow `full` to `guided` (`?catalog=guided`), never widen it.
- `editor_*` calls change a live editor store in a browser realm. Nothing reaches the database until `editor_save_template`. Several templates can be open at once, and `editor-session.ts` routes each call by session.
