/**
 * The platforms post copy is written for. The writer (meta-llm.ts) and the HighLevel step that asks for
 * copy read this one list, so a platform the step offers is a platform something is written for.
 *
 * Pure and client-safe.
 */

import { normalizePlatform } from "../posting/types";

/** Written when no platform is named. These map to GHL Social Planner platforms. */
const ALL_PLATFORMS = ["facebook", "instagram", "youtube", "tiktok", "linkedin", "pinterest", "google_business", "x"] as const;

/** Written only when they are named: each platform is several questions to the AI, and these two show the General text otherwise. */
const WHEN_NAMED = ["threads", "bluesky"] as const;

export type SocialPlatform = (typeof ALL_PLATFORMS)[number] | (typeof WHEN_NAMED)[number];

/** The platforms to write for: the named ones, under any of their names ("google" too), or ALL_PLATFORMS when none is named. A name nothing is written for is left out. */
export function platformsToWrite(named?: readonly string[] | null): SocialPlatform[] {
	if (!named?.length) return [...ALL_PLATFORMS];
	const asked = new Set(named.map((name) => normalizePlatform(name)));
	return [...ALL_PLATFORMS, ...WHEN_NAMED].filter((platform) => asked.has(platform));
}
