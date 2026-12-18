/**
 * model-plan.mjs — bake-tier policy for the Salad image.
 *
 * The inventory itself lives in `stack-plan.mjs` (one list for browser bake,
 * Comfy code, and first-boot bundles). This file is the policy layer the
 * Dockerfile and tests already import: which of those rows this image carries.
 *
 *   core (default)  Kokoro, Whisper tiny, the default GGUF  ~0.4GB
 *   all             every image-core + image-stream row                     ~5GB
 *   none            nothing; every model streams on demand
 *
 * `all` is not dead weight: scripts/mirror-models.mjs runs the same table to
 * populate the bucket. First-boot Comfy 14B rows are never in `all` — Clore
 * cancels image pulls over ~10GB.
 */

export {
	BAKE_TIERS,
	CORE_REPOS,
	PACK_SOURCE_REPO,
	bakeTier,
	bakesRepo,
} from "./stack-plan.mjs";

import { PACK_SOURCE_REPO, bakesRepo, bakeTier } from "./stack-plan.mjs";

/**
 * Whether this build bakes the flat `pack`.
 *
 * The talking portrait keys off PREWARM_BROWSER_AI rather than the tier, and
 * deliberately overrides it: that flag is how a build asks for the pack, and a
 * request that silently did nothing is the exact failure this codebase already
 * paid for once — the ARG was missing, every build reported "not baked … skipping",
 * and editor_generate_portrait answered "no pack installed" for months.
 */
export function bakesPack(pack, tier = bakeTier()) {
	if (pack === "browser-talking-portrait") {
		return process.env.PREWARM_BROWSER_AI === "1";
	}
	const repo = PACK_SOURCE_REPO[pack];
	return repo ? bakesRepo(repo, tier) : false;
}
