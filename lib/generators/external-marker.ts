/**
 * How to tell, from a job's args alone, that it runs on a third-party API with the starter's own
 * key (lib/generators/external-job.ts) and not on a tab, a box or the fleet.
 *
 * Pure and browser-safe: the fleet's job classes (lib/fleet/features.ts), the plan rules
 * (lib/job/requirements.ts) and the staleness sweeps (lib/mcp/job-staleness.ts) read it, and
 * some of those load in the editor bundle. It imports manifests only, never an adapter.
 */
import { getIntegration } from "@/integrations/index";

/** What `startExternalJob` writes at `args.__external`. Never a key. */
export interface ExternalStamp {
	provider: string;
	model: string;
	/** The vendor's id for the request; null until the submit has answered. */
	requestId: string | null;
	/** Which key it was sent with (lib/keys/named.ts): the vendor knows the request under that one only. Never the key. */
	key?: { ownerId: string; connection: string };
	/** The webhook token, only while mcp_jobs.external_token does not exist yet. */
	token?: string;
	/**
	 * Epoch ms before which no caller copies the outputs: one is copying now, or a copy failed
	 * and this is the wait before the next try (settleExternalJob).
	 */
	holdUntil?: number;
	/** Copies that failed so far; sets the wait before the next. */
	copyTries?: number;
	/** Outputs already in the library, by output index, so a retry does not copy them twice. */
	files?: Array<Record<string, unknown> | null>;
}

/** The stamp on a job's args, or null when the job is not an external one. */
export function externalStampOf(args: unknown): ExternalStamp | null {
	if (!args || typeof args !== "object" || Array.isArray(args)) return null;
	const raw = (args as { __external?: unknown }).__external;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const s = raw as Record<string, unknown>;
	const provider = typeof s.provider === "string" ? s.provider : "";
	if (!provider) return null;
	const key = s.key as { ownerId?: unknown; connection?: unknown } | null | undefined;
	return {
		provider,
		model: typeof s.model === "string" ? s.model : "",
		requestId: typeof s.requestId === "string" && s.requestId ? s.requestId : null,
		...(key && typeof key.ownerId === "string" && typeof key.connection === "string" ? { key: { ownerId: key.ownerId, connection: key.connection } } : {}),
		...(typeof s.token === "string" && s.token ? { token: s.token } : {}),
		...(typeof s.holdUntil === "number" && Number.isFinite(s.holdUntil) ? { holdUntil: s.holdUntil } : {}),
		...(typeof s.copyTries === "number" && Number.isFinite(s.copyTries) ? { copyTries: s.copyTries } : {}),
		...(Array.isArray(s.files)
			? { files: s.files.map((f) => (f && typeof f === "object" && !Array.isArray(f) ? (f as Record<string, unknown>) : null)) }
			: {}),
	};
}

/** True for a row `startExternalJob` filed. The stamp is there with or without the columns. */
export function hasExternalStamp(args: unknown): boolean {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	return Boolean((args as { __external?: unknown }).__external);
}

/**
 * True when the args name a third-party AI account as where the job goes: the stamp, or a
 * `provider` that is one of the integrations with a `provider` descriptor ("heygen",
 * "higgsfield"). `chrome`, `comfy`, `auto` and nothing are our own engines. This is what a
 * routing helper asks before the row exists, when only `provider` has been chosen.
 */
export function namesExternalProvider(args: unknown): boolean {
	if (hasExternalStamp(args)) return true;
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const provider = (args as { provider?: unknown }).provider;
	if (typeof provider !== "string") return false;
	const id = provider.trim().toLowerCase();
	if (!id || id === "auto" || id === "chrome" || id === "comfy") return false;
	return Boolean(getIntegration(id)?.provider);
}
