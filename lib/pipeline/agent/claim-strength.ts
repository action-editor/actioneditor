/**
 * lib/pipeline/agent/claim-strength.ts — how strongly a pipeline's titles,
 * hooks and social copy may put things. Client-safe.
 *
 * A pipeline's agent setting `claimStrength`, 1 to 5. 3 is how copy was
 * written before the setting and adds nothing to a prompt, so a pipeline left
 * at 3 asks the model exactly what it asked before (and replays its saved
 * answers). Lower tones down: a crypto brand's clip titles read as promised
 * returns ("40% Monthly Returns? Here's The Proof", QA 2026-11-09). Higher
 * livens up dull footage. Every level stays true to what the footage says.
 * On-screen captions transcribe the speech and are not touched.
 */

export const CLAIM_STRENGTH_DEFAULT = 3;
export type ClaimStrength = 1 | 2 | 3 | 4 | 5;

export const CLAIM_STRENGTH_LABELS: Record<ClaimStrength, string> = {
	1: "Most careful",
	2: "Careful",
	3: "Standard",
	4: "Bold",
	5: "Boldest",
};

export function normalizeClaimStrength(raw: unknown): ClaimStrength {
	const n = typeof raw === "string" ? Number(raw) : raw;
	if (typeof n !== "number" || !Number.isFinite(n)) return CLAIM_STRENGTH_DEFAULT;
	return Math.max(1, Math.min(5, Math.round(n))) as ClaimStrength;
}

const DIRECTIVES: Record<ClaimStrength, string> = {
	1: "TONE (claim strength 1 of 5, most careful): Titles, hooks and copy state only what the speaker says, as the speaker's words or view (\"Igor says…\"). Describe the topic plainly. Leave out income, returns, percentages, prices and any promised result. Calm wording, plain statements, no emoji.",
	2: "TONE (claim strength 2 of 5, careful): Keep titles, hooks and copy factual. A figure from the footage is the speaker's claim (\"he says 40% a month\"), never a promise to the viewer. Avoid \"guaranteed\", \"get rich\", \"on autopilot\" and hype words. One emoji at most.",
	3: "",
	4: "TONE (claim strength 4 of 5, bold): Lead with the most surprising true thing in the clip. Punchy, curiosity-driven titles and hooks with strong verbs. Everything stays true to the footage.",
	5: "TONE (claim strength 5 of 5, boldest): The most dramatic, contrarian or surprising true angle in the clip, short and punchy; open curiosity gaps. Say nothing the footage does not say.",
};

/** The prompt line for a level; empty at 3. */
export function claimStrengthDirective(raw: unknown): string {
	return DIRECTIVES[normalizeClaimStrength(raw)];
}

/** The line for a pipeline's agent settings (generation_settings.agent). */
export function claimStrengthDirectiveFromAgent(agent: unknown): string {
	const r = agent && typeof agent === "object" && !Array.isArray(agent) ? (agent as Record<string, unknown>) : {};
	return claimStrengthDirective(r.claimStrength);
}
