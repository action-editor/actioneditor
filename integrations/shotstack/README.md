# ShotStack

ShotStack's cloud render API (https://shotstack.io). The app renders in the browser by default;
ShotStack is the cloud path.

| File | What |
|---|---|
| `render.ts` | Start a render and read its status (`api.shotstack.io/edit`); credits from seconds; `shotstackApiKey(env)`, the one place a ShotStack key is read from the environment. |
| `normalize.ts` | Repairs an edit so ShotStack's validator accepts it, on the request body only. |
| `queue.ts` | Queue a staging render for a person and record it in `shotstack_renders`. Production renders through here are refused: they are sold through AgentCash (`/api/agent/shotstack/render`). |

Callers: a workspace action (`experience-actions.ts`) and AgentCash
(`integrations/agentcash/shotstack-routes.ts`, through `index.ts`).

## Not ShotStack

These carry ShotStack's name but are core, and stay when this folder is removed:

- The template format: templates are stored as ShotStack's edit schema in `shotstack_templates`;
  `lib/template/converter.ts` and `lib/template/normalize.ts` (the text-background shape) read and
  write it. Repairing an edit for ShotStack's API is here, in `normalize.ts`.
- `shotstack_renders`: the record of every render, browser exports included (`env = 'browser'`).
- `/api/editor/shotstack/*` and `/api/ghl/shotstack/*`: browser renders and uploads.

## Setup

- `SHOTSTACK_STAGING_API_KEY` for staging renders, `SHOTSTACK_API_KEY` for production (AgentCash).
- A person may use their own key (`use_own_key`, stored as `users.shotstack_api_key_encrypted`).

Without keys, a cloud render answers "ShotStack not configured" and browser export works as before.
