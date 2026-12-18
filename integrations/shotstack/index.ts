/**
 * ShotStack's public surface: the cloud render API (./render.ts) and the staging render queue a
 * workspace action uses (./queue.ts). Its route is mounted from app/api/shotstack/. AgentCash sells
 * production renders through this file.
 *
 * Not ShotStack: the template format (ShotStack's edit schema, stored in shotstack_templates and
 * converted by lib/template) and the render record shotstack_renders, which browser
 * exports write too. Both are core.
 */
export * from "./queue";
export * from "./render";
