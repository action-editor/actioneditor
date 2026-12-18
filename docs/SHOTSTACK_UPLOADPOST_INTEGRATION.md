# ShotStack Integration

This document describes the backend integration for ShotStack (video rendering). Publishing goes through HighLevel.

## Architecture Overview

### ShotStack
- **Managed keys**: `SHOTSTACK_STAGING_API_KEY` (sandbox, watermarked) and `SHOTSTACK_API_KEY` (production Agent API)
- **In-app**: staging sandbox only. Production cloud render is **not** sold inside the subscription — use `POST /api/agent/shotstack/render` (AgentCash x402, $0.10/min). In-app users export in the browser.
- **Credits**: there are none. The credit ledger, balance and billing-history page are removed; staging renders are free.

---

## Database Schema

### users (extended)
| Column | Type | Description |
|--------|------|-------------|
| shotstack_api_key_encrypted | text | BYOK: encrypted key (TODO: implement encryption) |

---

## Plans and ShotStack

- Plans grant no ShotStack minutes; the grant code and the credit ledger are removed.
- Cloud ShotStack production is sold only on `/api/agent/shotstack/render`.

---

## Environment Variables

| Variable | Purpose |
|----------|---------|
| SHOTSTACK_STAGING_API_KEY | Sandbox key (watermarked) |
| SHOTSTACK_API_KEY | Production key |
| PUBLIC_APP_ORIGIN | Base URL for redirects |
| CRON_SECRET | For the scheduled routes in lib/cron/schedule.json |
