/**
 * What the setup page shows: each payment and email provider and the search
 * store, the settings it
 * needs and where each one comes from. Pure: the manifests
 * (`integrations/<id>/manifest.ts`) say what a provider needs; the caller
 * passes the environment and the names the setup page has stored.
 *
 * An install keeps its keys one of two ways, chosen when it is set up
 * (docs/payment-and-email-providers.md):
 *   - `environment`: keys are environment variables (`.env.local`, the host's
 *     settings). The page shows what is set and what is missing; nothing
 *     secret is in the database.
 *   - `database`: `SETTINGS_ENCRYPTION_KEY` is set, so the page also takes
 *     keys and stores them encrypted (lib/settings/store.ts). An environment
 *     variable still wins over a stored value of the same name.
 */

import { INTEGRATIONS, type IntegrationManifest } from "@/integrations";

export type SettingsMode = "environment" | "database";

/** The variable that turns `database` mode on, and the fewest characters it may have. */
export const SETTINGS_KEY_ENV = "SETTINGS_ENCRYPTION_KEY";
export const SETTINGS_KEY_MIN_LENGTH = 32;

export function settingsMode(env: Record<string, string | undefined> = process.env): SettingsMode {
	return (env[SETTINGS_KEY_ENV]?.trim().length ?? 0) >= SETTINGS_KEY_MIN_LENGTH ? "database" : "environment";
}

/** The kinds of provider the setup page covers: payments, email, and the search store (an install's own turbopuffer key). */
const SETUP_KINDS: readonly IntegrationManifest["kind"][] = ["payment", "email", "search"];

/**
 * Integrations of another kind that are also a payment method
 * (lib/payments/methods.ts): AgentCash is a paid API first, and sells plans
 * for USDC too.
 */
const ALSO_PAYMENT: ReadonlySet<string> = new Set(["agentcash"]);

/**
 * Providers whose keys can only be environment variables: AgentCash builds
 * its payment router from them when the server starts, before a stored value
 * could be read.
 */
const ENVIRONMENT_ONLY: ReadonlySet<string> = new Set(["agentcash"]);

/** Core's own settings on the page: which of the providers are used. */
export const CORE_SETTINGS: readonly { name: string; about: string }[] = [
	{ name: "PAYMENT_METHODS", about: "Optional: the payment methods to offer, a comma list of ids (paypal,stripe,agentcash,highlevel-payments), or none. Unset offers every method that is set up." },
	{ name: "EMAIL_TRANSPORT", about: "Optional: the email provider to send with (resend), or none to send no email. Unset uses the first one that is set up." },
	{ name: "AUTH_EMAIL_FROM", about: "The address account emails are sent from, on a domain the email provider has verified." },
];

export function setupIntegrations(all: readonly IntegrationManifest[] = INTEGRATIONS): IntegrationManifest[] {
	return all.filter((m) => SETUP_KINDS.includes(m.kind) || ALSO_PAYMENT.has(m.id));
}

/** Every setting name the setup page may store. Nothing else is ever written or applied. */
export function storableSettingNames(all: readonly IntegrationManifest[] = INTEGRATIONS): Set<string> {
	const names = new Set<string>(CORE_SETTINGS.map((s) => s.name));
	for (const m of setupIntegrations(all)) {
		if (ENVIRONMENT_ONLY.has(m.id)) continue;
		for (const v of m.env) names.add(v.name);
	}
	return names;
}

/** The stored names a browser may be handed: public, and a provider's own. */
export function publicSettingNames(all: readonly IntegrationManifest[] = INTEGRATIONS): Set<string> {
	const names = new Set<string>();
	for (const m of setupIntegrations(all)) {
		for (const v of m.env) if (!v.secret && v.name.startsWith("PUBLIC_")) names.add(v.name);
	}
	return names;
}

export type SettingSource = "environment" | "stored" | "missing";

export interface SetupSettingView {
	name: string;
	secret: boolean;
	about: string;
	/** Needed for the provider to be on (its manifest's `enabledWhen`). */
	required: boolean;
	source: SettingSource;
	/** A stored value exists but the environment variable of the same name is used. */
	storedIgnored: boolean;
	/** The page may store a value for it (database mode, and not an environment-only provider). */
	editable: boolean;
	/** The value, for a setting that is not secret; never set for a secret. */
	value: string | null;
}

export interface SetupProviderView {
	id: string;
	label: string;
	kind: string;
	summary: string;
	/** Every required setting has a value. */
	ready: boolean;
	settings: SetupSettingView[];
	/** The addresses to register with the provider, on this install's origin. */
	webhooks: { url: string; verifiedBy: string }[];
	/** Its keys can only be environment variables. */
	environmentOnly: boolean;
}

export interface SetupView {
	mode: SettingsMode;
	providers: SetupProviderView[];
	core: SetupSettingView[];
}

function settingView(
	v: { name: string; secret: boolean; about?: string },
	opts: { required: boolean; editable: boolean; env: Record<string, string | undefined>; stored: ReadonlySet<string>; applied: ReadonlySet<string> },
): SetupSettingView {
	const value = opts.env[v.name]?.trim() ?? "";
	const fromStore = opts.applied.has(v.name);
	const source: SettingSource = value ? (fromStore ? "stored" : "environment") : "missing";
	return {
		name: v.name,
		secret: v.secret,
		about: v.about ?? "",
		required: opts.required,
		source,
		storedIgnored: source === "environment" && opts.stored.has(v.name),
		editable: opts.editable,
		value: v.secret ? null : value || null,
	};
}

/**
 * The page's contents. `stored` is every name the store holds; `applied` the
 * ones whose stored value is the one in `env` now (the rest lost to an
 * environment variable). `origin` is this install's address, for webhooks.
 */
export function buildSetupView(opts: {
	env: Record<string, string | undefined>;
	stored: ReadonlySet<string>;
	applied: ReadonlySet<string>;
	origin: string;
	all?: readonly IntegrationManifest[];
}): SetupView {
	const mode = settingsMode(opts.env);
	const origin = opts.origin.replace(/\/+$/, "");
	const providers = setupIntegrations(opts.all).map((m): SetupProviderView => {
		const environmentOnly = ENVIRONMENT_ONLY.has(m.id);
		const editable = mode === "database" && !environmentOnly;
		const settings = m.env.map((v) => settingView(v, { ...opts, required: m.enabledWhen.includes(v.name), editable }));
		return {
			id: m.id,
			label: m.label,
			kind: ALSO_PAYMENT.has(m.id) ? "payment" : m.kind,
			summary: m.summary,
			ready: settings.every((s) => !s.required || s.source !== "missing"),
			settings,
			webhooks: m.webhooks.map((w) => ({ url: `${origin}${w.path}`, verifiedBy: w.verifiedBy })),
			environmentOnly,
		};
	});
	const core = CORE_SETTINGS.map((s) =>
		settingView({ name: s.name, secret: false, about: s.about }, { ...opts, required: false, editable: mode === "database" }),
	);
	return { mode, providers, core };
}
