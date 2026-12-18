/**
 * Host apps: the programs that open the editor for their own users.
 * One entry per product, such as
 * "Action Editor for WordPress". A host connection (store.ts) is one installed
 * copy of one of these: one WordPress site, one Shopify shop, one Framer project.
 *
 * The first-party apps are declared here in code. Each has a row in `host_apps`
 * so connections can point to it; apps
 * from other developers come later (plan stage 11) and live only in that
 * table.
 *
 * Pure and browser-safe: no imports beyond ./external-id.
 */

import { normalizeSiteUrl, siteLabel } from "./external-id";

/**
 * How a host proves who it is (plan §A2).
 * - "site_key": keeps an Ed25519 key on its own server, proved by the pull
 *   proof (proof.ts), and signs launch tokens with it. WordPress, Ghost, a
 *   customer's own server app.
 * - "platform_token": the platform signs a session token with the app's
 *   secret (Shopify, Wix). Not built yet.
 * - "oauth_user": runs only in a browser and each person signs in with OAuth
 *   (Framer, Figma). No site tier. Not built yet.
 */
export type HostAuthMethod = "site_key" | "platform_token" | "oauth_user";

export interface HostAppDefinition {
	/** Stable id, used in launch tokens (`app`), connections and job tags. */
	id: string;
	/** What people see: "WordPress". */
	name: string;
	developer: string;
	authMethod: HostAuthMethod;
	/**
	 * The one spelling of a connection's external id (a site URL, a shop
	 * domain), or null when the value is not one. For "site_key" apps it is the
	 * address the pull proof asks.
	 */
	normalizeExternalId(raw: unknown): string | null;
	/** "site_key" only: where the pull proof asks the site (plan §A4). */
	proofUrl?(externalId: string, challenge: string, nonce: string): URL;
	/** "site_key" only: facts from the proof answer kept in the connection's `meta`. */
	proofMeta?(answer: Record<string, unknown>): Record<string, unknown>;
	/** A short label for an external id, for pages and prompts ("example.com/blog"). */
	label(externalId: string): string;
}

/** The WordPress plugin's proof route; `?rest_route=` works with plain permalinks too. */
export const WORDPRESS_PROOF_REST_ROUTE = "/action-editor/v1/proof";

export const WORDPRESS_HOST_APP: HostAppDefinition = {
	id: "wordpress",
	name: "WordPress",
	developer: "Action Editor",
	authMethod: "site_key",
	normalizeExternalId: normalizeSiteUrl,
	proofUrl(externalId, challenge, nonce) {
		const u = new URL(`${externalId}/`);
		u.searchParams.set("rest_route", WORDPRESS_PROOF_REST_ROUTE);
		u.searchParams.set("c", challenge);
		u.searchParams.set("n", nonce);
		return u;
	},
	proofMeta(answer) {
		const id = answer.blog_id;
		// The WordPress blog id (multisite); informational.
		return typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? { blogId: id } : {};
	},
	label: siteLabel,
};

/** Every first-party host app, by id. */
export const HOST_APPS: Readonly<Record<string, HostAppDefinition>> = Object.freeze({
	[WORDPRESS_HOST_APP.id]: WORDPRESS_HOST_APP,
});

export function getHostApp(id: unknown): HostAppDefinition | null {
	return typeof id === "string" && Object.hasOwn(HOST_APPS, id) ? HOST_APPS[id] : null;
}

/** App ids: lower-case letters, digits and dashes, 2–40 characters. */
export const HOST_APP_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
