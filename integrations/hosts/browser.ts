/**
 * What browser code needs of hosts (the editor a host opened, its fetch guard): which same-origin
 * routes take the host session, and the header it travels in. Browser-safe: no imports beyond
 * ./cloud-routes, which imports nothing.
 */
export { acceptsHostSession, HOST_SESSION_HEADER_NAME } from "./cloud-routes";
