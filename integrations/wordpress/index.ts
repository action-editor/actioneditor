/**
 * WordPress's public surface on the server. The connection, launches and sessions are host-neutral
 * and live in integrations/hosts (WordPress is its WORDPRESS_HOST_APP); this integration is the
 * browser side, whose entry is ./host.ts. Pages are re-exported from ./pages/.
 */
export const WORDPRESS_HOST_APP_ID = "wordpress";
