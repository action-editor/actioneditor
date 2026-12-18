# Product Lab (MCP)

Plan and build a low-ticket digital product (any price from $1; $5–$27 sells best). This is a **maker**, not a store: the output is files + listing copy. The user lists it on their own store or Gumroad.

Read `action-editor://skills/product-lab` before any `product_lab_*` call.

## Workflow

1. `product_lab_catalog` — 10 types and default stack slots.
2. `product_lab_plan` with `intake` (`niche`, `problem`, `audience`, `priceUsd`, optional `productType` / `media` / `presenterId` / `pipelineId` + `templateGroups` [{id, name}] to plan around a pipeline's video template groups, and for a calendar `calendarMonth` "YYYY-MM" (that month's 28–31 days), or `calendarDays` 1–60 with optional `calendarTheme` and `calendarStart` "YYYY-MM-DD" for "N days of …" (12 days of Christmas: 12, "Christmas", "2026-12-25"; an advent calendar: 25, "Advent", "2026-12-01"), or none (4 weeks, 28 days)). Each outline comes back in its type's shape: a calendar has one section per day (`day`, `date`), and each section may carry `links` {pipelineId, templateGroups, itemIds}. Two AI passes on a cloud editor box; a starter outline if no box is free. In the app, the tab plans first with its content-writing model (the social copy model) when it is 3B or larger. Replan with `offerId` and `replaceStack:true` only when the user confirms replacing ready files; otherwise ready items are kept.
3. Edit with `product_lab_update` / `product_lab_update_item`. Talking avatar: set `intake.presenterId` from `avatar_list`.
4. `product_lab_build` or `product_lab_build_item` — PDFs/XLSX are generated on the server. Images use Qwen-Image (`editor_generate_image` via preferContainer). Video is a one-shot pipeline (`agent.enabled` and `posting.enabled` false) and enqueues `generate_run`. Jobs run as the **offer owner**. Poll `product_lab_status` (then `mcp_job_status` for a `jobId`) until image/video items leave `generating`.
5. Attach extras: `product_lab_attach_file` (library URL / file id) or, only when a desktop tab is open, `product_lab_list_local_documents` → `product_lab_attach_local_document`. Those two read that browser's IndexedDB. Do not send them to a worker.
6. `product_lab_rewrite_listing` if they want rewritten sales copy (otherwise the kit is a template fill).
7. `product_lab_zip` — returns `zipUrl` plus per-file signed URLs and the listing kit. Sharees can download. No checkout.
8. Share: `product_lab_share` with `userIdentifier` or `link:true`. List with `product_lab_list_shares`. The sharee calls `product_lab_accept_invite` with the token (or opens the invite path). `product_lab_revoke_invite` / `product_lab_unshare`.

## Rules

- Mini membership = 4-week pack + how-to. Not a paywall we host.
- Viewers cannot generate. Editors generate on the owner's paid/trial. Max one generating video per offer.
- Do not call checkout or store product APIs.
- Talking avatar needs `intake.presenterId` (an avatar id from `avatar_list`); otherwise it falls back to slideshow.
- Image/video generate needs a signed-in tab **or** an occupied Chrome worker. PDFs, listing rewrite, zip, and share do not.
