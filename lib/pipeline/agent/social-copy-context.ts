/**
 * Auto CTA for social copy.
 */

import { resolveAgentCta, type ResolvedAgentCta } from "./cta";
import { normalizePipelineAgent } from "./settings";

export type SocialCopyHints = {
	cta: ResolvedAgentCta;
};

export function socialCopyHintsFromAgent(agentRaw: unknown): SocialCopyHints {
	return { cta: resolveAgentCta(normalizePipelineAgent(agentRaw)) };
}
