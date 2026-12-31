/**
 * Progress and status lines that reach the UI as English text: written by a
 * GPU box, the server, a relayed job in a tab, or lib (lib/mcp/job-progress.ts).
 * Those stay English (boxes change only by image roll, the MCP reads them),
 * so the UI translates them at display: each template here is matched against
 * the line and turned into a message key plus the values it captured. A line
 * no template knows is shown as it came. Pure, no React: the hook is
 * lib/i18n/use-work-labels.ts (`message`), and test/i18n-status-messages.test.ts
 * checks that every example below formats back to itself in English.
 */

export type StatusLine = { key: string; values: Record<string, string> };

type Template = {
	re: RegExp;
	key: string;
	/** A real line it matches; the English message with its values must give it back. */
	example: string;
};

/** Keys under statusText.messages. Named groups become the message's values. */
export const STATUS_MESSAGE_TEMPLATES: Template[] = [
	// lib/mcp/job-progress.ts: the stage and the running line of every cloud job.
	{ re: /^Waiting for a free machine$/, key: "waitingForMachine", example: "Waiting for a free machine" },
	{ re: /^Warming up$/, key: "warmingUp", example: "Warming up" },
	{ re: /^Creating your image$/, key: "creatingImage", example: "Creating your image" },
	{ re: /^Creating your video$/, key: "creatingVideo", example: "Creating your video" },
	{ re: /^Creating your 3D model$/, key: "creatingModel", example: "Creating your 3D model" },
	{ re: /^Adding the final details$/, key: "addingFinalDetails", example: "Adding the final details" },
	{ re: /^Saving your image$/, key: "savingImage", example: "Saving your image" },
	{ re: /^Saving your video$/, key: "savingVideo", example: "Saving your video" },
	{ re: /^Saving your 3D model$/, key: "savingModel", example: "Saving your 3D model" },
	{ re: /^Paused$/, key: "paused", example: "Paused" },
	{ re: /^Done$/, key: "done", example: "Done" },
	{ re: /^Ready$/, key: "ready", example: "Ready" },
	{ re: /^Queued$/, key: "queued", example: "Queued" },
	{ re: /^Failed$/, key: "failed", example: "Failed" },
	{ re: /^Editor box found — loading Qwen…$/, key: "editorBoxFound", example: "Editor box found — loading Qwen…" },
	{ re: /^Vision box found — starting…$/, key: "visionBoxFound", example: "Vision box found — starting…" },
	{ re: /^GPU box found — starting Wan…$/, key: "gpuBoxFound", example: "GPU box found — starting Wan…" },
	{ re: /^Loading Qwen on the editor box…$/, key: "loadingQwen", example: "Loading Qwen on the editor box…" },
	{ re: /^Starting on the vision box…$/, key: "startingOnVisionBox", example: "Starting on the vision box…" },
	{ re: /^Loading Wan on the box…$/, key: "loadingWan", example: "Loading Wan on the box…" },
	{ re: /^Waiting for a GPU box…$/, key: "waitingForGpuBox", example: "Waiting for a GPU box…" },
	{ re: /^Sampling (?<value>\d+)\/(?<max>\d+)$/, key: "sampling", example: "Sampling 12/30" },
	{ re: /^Generating on the GPU…$/, key: "generatingOnGpu", example: "Generating on the GPU…" },
	// lib/mcp/relay.ts
	{ re: /^Queued on the cloud render worker…$/, key: "queuedOnRenderWorker", example: "Queued on the cloud render worker…" },
	{ re: /^Queued on your own cloud machine…$/, key: "queuedOnOwnMachine", example: "Queued on your own cloud machine…" },
	// workers/ai-image-video/src/machine-llm.mjs: a person's own machine with no graphics card.
	{
		re: /^Downloading the picture model to this machine: (?<done>[\d.]+) of (?<total>[\d.]+) GB$/,
		key: "downloadingPictureModel",
		example: "Downloading the picture model to this machine: 1.3 of 1.6 GB",
	},

	// Transcription and captions (salad-transcribe, mcp-relay-handlers, mcp-editor-ops). "Cloud · Chunk 2 of 5"
	// is read part by part around " · ".
	{ re: /^Cloud$/, key: "cloud", example: "Cloud" },
	{ re: /^Local Browser$/, key: "localBrowser", example: "Local Browser" },
	{ re: /^Chunk (?<n>\d+) of (?<total>\d+)$/, key: "chunk", example: "Chunk 2 of 5" },
	{ re: /^Transcribing$/, key: "transcribing", example: "Transcribing" },
	{ re: /^Transcribed$/, key: "transcribed", example: "Transcribed" },
	{ re: /^No speech in this file$/, key: "noSpeech", example: "No speech in this file" },
	{ re: /^Saving transcript…$/, key: "savingTranscript", example: "Saving transcript…" },
	{ re: /^Loading transcript…$/, key: "loadingTranscript", example: "Loading transcript…" },
	{ re: /^Loading speech-to-text…$/, key: "loadingSpeechToText", example: "Loading speech-to-text…" },
	{ re: /^Captions added$/, key: "captionsAdded", example: "Captions added" },
	{ re: /^Captions added from the transcript$/, key: "captionsFromTranscript", example: "Captions added from the transcript" },
	{ re: /^Using the transcript from Sources$/, key: "usingSourcesTranscript", example: "Using the transcript from Sources" },
	{ re: /^Re-chunked$/, key: "rechunked", example: "Re-chunked" },

	// Exports and relayed editor work in a tab (mcp-export-ops, mcp-relay-handlers, mcp-editor-ops).
	{ re: /^Encoding video…$/, key: "encodingVideo", example: "Encoding video…" },
	{ re: /^Uploading video…$/, key: "uploadingVideo", example: "Uploading video…" },
	{ re: /^Video ready$/, key: "videoReady", example: "Video ready" },
	{ re: /^Mixing audio…$/, key: "mixingAudioEllipsis", example: "Mixing audio…" },
	{ re: /^Uploading audio…$/, key: "uploadingAudio", example: "Uploading audio…" },
	{ re: /^Audio ready$/, key: "audioReady", example: "Audio ready" },
	{ re: /^Encoding GIF…$/, key: "encodingGif", example: "Encoding GIF…" },
	{ re: /^Uploading GIF…$/, key: "uploadingGif", example: "Uploading GIF…" },
	{ re: /^GIF ready$/, key: "gifReady", example: "GIF ready" },
	{ re: /^Sources prepared$/, key: "sourcesPrepared", example: "Sources prepared" },
	{ re: /^Preparing editor…$/, key: "preparingEditor", example: "Preparing editor…" },
	{ re: /^New project ready$/, key: "newProjectReady", example: "New project ready" },
	{ re: /^Loading template…$/, key: "loadingTemplate", example: "Loading template…" },
	{ re: /^Template loaded$/, key: "templateLoaded", example: "Template loaded" },
	{ re: /^Uploading image…$/, key: "uploadingImage", example: "Uploading image…" },
	{ re: /^Image ready$/, key: "imageReady", example: "Image ready" },
	{ re: /^Generating image…$/, key: "generatingImage", example: "Generating image…" },
	{ re: /^Saving…$/, key: "savingEllipsis", example: "Saving…" },
	{ re: /^Uploading…$/, key: "uploadingEllipsis", example: "Uploading…" },
	{ re: /^Importing…$/, key: "importing", example: "Importing…" },
	{ re: /^Loading voice…$/, key: "loadingVoice", example: "Loading voice…" },
	{ re: /^Voiceover added$/, key: "voiceoverAdded", example: "Voiceover added" },
	{ re: /^Loading clip…$/, key: "loadingClip", example: "Loading clip…" },
	{ re: /^Uploading the clip…$/, key: "uploadingClip", example: "Uploading the clip…" },
	{ re: /^Clip added$/, key: "clipAdded", example: "Clip added" },
	{ re: /^Clip generated$/, key: "clipGenerated", example: "Clip generated" },
	{ re: /^Saving clip ideas…$/, key: "savingClipIdeas", example: "Saving clip ideas…" },
	{ re: /^Detecting clip ideas on this device…$/, key: "detectingClipIdeas", example: "Detecting clip ideas on this device…" },
	{ re: /^Preparing presenter…$/, key: "preparingPresenter", example: "Preparing presenter…" },
	{ re: /^Presenter added$/, key: "presenterAdded", example: "Presenter added" },
	{ re: /^Adding to the media library…$/, key: "addingToLibrary", example: "Adding to the media library…" },
	{ re: /^In the media library$/, key: "inLibrary", example: "In the media library" },
	{ re: /^Downloading the file on this computer…$/, key: "downloadingHere", example: "Downloading the file on this computer…" },
	{ re: /^Uploading to My Files…$/, key: "uploadingToMyFiles", example: "Uploading to My Files…" },

	// A voiceover made in this tab (services/voiceover-jobs.ts) and other local work.
	{ re: /^Speaking part (?<n>\d+) of (?<total>\d+)…$/, key: "speakingPart", example: "Speaking part 2 of 4…" },
	{ re: /^Speaking the script…$/, key: "speakingScript", example: "Speaking the script…" },
	{ re: /^Placing the audio…$/, key: "placingAudio", example: "Placing the audio…" },
	{ re: /^Adding karaoke captions…$/, key: "addingKaraoke", example: "Adding karaoke captions…" },
	{ re: /^Loading voice model…$/, key: "loadingVoiceModel", example: "Loading voice model…" },
	{ re: /^Loading voice model (?<file>.+)…$/, key: "loadingVoiceModelFile", example: "Loading voice model kokoro.onnx…" },
	{ re: /^Starting…$/, key: "startingEllipsis", example: "Starting…" },
	{ re: /^Generating voiceover$/, key: "generatingVoiceover", example: "Generating voiceover" },
	{ re: /^Generating talking portrait$/, key: "generatingTalkingPortrait", example: "Generating talking portrait" },
	{ re: /^Building AI scene$/, key: "buildingAiScene", example: "Building AI scene" },
	{ re: /^Working$/, key: "working", example: "Working" },

	// GPU boxes (salad-worker comfy-jobs, interview, vision, speakers).
	{ re: /^Starting$/, key: "starting", example: "Starting" },
	{ re: /^Preparing the scene$/, key: "preparingScene", example: "Preparing the scene" },
	{ re: /^Voiceover ready$/, key: "voiceoverReady", example: "Voiceover ready" },
	{ re: /^Motion clip ready$/, key: "motionClipReady", example: "Motion clip ready" },
	{ re: /^Lip-sync$/, key: "lipSync", example: "Lip-sync" },
	{ re: /^Mixing audio$/, key: "mixingAudio", example: "Mixing audio" },
	{ re: /^Joining$/, key: "joining", example: "Joining" },
	{ re: /^Finishing$/, key: "finishing", example: "Finishing" },
	{ re: /^Saving$/, key: "saving", example: "Saving" },
	{ re: /^Building the new background$/, key: "buildingBackground", example: "Building the new background" },
	{ re: /^Downloading the video$/, key: "downloadingVideo", example: "Downloading the video" },
	{ re: /^Reading the sound$/, key: "readingSound", example: "Reading the sound" },
	{ re: /^Counting the people$/, key: "countingPeople", example: "Counting the people" },
	{
		re: /^Matching voices to faces \((?<done>\d+)\/(?<total>\d+)\)$/,
		key: "matchingVoices",
		example: "Matching voices to faces (3/8)",
	},
	{ re: /^Reading on-screen text$/, key: "readingText", example: "Reading on-screen text" },
	{
		re: /^Reading on-screen text (?<n>\d+) of ~(?<total>\d+)$/,
		key: "readingTextOf",
		example: "Reading on-screen text 4 of ~20",
	},
	{ re: /^still working \((?<tick>\d+)\)$/, key: "stillWorking", example: "still working (3)" },
	{ re: /^Resuming: (?<n>\d+) already described$/, key: "resuming", example: "Resuming: 12 already described" },
	{
		re: /^Scene changes (?<from>[\d.]+)s–(?<to>[\d.]+)s$/,
		key: "sceneChanges",
		example: "Scene changes 0s–120.5s",
	},

	// Why a vision index did not start (editor/use-source-vision.ts, lib/source/vision/enqueue.ts).
	{ re: /^Indexing did not start\.$/, key: "indexNotStarted", example: "Indexing did not start." },
	{
		re: /^Indexing did not start\. Check your connection and try again\.$/,
		key: "indexNotStartedOffline",
		example: "Indexing did not start. Check your connection and try again.",
	},
	{ re: /^Nothing could be started for this file\.$/, key: "nothingStarted", example: "Nothing could be started for this file." },
	{
		re: /^No fetchable URL — resolve the source before indexing visuals\.$/,
		key: "noFetchableUrl",
		example: "No fetchable URL — resolve the source before indexing visuals.",
	},
	{
		re: /^Visuals need a cloud worker, or this editor open in a browser that can run them\.$/,
		key: "visualsNeedWorker",
		example: "Visuals need a cloud worker, or this editor open in a browser that can run them.",
	},
	{
		re: /^This browser tab is holding too much in memory to index right now\. Reload this page, then press again\.$/,
		key: "visualsTabFull",
		example: "This browser tab is holding too much in memory to index right now. Reload this page, then press again.",
	},
	// In-browser models (lib/browser-ai): lines other code compares, so they stay English.
	{ re: /^Waiting for your answer about the download…$/, key: "downloadWait", example: "Waiting for your answer about the download…" },
	{ re: /^Loading the translation model…$/, key: "loadingTranslationModel", example: "Loading the translation model…" },
	// A HighLevel workflow's translation on a machine (workers/ai-image-video/src/controller.mjs, lib/mcp/job-progress.ts).
	{ re: /^Translating…$/, key: "translating", example: "Translating…" },
	{ re: /^Translating: language (?<n>\d+) of (?<total>\d+)…$/, key: "translatingLanguage", example: "Translating: language 2 of 3…" },
	{ re: /^Finding clip ideas$/, key: "findingClipIdeas", example: "Finding clip ideas" },
	// A clip-ideas run on a page (clip-ideas-browser-run.ts, worker-bridge.ts).
	{
		re: /^Loading the 4B language model on this machine's processor \(about 2\.7 GB the first time\)…$/,
		key: "loadingWritingModel",
		example: "Loading the 4B language model on this machine's processor (about 2.7 GB the first time)…",
	},
	{ re: /^Reading the file…$/, key: "readingFile", example: "Reading the file…" },
	{ re: /^Sorting what is said into topics…$/, key: "sortingTopics", example: "Sorting what is said into topics…" },
	{ re: /^Finding clip ideas…$/, key: "findingIdeas", example: "Finding clip ideas…" },
	{ re: /^Finding clip ideas: part (?<n>\d+) of (?<total>\d+)…$/, key: "findingIdeasPart", example: "Finding clip ideas: part 2 of 6…" },
	{ re: /^Looking at the scenes in each idea…$/, key: "lookingAtIdeaScenes", example: "Looking at the scenes in each idea…" },
	{ re: /^Scoring the ideas…$/, key: "scoringIdeas", example: "Scoring the ideas…" },
	{ re: /^Scoring idea (?<n>\d+) of (?<total>\d+)…$/, key: "scoringIdea", example: "Scoring idea 2 of 6…" },
	{ re: /^Checking idea (?<n>\d+) of (?<total>\d+)…$/, key: "checkingIdea", example: "Checking idea 1 of 3…" },
	{ re: /^Saving the ideas…$/, key: "savingIdeas", example: "Saving the ideas…" },
	{ re: /^Linking related moments…$/, key: "linkingMoments", example: "Linking related moments…" },
	{ re: /^Updating the file's topics…$/, key: "updatingTopics", example: "Updating the file's topics…" },
	{ re: /^Reading the file's scenes…$/, key: "readingScenes", example: "Reading the file's scenes…" },
	{ re: /^Planning clips from the scenes…$/, key: "planningFromScenes", example: "Planning clips from the scenes…" },
	{ re: /^Reading the video$/, key: "readingVideo", example: "Reading the video" },
	{ re: /^Finding the end of the video$/, key: "findingVideoEnd", example: "Finding the end of the video" },
	{
		re: /^Stopped before it finished\. Finish indexing carries on from what was saved\.$/,
		key: "localStopped",
		example: "Stopped before it finished. Finish indexing carries on from what was saved.",
	},
	{ re: /^Falling back to (?<model>.+)…$/, key: "fallingBack", example: "Falling back to Qwen 3.5 4B…" },
	// Jobs relayed to this tab (services/browser-understand, browser-qc, browser-compare, browser-segments,
	// browser-speakers, browser-talking-portrait, browser-i2v, browser-nudenet, browser-text-embed,
	// browser-translate, mcp-relay-client) and the work list's "Making captions" (caption-generation).
	{ re: /^Reading picture (?<n>\d+) of (?<total>\d+)$/, key: "readingPicture", example: "Reading picture 2 of 4" },
	{ re: /^Taking still (?<n>\d+) of (?<total>\d+)$/, key: "takingStill", example: "Taking still 3 of 8" },
	{ re: /^Looking at the pictures$/, key: "lookingAtPictures", example: "Looking at the pictures" },
	{
		re: /^The picture model stopped answering\. Loading it again…$/,
		key: "pictureModelAgain",
		example: "The picture model stopped answering. Loading it again…",
	},
	{
		re: /^Checking the file for black, silence and length$/,
		key: "checkingRenderFile",
		example: "Checking the file for black, silence and length",
	},
	{ re: /^Checking still (?<n>\d+) of (?<total>\d+)$/, key: "checkingStill", example: "Checking still 2 of 6" },
	{ re: /^Reviewing the layout$/, key: "reviewingLayout", example: "Reviewing the layout" },
	{ re: /^Checking the "(?<label>.+)" beat$/, key: "checkingBeat", example: 'Checking the "Logo on screen" beat' },
	{ re: /^Reading the reference$/, key: "readingReference", example: "Reading the reference" },
	{ re: /^Scoring picture (?<n>\d+) of (?<total>\d+)$/, key: "scoringPicture", example: "Scoring picture 1 of 3" },
	{
		re: /^Reading window (?<n>\d+) of (?<total>\d+) \(file (?<file>\d+) of (?<files>\d+)\)$/,
		key: "readingWindowOfFile",
		example: "Reading window 2 of 9 (file 1 of 3)",
	},
	{ re: /^Reading window (?<n>\d+) of (?<total>\d+)$/, key: "readingWindow", example: "Reading window 2 of 9" },
	{ re: /^Loading the voice models…$/, key: "loadingVoiceModels", example: "Loading the voice models…" },
	{ re: /^Loading the face models…$/, key: "loadingFaceModels", example: "Loading the face models…" },
	{ re: /^Loading the nudity check…$/, key: "loadingNudityCheck", example: "Loading the nudity check…" },
	{ re: /^Embedding (?<count>\d+) card texts$/, key: "embeddingCards", example: "Embedding 12 card texts" },
	{
		re: /^Waiting for 1 translation in another tab of this browser…$/,
		key: "waitingForTranslation",
		example: "Waiting for 1 translation in another tab of this browser…",
	},
	{
		re: /^Waiting for (?<count>\d+) translations in another tab of this browser…$/,
		key: "waitingForTranslations",
		example: "Waiting for 3 translations in another tab of this browser…",
	},
	{ re: /^Loading Kokoro TTS…$/, key: "loadingKokoro", example: "Loading Kokoro TTS…" },
	{ re: /^Generating voice…$/, key: "generatingVoice", example: "Generating voice…" },
	{ re: /^Trying neural JoyVASA \+ LivePortrait…$/, key: "tryingNeuralPortrait", example: "Trying neural JoyVASA + LivePortrait…" },
	{
		re: /^Lite talking preview \(neural models not ready\)…$/,
		key: "litePortraitPreview",
		example: "Lite talking preview (neural models not ready)…",
	},
	{ re: /^Muxing video \+ Kokoro audio…$/, key: "muxingPortrait", example: "Muxing video + Kokoro audio…" },
	{ re: /^Camera move: (?<move>.+)…$/, key: "cameraMove", example: "Camera move: Slow push in…" },
	{ re: /^Motion warp…$/, key: "motionWarp", example: "Motion warp…" },
	{ re: /^Muxing WebM…$/, key: "muxingWebm", example: "Muxing WebM…" },
	{ re: /^Done \(camera move: (?<move>.+)\)$/, key: "doneCameraMove", example: "Done (camera move: Slow push in)" },
	{ re: /^Drawing…$/, key: "drawing", example: "Drawing…" },
	{ re: /^Adding captions…$/, key: "addingCaptions", example: "Adding captions…" },
	{ re: /^Loading sounds…$/, key: "loadingSounds", example: "Loading sounds…" },
	{ re: /^Adding 3D object…$/, key: "adding3dObject", example: "Adding 3D object…" },
	{ re: /^Adding SVG…$/, key: "addingSvg", example: "Adding SVG…" },
	{ re: /^Making captions$/, key: "makingCaptions", example: "Making captions" },
	{ re: /^Loading speech recognition…$/, key: "loadingSpeechRecognition", example: "Loading speech recognition…" },
	{
		re: /^Transcribing (?<label>.+) \((?<n>\d+)\/(?<total>\d+)\)…$/,
		key: "transcribingClipOf",
		example: "Transcribing Voice 1 (2/3)…",
	},
	{ re: /^Transcribing (?<label>.+)…$/, key: "transcribingClip", example: "Transcribing Voice 1…" },
	// Device activity (lib/device/activity.ts), shown to the account's other devices in the Devices panel.
	{ re: /^Rendering a video$/, key: "activityRenderingVideo", example: "Rendering a video" },
	{ re: /^Rendering audio$/, key: "activityRenderingAudio", example: "Rendering audio" },
	{ re: /^Rendering a still$/, key: "activityRenderingStill", example: "Rendering a still" },
	{ re: /^Rendering a GIF$/, key: "activityRenderingGif", example: "Rendering a GIF" },
	{ re: /^Generating a video$/, key: "activityGeneratingVideo", example: "Generating a video" },
	{ re: /^Generating clips$/, key: "activityGeneratingClips", example: "Generating clips" },
	{ re: /^Generating narration$/, key: "activityGeneratingNarration", example: "Generating narration" },
	{ re: /^Uploading a video$/, key: "activityUploadingVideo", example: "Uploading a video" },
	{ re: /^Saving a video$/, key: "activitySavingVideo", example: "Saving a video" },
	{ re: /^Saving a clip$/, key: "activitySavingClip", example: "Saving a clip" },
	{ re: /^Writing captions$/, key: "activityWritingCaptions", example: "Writing captions" },
	{ re: /^Transcribing audio$/, key: "activityTranscribingAudio", example: "Transcribing audio" },
	{ re: /^Transcribing a video$/, key: "activityTranscribingVideo", example: "Transcribing a video" },
];

/**
 * A local vision pass's progress line (services/local-vision.ts and
 * browser-vision-index/client.ts write it in English), keys under
 * workProgress.vision.progress. Checked after STATUS_MESSAGE_TEMPLATES, since
 * "Downloading …" here takes any name.
 */
export const VISION_PROGRESS_TEMPLATES: Template[] = [
	{ re: /^Starting the index$/, key: "startingIndex", example: "Starting the index" },
	{ re: /^Describing the scenes$/, key: "describingScenes", example: "Describing the scenes" },
	{ re: /^Finding the scene changes$/, key: "findingScenes", example: "Finding the scene changes" },
	{ re: /^Loading the picture model…$/, key: "loadingPictureModel", example: "Loading the picture model…" },
	{ re: /^Loading the index models…$/, key: "loadingIndexModels", example: "Loading the index models…" },
	{ re: /^Downloading source$/, key: "downloadingSource", example: "Downloading source" },
	{ re: /^Indexing image$/, key: "indexingImage", example: "Indexing image" },
	{ re: /^Indexing still (?<n>\d+) of (?<total>\d+)$/, key: "indexingStill", example: "Indexing still 3 of 40" },
	{ re: /^Indexing file (?<n>\d+) of (?<total>\d+)$/, key: "indexingFile", example: "Indexing file 1 of 2" },
	{
		re: /^Reading what still (?<n>\d+) of (?<total>\d+) looks like$/,
		key: "readingStill",
		example: "Reading what still 5 of 40 looks like",
	},
	{ re: /^Downloading (?<name>.+)$/, key: "downloading", example: "Downloading clip.mp4" },
];

function matchIn(templates: Template[], line: string): StatusLine | null {
	for (const { re, key } of templates) {
		const m = line.match(re);
		if (m) return { key, values: { ...(m.groups ?? {}) } };
	}
	return null;
}

/** A line under statusText.messages, or null. */
export function statusMessageLine(line: string): StatusLine | null {
	return matchIn(STATUS_MESSAGE_TEMPLATES, line.trim());
}

/** A local vision pass's line under workProgress.vision.progress, or null to show it as it is. */
export function visionProgressLine(line: string): StatusLine | null {
	return matchIn(VISION_PROGRESS_TEMPLATES, line.trim());
}

/** A trailing "(3m 12s)" a long speakers pass adds; kept as it is around the translated line. */
const DURATION_SUFFIX = /\s\(\d+m \d+s\)$/;

/**
 * Translate a whole line: each part around " · " ("Cloud · Chunk 2 of 5", a
 * file name · a vision line) on its own, with `part` returning null for a part
 * it does not know, which is then kept as it came.
 */
export function translateStatusLine(line: string, part: (piece: string) => string | null): string {
	const suffix = line.match(DURATION_SUFFIX)?.[0] ?? "";
	const core = suffix ? line.slice(0, -suffix.length) : line;
	return (
		core
			.split(" · ")
			.map((piece) => part(piece) ?? piece)
			.join(" · ") + suffix
	);
}
