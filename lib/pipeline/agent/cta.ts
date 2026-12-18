/**
 * Resolve the Auto / publishing ask into one line + optional URL.
 */

import type {
	PipelineAgentCta,
	PipelineAgentCtaKind,
	PipelineAgentSettings,
} from "./types";

export type ResolvedAgentCta = {
	line: string;
	url?: string;
	commentWord?: string;
	kind?: PipelineAgentCtaKind;
	source: "auto" | "default";
};

const KIND_LABEL: Record<PipelineAgentCtaKind, string> = {
	visit_website: "Visit the website",
	comment: "Comment",
	like: "Like this",
	share: "Share this",
	buy: "Buy now",
	subscribe: "Subscribe",
	join: "Join",
	follow: "Follow for more",
	save: "Save this",
	custom: "",
};

const URL_KINDS = new Set<PipelineAgentCtaKind>([
	"visit_website",
	"buy",
	"subscribe",
	"join",
]);

export function ctaLineFromKind(
	cta: PipelineAgentCta | undefined,
): string {
	if (!cta?.kind) return "Follow for more";
	const parts: string[] = [];
	if (cta.kind === "comment" && cta.commentWord) {
		parts.push(`Comment ${cta.commentWord}`);
	} else if (cta.kind === "custom" && cta.message) {
		parts.push(cta.message);
	} else {
		const label = KIND_LABEL[cta.kind];
		if (label) parts.push(label);
	}
	if (cta.message && cta.kind !== "custom") parts.push(cta.message);
	if (cta.url && URL_KINDS.has(cta.kind)) parts.push(cta.url);
	return parts.filter(Boolean).join(" — ") || "Follow for more";
}

export function resolveAgentCta(
	agent: Pick<PipelineAgentSettings, "cta">,
	opts?: { includeCTA?: boolean },
): ResolvedAgentCta {
	const auto = agent.cta;
	if (auto?.kind) {
		return {
			line: ctaLineFromKind(auto),
			url: auto.url && URL_KINDS.has(auto.kind) ? auto.url : undefined,
			commentWord: auto.kind === "comment" ? auto.commentWord : undefined,
			kind: auto.kind,
			source: "auto",
		};
	}
	return {
		line: opts?.includeCTA === false ? "" : "Follow for more",
		source: "default",
	};
}

/** Last spoken beat when Narrate slides is on. */
export function lastNarrationBeat(ctaLine: string): string {
	const line = (ctaLine || "").trim();
	return line || "Follow for more";
}
