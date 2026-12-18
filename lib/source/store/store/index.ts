/**
 * The source store's interface, the bundle implementation and the four
 * small-model operations (plan Track D, D1 and D6a). Everything here is pure
 * and browser-safe. The turbopuffer implementation (`./tpuf`, server only)
 * and the gate (`../gate`, server only) are imported by their own paths, so
 * a tab importing this never reaches the store client or Supabase.
 *
 * Nothing calls this yet but its tests and scripts/source-store-trial.ts:
 * D2 (dual write) calls putRecords, existingIds and deleteFileRecords; D5
 * (readers) calls the gate, then search, fileRecords and the operations.
 */

export { type BundleStore, bundleStore } from "./bundle";
export {
	type AnswerFile,
	type CardItem,
	type CardLinkItem,
	type CardRef,
	type CardsAnswer,
	type ClipItem,
	CARDS_MAX,
	CARDS_SHOWN,
	type CutList,
	cardLine,
	cardsText,
	clock,
	EVIDENCE_SHOWN,
	type EvidenceAnswer,
	type EvidenceGroup,
	type EvidenceItem,
	evidenceGroups,
	evidenceIn,
	type FileRef,
	type FindCardsQuery,
	findCards,
	localId,
	makeSequence,
	type OpenCardAnswer,
	openCard,
	recordLine,
	resolveFile,
	type SequenceRecipe,
} from "./ops";
export {
	allOf,
	canonicalJson,
	clampLimit,
	DEFAULT_LIMIT,
	DIGEST,
	type Filter,
	filesFilter,
	hash64,
	LONG_WORDS,
	MAX_ROWS,
	mergeRows,
	overlapFilter,
	planSearch,
	readFilter,
	recordFilters,
	rowDigest,
	rowHolds,
	type RowOrder,
	rowOrder,
	STORE_WORDS_BYTES,
	type SearchPlan,
	TEXT_ROW_ATTRIBUTES,
	withDigest,
	wordsFit,
	wordsRank,
} from "./query";
export { assertQueryVector, recordRows, type StoreRow, vectorRows } from "./rows";
export {
	addressAt,
	assertScope,
	fileKeyOf,
	filesIn,
	isFileKey,
	isSealedScope,
	joinNotes,
	localScope,
	readable,
	type ScopeInput,
	scopeNotes,
	sealScope,
	skipped,
} from "./scope";
export { Bm25Index, FTS, ftsTokens } from "./text";
export * from "./types";
