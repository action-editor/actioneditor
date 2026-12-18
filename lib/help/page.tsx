import { type LearnedHelpFact, LEARNED_FACTS_SCRIPT_ID } from "./learned";

/**
 * Guest editor pages carry the approved learned help facts (./learned.ts), so
 * a guest's Director answers with them without asking our server. Always
 * rendered on a guest page, even empty: an empty list there means "none", where
 * no tag means "a signed-in page, ask /api/help/facts".
 */
export function LearnedHelpFactsScript({ facts }: { facts: readonly LearnedHelpFact[] }) {
	// `<` escaped so an answer cannot close the script tag.
	const json = JSON.stringify(facts).replace(/</g, "\\u003c");
	return <script type="application/json" id={LEARNED_FACTS_SCRIPT_ID} dangerouslySetInnerHTML={{ __html: json }} />;
}
