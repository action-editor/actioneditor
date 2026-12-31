/**
 * Switches every install gets without setting them: the values Action
 * Editor's own production runs with (Vercel, read 2026-12-06). Applied to a
 * name the environment leaves empty, when the server starts
 * (lib/env/prepare.ts), so an install's own variable always wins.
 *
 * They are behaviour, not secrets: AI Studio allows 50 secrets a project, and
 * these would take a quarter of them.
 */
export const START_ENV_DEFAULTS: Readonly<Record<string, string>> = {
	// Plans and storage limits are enforced (lib/entitlements, lib/storage). Unset ENTITLEMENTS_ENFORCE
	// already means enforced on every build (lib/plan/entitlements-read.ts); kept so the value is explicit.
	ENTITLEMENTS_ENFORCE: "1",
	STORAGE_USAGE_ENFORCE: "1",
	// Job claiming and expiry, routing redesign (lib/fleet).
	JOB_EXPIRY_V2: "1",
	JOB_CLAIM_V2_FAMILIES: "transcribe",
	WORKER_GLOBAL_DRAIN: "1",
	WORKER_MAX_CONTEXTS: "1",
	WORKER_RESERVE_FOR_USERS: "1",
	SALAD_FALLBACK_ENABLED: "1",
	// The source store and file index (lib/source-store).
	FILE_INDEX_READ: "1",
	SOURCE_STORE_READ: "transcript,cards,links,details,similar,hubs,related,search",
	SOURCE_STORE_READ_SHADOW: "transcript,cards,links,details,search,similar,hubs,related",
	SOURCE_STORE_WRITE: "1",
	// Card meaning vectors: the "Make searchable by meaning" button, and a card search that reads them (owner, 2026-12-18).
	SOURCE_CARD_VECTORS: "1",
	SOURCE_BUNDLE_WRITE: "1",
	SOURCE_IDENTITY_WRITE: "1",
	// Browser switches (handed to the page, lib/env/public-env.ts).
	PUBLIC_APP_NAME: "Action Editor",
	PUBLIC_AGENT_BRIDGE: "1",
	PUBLIC_AGENT_BRIDGE_PACKAGE: "action-editor-mcp",
};

/** Fill each default the environment leaves empty. Returns the names filled. */
export function applyEnvDefaults(
	env: Record<string, string | undefined>,
	defaults: Readonly<Record<string, string>> = START_ENV_DEFAULTS,
): string[] {
	const filled: string[] = [];
	for (const [name, value] of Object.entries(defaults)) {
		if (env[name] === undefined || env[name] === "") {
			env[name] = value;
			filled.push(name);
		}
	}
	return filled;
}

/**
 * The PUBLIC_ values a build writes into the browser's code (vite.config.mts):
 * the environment's, and the defaults above for the ones it leaves empty, so
 * the browser and the server that fills them as it starts agree.
 */
export function publicEnvAtBuild(env: Record<string, string | undefined>): Record<string, string> {
	const isPublic = ([name, value]: [string, string | undefined]) => name.startsWith("PUBLIC_") && value !== undefined;
	const out = Object.fromEntries(Object.entries(env).filter(isPublic)) as Record<string, string>;
	applyEnvDefaults(out, Object.fromEntries(Object.entries(START_ENV_DEFAULTS).filter(isPublic)));
	return out;
}
