/**
 * ShotStack video render service.
 * - Staging: use stage version + SHOTSTACK_STAGING_API_KEY
 * - Production: use v1 + user's key (BYOK) or SHOTSTACK_API_KEY (managed)
 * - Credits: 1 per minute, billed by second. We track ourselves (no ShotStack credits API).
 */

import { siteRenderRoute } from "@/lib/site/plugin-cloud-render-server";
import { assertTemplateRendersAnywhere, TemplateNeedsPluginError, templateRequirements } from "@/lib/template/requires";
import { normalizeEditForRender } from "./normalize";

const SHOTSTACK_BASE = "https://api.shotstack.io/edit";

export type ShotStackEnv = "stage" | "v1";

export interface ShotStackRenderOptions {
	/** Use staging/sandbox (watermarked) or production */
	env?: ShotStackEnv;
	/** User's own API key (BYOK); if null, use managed key */
	apiKey?: string | null;
	/** Timeline + output JSON for the render */
	edit: Record<string, unknown>;
}

export interface ShotStackRenderResponse {
	id: string;
	owner: string;
	url?: string;
	status: "queued" | "fetching" | "rendering" | "saving" | "done" | "failed";
	error?: string;
}

export interface ShotStackStatusResponse {
	id: string;
	owner: string;
	url?: string;
	status: "queued" | "fetching" | "rendering" | "saving" | "done" | "failed";
	error?: string;
	poster?: string | null;
	thumbnail?: string | null;
	billable?: number;
	duration?: number;
	/** Present on some status payloads; used to recover output geometry for frames. */
	data?: {
		output?: Record<string, unknown>;
		timeline?: unknown;
	};
}

/**
 * This site's own ShotStack key for an environment: SHOTSTACK_STAGING_API_KEY for `stage`
 * (watermarked), SHOTSTACK_API_KEY otherwise. Null when unset. The one place a ShotStack key is
 * read from the environment; a person's own key, where they use one, is passed in instead.
 */
export function shotstackApiKey(env: ShotStackEnv): string | null {
	return (env === "stage" ? process.env.SHOTSTACK_STAGING_API_KEY : process.env.SHOTSTACK_API_KEY) ?? null;
}

function getApiKey(options: ShotStackRenderOptions): string | null {
	if (options.apiKey) return options.apiKey;
	return shotstackApiKey(options.env ?? "v1");
}

function getVersion(env: ShotStackEnv): string {
	return env === "stage" ? "stage" : "v1";
}

export async function renderShotStack(options: ShotStackRenderOptions): Promise<ShotStackRenderResponse | null> {
	const apiKey = getApiKey(options);
	if (!apiKey) return null;

	const env = options.env ?? "v1";
	const version = getVersion(env);

	// A plugin-drawn clip cannot be drawn here: refuse rather than render a hole.
	// Where a render goes is decided in one place (`renderRoute`, lib/site/plugin-cloud-render.ts):
	// an edit that needs a plugin never comes to ShotStack, and the refusal says why (cloud plugin
	// render is off, a plugin is not approved, or it is approved and renders on a cloud editor
	// instead). Nothing here names a kind or a plugin.
	const route = siteRenderRoute(options.edit, { target: "shotstack", cloudEditorPath: false });
	if (route.to !== "shotstack") {
		throw new TemplateNeedsPluginError(templateRequirements(options.edit), route.to === "refuse" ? route.message : undefined);
	}
	// The rule itself (lib/template/requires.ts), asked again whatever the route said: this is the
	// last line before the edit leaves for a renderer that runs no plugin.
	assertTemplateRendersAnywhere(options.edit);
	// Repair known schema mismatches (string backgrounds, empty style objects,
	// stray private fields) before sending so round-tripped templates render.
	const edit = normalizeEditForRender(options.edit);

	const res = await fetch(`${SHOTSTACK_BASE}/${version}/render`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
		},
		body: JSON.stringify(edit),
	});

	if (!res.ok) {
		const err = await res.text();
		throw new Error(`ShotStack render failed: ${res.status} ${err}`);
	}

	// ShotStack wraps payloads as `{ success, message, response: { id, status, ... } }`.
	const json = (await res.json()) as {
		id?: string;
		response?: ShotStackRenderResponse;
	} & ShotStackRenderResponse;
	const payload = (json.response ?? json) as ShotStackRenderResponse;
	if (!payload?.id) {
		throw new Error("ShotStack render response missing id");
	}
	return payload;
}

export async function getShotStackStatus(
	renderId: string,
	options: { env?: ShotStackEnv; apiKey?: string | null }
): Promise<ShotStackStatusResponse | null> {
	const apiKey = options.apiKey ?? shotstackApiKey(options.env ?? "v1");
	if (!apiKey) return null;

	const env = options.env ?? "v1";
	const version = getVersion(env);

	const res = await fetch(`${SHOTSTACK_BASE}/${version}/render/${renderId}`, {
		headers: { "x-api-key": apiKey },
	});

	if (!res.ok) return null;
	const json = (await res.json()) as {
		response?: ShotStackStatusResponse;
	} & ShotStackStatusResponse;
	return (json.response ?? json) as ShotStackStatusResponse;
}

/** Compute credits from duration in seconds. 1 credit = 60 seconds, billed by second. */
export function creditsFromSeconds(seconds: number): number {
	return Math.ceil((seconds * 100) / 60) / 100; // round up to 2 decimals
}
