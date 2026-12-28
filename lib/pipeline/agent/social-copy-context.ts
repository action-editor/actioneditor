/**
 * What a pipeline's agent settings say about its social copy: the call to action and the claim strength.
 */

import { claimStrengthDirectiveFromAgent } from "./claim-strength";
import { resolveAgentCta, type ResolvedAgentCta } from "./cta";
import { normalizePipelineAgent } from "./settings";

export type SocialCopyHints = {
	cta: ResolvedAgentCta;
	/** The claim strength line (./claim-strength.ts). */
	claimTone: string;
};

export function socialCopyHintsFromAgent(agentRaw: unknown): SocialCopyHints {
	return { cta: resolveAgentCta(normalizePipelineAgent(agentRaw)), claimTone: claimStrengthDirectiveFromAgent(agentRaw) };
}
