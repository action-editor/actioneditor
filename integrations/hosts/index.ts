/**
 * Hosts' public surface on the server: what core's cloud
 * routes call to accept a host session (the X-AE-Host-Session header), the host app registry, and
 * what the TanStack link page reads. Its routes are mounted from app/api/hosts/, its link page from
 * app/(embeds)/host/link. Each host app's browser side lives in its own integration
 * (integrations/wordpress/host.ts for WordPress).
 */
export { getHostApp, HOST_APPS, type HostAppDefinition, type HostAuthMethod } from "./apps";
export * from "./cloud-gate";
export { prepareLinkConfirm } from "./link";
export { acceptsHostSession } from "./cloud-routes";
export { LINK_COOKIE, supabaseLinkDeps } from "./link-http";
export { HOST_SESSION_HEADER, type HostSession } from "./session";
