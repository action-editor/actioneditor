/**
 * Source-store records (plan Track D, D0a and Stage 4 rows 4.1 and 4.2):
 * the versioned shapes of one file's file, chapter, segment, frame, person,
 * card, signpost, link and idea records; their deterministic ids; the
 * namespace plan; pure builders from today's rows and the inverses a bundle
 * needs; runtime checks against the store's limits.
 *
 * Pure: no Supabase, no fetch, no store client, no Node module. The same
 * code builds records on a server and in a tab; the canonical id is passed
 * in (lib/source/identity.ts is server only). Nothing calls this yet but
 * test/source-store-records.test.ts: D2 (dual write) and D5 (readers) will.
 */

export { buildFileRecords, type FileBuildOptions, type FileRows } from "./build";
export {
	CARD_LETTERS,
	CARD_POSTS_MAX,
	type CardBuildIn,
	type CardIn,
	type CardInputs,
	type CardSignpostIn,
	cardFeatures,
	cardRulesOfStamp,
	cardsFromRecords,
	cardsFromRows,
	LINK_LIMITS,
	type LinkIn,
	type LinkOptions,
	linkRowsFromRecords,
	linksFromRows,
	readyText,
	signpostsFromCards,
} from "./cards";
export { type ChapterOptions, chaptersOf, FILE_LABELS_MAX, type FileFacts, fileRecordOf, type VisionIndexIn } from "./file";
export {
	FRAME_LABELS_MAX,
	FRAME_MODEL_RANK,
	FRAME_STEP_MAX_MS,
	type FrameOptions,
	type FrameRows,
	framePartsAt,
	framesFromRows,
	keepsExactTime,
	rowsFromFrames,
} from "./frames";
export { type IdeaOptions, type IdeaUserWork, ideasFromAnalysis, ideasFromRecords, ideaUserWork } from "./ideas";
export {
	assertUniqueIds,
	CANONICAL_KEY_PREFIX,
	canonicalFileKey,
	FILE_KEY_HEX,
	fileRecordId,
	ID_MAX_BYTES,
	idBytes,
	KIND_CODES,
	ms,
	recordId,
	recordVoiceKey,
	sec,
	suffixRepeats,
	TAG_HEX,
	tagOf,
	voiceKey,
} from "./ids";
export {
	type AppearanceIn,
	type BoxRow,
	type BuildOptions,
	type EntityTagIn,
	type FaceIn,
	fitList,
	type MomentIn,
	type ObjectTagIn,
	type RecordFile,
	recordFile,
	type TextRegionIn,
	type TurnIn,
	type WordIn,
} from "./input";
export {
	CARD_NAMESPACE,
	cardMeaningRow,
	cardMeaningSchema,
	fromStoreRow,
	NAMESPACE_PLAN,
	type NamespacePlan,
	STORE_DOCS,
	STORE_LIMITS,
	type StoreRowOut,
	TEXT_FILTERS,
	TEXT_NAMESPACE,
	TEXT_SCHEMA,
	toStoreRow,
} from "./namespaces";
export { type ClusterIn, type PersonOptions, type PersonRows, personKey, personsFromPeople, type VoiceIn, voiceRowsFromPersons } from "./persons";
export {
	type KeptWord,
	keptWords,
	SEGMENT_INTERJECTION_SEC,
	SEGMENT_MAX_SEC,
	SEGMENT_PAUSE_SEC,
	segmentSentences,
	segmentsFromTranscript,
	type TranscriptIn,
	transcriptFromSegments,
	transcriptHasNoSpeech,
	transcriptStamp,
} from "./segments";
export * from "./types";
export {
	assertRecords,
	checkRecords,
	RECORD_SCHEMAS,
	REFUSALS_KEPT,
	type RecordCheck,
	type RecordRefusal,
	recordProblemNames,
	recordProblems,
	recordRefusals,
	refusalLine,
	rowBytes,
	rowProblems,
} from "./validate";
