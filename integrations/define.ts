/**
 * The manifest every integration declares in `integrations/<id>/manifest.ts`.
 *
 * A manifest is an inventory of what an integration already has: the env vars that switch it on,
 * its routes, webhooks, crons, tables and MCP tools. It loads nothing.
 * `test/integrations-manifest.test.ts` checks each one against the repository, so it stays true.
 * See `integrations/AGENTS.md`.
 *
 * Pure and client-safe: no server imports here or in a manifest.
 */

export type IntegrationKind =
	| "payment"
	| "publishing"
	| "storage"
	| "email"
	| "marketplace"
	/** Another program that opens the editor for its own users (WordPress). */
	| "host"
	| "compute"
	| "data"
	| "affiliate"
	| "paid-api"
	| "dns"
	| "marketing"
	| "llm"
	/** Where derived records and vectors are kept for search (turbopuffer). */
	| "search"
	/** People asking the site's team for help (HighLevel chat). */
	| "support"
	/** Building blocks for another product's automations (HighLevel workflow triggers and actions). */
	| "automation";

export type IntegrationEnvVar = {
	name: string;
	/** True for keys and secrets: never shown in a page or a log. */
	secret: boolean;
	/** What it is, for the README and `.env.example`. */
	about?: string;
};

// ── A third-party AI account a person connects with their own key ────────────.
// Declared here because a manifest imports nothing but
// this file; the rest of the contract is lib/generators/types.ts.

/** What a provider can do. `account.browse` is listing what is already in the person's account. */
export const PROVIDER_CAPABILITIES = ["image.generate", "video.generate", "account.browse"] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

/** One thing a person types to connect (most vendors: one key; Higgsfield: a key and a secret). */
export interface ProviderCredentialField {
	/** The name the adapter reads it by in `ProviderSecrets`. */
	key: string;
	/** English label; pages translate by `providers.<id>.fields.<key>` and fall back to this. */
	label: string;
	secret: boolean;
	placeholder?: string;
}

/** A list in the person's account that the app can show (avatars, voices, videos, files…). */
export interface ProviderBrowseKind {
	/** Stable id used in routes and tools: "avatars", "voices", "videos", "assets"… */
	kind: string;
	/** English label; pages translate by `providers.<id>.browse.<kind>` and fall back to this. */
	label: string;
	/** What an entry is, for the tile: a picture, a clip, a sound, or a record with no media. */
	media: "image" | "video" | "audio" | "none";
	/** Entries can be copied into the person's library. */
	importable: boolean;
	/** Entries are picked as an input to a generation (`ProviderModelField.browseKind`). */
	pickable: boolean;
	/** The list can be narrowed by typed text on the vendor's side. */
	searchable?: boolean;
}

/**
 * What an integration declares in its manifest (`IntegrationManifest.provider`; the rest of the contract is lib/generators/types.ts). Pure: it is read
 * by client code to draw the connect card and the browse tabs.
 */
export interface ProviderDescriptor {
	capabilities: ProviderCapability[];
	credentialFields: ProviderCredentialField[];
	/** Where the person finds their key on the vendor's site. */
	keysUrl: string;
	docsUrl?: string;
	/**
	 * Where a person with no account at the vendor starts. May be our referral link: then
	 * `referral` is true and every place that shows the link says we may be paid for a sign-up.
	 */
	signupUrl?: string;
	referral?: boolean;
	/** The only value. A key belongs to the account it was typed into and runs only that account's jobs. */
	credentialScope: "user";
	/**
	 * Whether what the vendor makes may train a model. True for every third-party API unless a
	 * reviewed code change says otherwise (test/provider-descriptors.test.ts holds the allow-list).
	 * Not a user setting and not a tool argument.
	 */
	outputPolicy: { trainingExcluded: boolean; reason: string; aiDisclosure: boolean };
	browse: ProviderBrowseKind[];
}

export type IntegrationManifest = {
	/** The folder name under integrations/ and the path segment under app/api/. */
	id: string;
	label: string;
	kind: IntegrationKind;
	/** One sentence: what the integration does for a user. */
	summary: string;
	/** The env vars that must all be set for `isIntegrationEnabled(id)` to be true. */
	enabledWhen: string[];
	env: IntegrationEnvVar[];
	/** Route folders it owns, under app/api/ (each route file only re-exports its handler). */
	routes: string[];
	/** Paths a third party calls, and how the request is checked. */
	webhooks: { path: string; verifiedBy: string }[];
	/** Cron paths, as listed in lib/cron/schedule.json. */
	crons: string[];
	/** The tables it owns in supabase/schema.sql. */
	tables: string[];
	/** MCP tool names it registers. */
	mcpTools: string[];
	/** Other integrations or core folders it depends on, for readers. */
	dependsOn?: string[];
	/**
	 * Core features that stop working without it, when it is not truly optional. Shown in its
	 * README and checked nowhere: it is for the person deploying or forking.
	 */
	requiredFor?: string[];
	/**
	 * Set when this is an AI account a person connects with their own key (HeyGen, Higgsfield):
	 * what they type to connect, what the account can list and make, and whether its output may
	 * train a model. The Settings connect cards and the browse tabs are drawn from it. The
	 * server-side adapter is the integration's `generator` export (lib/generators/registry.ts).
	 */
	provider?: ProviderDescriptor;
	/**
	 * Where whoever runs an install gets this integration's keys: a page that is the same for
	 * every account (a dashboard after sign-in), and what to do there. Shown by the `/setup`
	 * page's key checks (lib/setup/keys.ts). English, like the rest of the operator's surface.
	 */
	operatorSetup?: { url: string; label: string; steps: string };
};

export function defineIntegration(manifest: IntegrationManifest): IntegrationManifest {
	return manifest;
}

/** Whether every env var in `enabledWhen` is set (non-empty) in this environment. */
export function manifestEnabled(
	manifest: Pick<IntegrationManifest, "enabledWhen">,
	env: Record<string, string | undefined> = process.env,
): boolean {
	return manifest.enabledWhen.every((name) => Boolean(env[name]?.trim()));
}
