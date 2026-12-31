/**
 * A person's own AI keys (Claude, OpenAI, Gemini): the shared shapes.
 *
 * An account keeps one key per provider on the server and says which kinds of work may use
 * it. Work with no choice stays where it runs today (Built In AI, this device). The key is
 * decrypted only on the server, inside the provider call.
 *
 * A key can also be kept on this device only, in the browser's password-locked vault
 * (`./device.ts`). The tab then calls the provider itself and our server sees nothing.
 *
 * Pure and browser-safe: types and small helpers only. The server side is `./index.ts`,
 * the tab's side is `./client.ts` (account keys), `./device.ts` (device keys) and
 * `./here.ts` (which of the two answers a kind of work on this page).
 */

/** The kinds of work a key can be given. The same names as `LlmScope` (lib/browser-ai/browser-ai-preference.ts). */
export const OWN_KEY_USES = ["director", "clipping", "contentWriting", "svgGraphics"] as const;
export type OwnKeyUse = (typeof OWN_KEY_USES)[number];

export const OWN_KEY_PROVIDER_IDS = ["anthropic", "openai", "gemini"] as const;
export type OwnKeyProviderId = (typeof OWN_KEY_PROVIDER_IDS)[number];

/** Which provider and model answers one kind of work. */
export type OwnKeyChoice = { provider: OwnKeyProviderId; model: string };

/**
 * Where a key is kept: sealed on the account (our server calls the provider), or in this
 * browser's vault (the tab does). "job": a queued job's key, reached through the job's pass
 * (./job-key.ts): still the account's key, opened by our server, on whatever page runs the job.
 */
export type OwnKeyPlace = "account" | "device" | "job";

/**
 * The key that answers a kind of work on this page, and where it is kept. `workflow`: a
 * HighLevel workflow's key (place "job"): when it fails, the job fails. `house`: beside it,
 * this site's own key, for a paid run.
 */
export type OwnKeyAnswer = OwnKeyChoice & { place: OwnKeyPlace; workflow?: true; house?: true };

/** Every use, with null where no key is used. */
export type OwnKeyUses = Record<OwnKeyUse, OwnKeyChoice | null>;

export type OwnKeyModel = { id: string; label: string };

/** One of several keys at a provider, in one place (lib/keys/named.ts, ./device.ts): which it is, what it is called, and whether work runs on it. */
export type NamedKeyInfo = {
	connection: string;
	name: string | null;
	hint: string | null;
	status: "ok" | "refused";
	lastError: string | null;
	inUse: boolean;
};

/** A provider as a page may see it: never the key, only its last four characters. */
export type OwnKeyProviderInfo = {
	id: OwnKeyProviderId;
	label: string;
	/** Where the person makes a key at the provider. */
	keyUrl: string;
	connected: boolean;
	/** The last four characters of the stored key, when connected. */
	hint: string | null;
	/** "refused" after the provider rejected the stored key; work falls back until it is replaced. */
	status: "ok" | "refused";
	lastError: string | null;
	/** Work runs on a key this person shared with the account (lib/keys/shares.ts): their name. */
	sharedBy?: string;
	/** Beside `sharedBy`: whether the account also keeps a key of its own (`hint` is that one's). */
	ownKey?: boolean;
	/** Every key of the account's own here; the fields above are those of the one in use. */
	keys?: NamedKeyInfo[];
};

/** GET /api/user/ai-keys */
export type OwnKeysState = {
	/** False when this site cannot keep keys (no encryption secret). */
	configured: boolean;
	providers: OwnKeyProviderInfo[];
	uses: OwnKeyUses;
};

/** A key kept on this device, as a page may show it while the vault is locked. */
export type DeviceKeyInfo = {
	id: OwnKeyProviderId;
	label: string;
	keyUrl: string;
	connected: boolean;
	/** The last four characters, kept beside the encrypted key so the row can say which key it is. */
	hint: string | null;
	status: "ok" | "refused";
	lastError: string | null;
	/** Every key kept here; the fields above are those of the one in use. */
	keys?: NamedKeyInfo[];
};

/** The device's keys and choices. Nothing in it is secret, and none of it is sent to our server. */
export type DeviceKeysState = {
	/** A master password has been set in this browser. */
	passwordSet: boolean;
	/** The vault is open: device keys can be read until it locks again. */
	unlocked: boolean;
	providers: DeviceKeyInfo[];
	uses: OwnKeyUses;
};

/** One question for a model. The answer is text, or JSON text when `schema` is given. */
export type OwnKeyRequest = {
	prompt: string;
	systemPrompt?: string;
	maxTokens?: number;
	temperature?: number;
	/** A JSON Schema the answer should satisfy. Callers still parse and check the answer. */
	schema?: Record<string, unknown>;
};

/**
 * The context a gate should assume when a key answers: every hosted model
 * these providers offer is wider, and prompts sized for it stay modest.
 * One number wherever a key answers: the tab and a page running a queued job
 * (lib/browser-ai/own-key-route.ts).
 */
export const OWN_KEY_CONTEXT_SIZE = 32768;

/** The AI Director menu's value for "use my own key" (lib/ai-director/model-choice.ts). */
export const OWN_KEY_DIRECTOR_ID = "ownkey";

export function isOwnKeyUse(value: unknown): value is OwnKeyUse {
	return typeof value === "string" && (OWN_KEY_USES as readonly string[]).includes(value);
}

export function isOwnKeyProviderId(value: unknown): value is OwnKeyProviderId {
	return typeof value === "string" && (OWN_KEY_PROVIDER_IDS as readonly string[]).includes(value);
}

export function emptyOwnKeyUses(): OwnKeyUses {
	return { director: null, clipping: null, contentWriting: null, svgGraphics: null };
}

/** Stored or posted uses, with anything unrecognized dropped. */
export function normalizeOwnKeyUses(raw: unknown): OwnKeyUses {
	const uses = emptyOwnKeyUses();
	if (!raw || typeof raw !== "object") return uses;
	for (const use of OWN_KEY_USES) {
		const value = (raw as Record<string, unknown>)[use];
		if (!value || typeof value !== "object") continue;
		const { provider, model } = value as { provider?: unknown; model?: unknown };
		if (!isOwnKeyProviderId(provider) || typeof model !== "string") continue;
		const id = model.trim();
		if (!id || id.length > 200) continue;
		uses[use] = { provider, model: id };
	}
	return uses;
}
