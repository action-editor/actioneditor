/**
 * fRedirect: short links in a person's own fRedirect account. The only file core imports.
 * Server only (the routes under app/api/fredirect re-export ./routes).
 */
export {
	createFredirectLink,
	type FredirectDomain,
	type FredirectDomainsAt,
	type FredirectLink,
	type FredirectStats,
	fredirectForDomain,
	fredirectLinkStats,
	getFredirectLink,
	listAllFredirectDomains,
	listFredirectDomains,
	listFredirectLinks,
} from "./api";
export { FredirectError, FredirectNotConnected, listFredirectConnections } from "./client";
export { fredirectOrigin } from "./config";
export { type FredirectConnection, fredirectConnection } from "./connection";
