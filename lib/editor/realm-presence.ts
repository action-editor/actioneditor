/**
 * Presence `topic` that marks a row as a background editor realm, not a device.
 *
 * A browser holding five sessions is still one machine, and a worker box running
 * five session pages is still one box. Device-facing UI (`/api/presence`) and
 * capability counting (lib/mcp/relay.ts) filter on this so held sessions don't
 * read as extra hardware the user could be asked to run something on.
 *
 * Its own module because both halves need it: the realms that write the row are
 * client code, and the queries that exclude it are server code that must not pull
 * the browser modules into a route bundle.
 */
export const EDITOR_REALM_PRESENCE_TOPIC = "editor-session-realm";
