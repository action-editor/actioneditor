import type { RenderedVideo } from "./background-jobs";
/**
 * What one director turn hands the chat. The router, the storyboard flow, and
 * the tool loop all return this shape, so the chat renders one way.
 */

import type { DirectorAskKind } from "./choice-prompts";
import type { DirectorBackgroundJob } from "./background-jobs";
import type { DirectorUpgrade } from "./entitlement-gate";
import type { DeckProfile } from "./slide-deck";
import type { ShotMediaState } from "./storyboard-media";
import type {
	SlideNarration,
	SlidePlanItem,
	SlidePlanPending,
} from "../template/components/slide-plan";

/** The storyboard the chat shows as an editable card before anything is built. */
export interface StoryboardCard {
	title: string;
	slides: SlidePlanItem[];
	narration: SlideNarration;
	ratios: string[];
	targetSeconds: number;
	/** Seconds the deck plays by the word-count estimate. */
	estimatedSeconds: number;
	/** Shots that still need a picture, a clip, or an AI result before Build. */
	pending: SlidePlanPending[];
	/** Who wrote it, and whether a model or the rules arranged the media. */
	profile?: DeckProfile;
	review?: "model" | "heuristic";
	/** AI pictures and shots in flight or done, by slide index. */
	media?: Record<number, ShotMediaState>;
	/** Deck-wide choices the card shows and edits without a model call. */
	settings: StoryboardSettings;
}

export interface StoryboardSettings {
	captionStyle: "karaoke" | "word-highlight";
	sceneTransition: "cut" | "crossfade" | "dipToBlack";
	/** Kokoro language code; the words are translated at build when not English. */
	language: string;
	/** Appended to every AI picture prompt. */
	visualStyle: string;
	/** Music bed under the whole video, or empty. */
	soundtrackUrl: string;
	/** Without a soundtrackUrl: auto lays a calm library track under the voice; none stays silent. */
	musicBed: "auto" | "none";
}

export interface DirectorAgentTurn {
	reply: string;
	/** Tool notes to send with the user's answer. */
	transcript: string;
	/** The reply asks a question, so keep the transcript. */
	waiting: boolean;
	/** Generations left running so this chat can answer something else. */
	backgroundJobs?: DirectorBackgroundJob[];
	/** slide_plan args for a deck that is drafted but not built. Send it back on the next turn. */
	slideDraft?: Record<string, unknown> | null;
	/** The open plan was built with this turn, so it is none any more, also where another answer would leave it open. */
	planBuilt?: true;
	/** The drafted storyboard, for the card. Present whenever `slideDraft` is. */
	storyboard?: StoryboardCard | null;
	/** The control to show under the reply. Set by the flow; the chat's regex is the fallback. */
	ask?: DirectorAskKind;
	/** A rendered video's publish controls: accounts, copy, schedule, approve. */
	publish?: PublishCard | null;
	/** Rendered files to play under the reply. */
	videos?: RenderedVideo[];
	/** A plan is needed for part of what was asked. Shown as an Upgrade chip. */
	upgrade?: DirectorUpgrade | null;
}

/** Copy for one platform on the publish card. */
export interface PublishCopy {
	platform: string;
	title: string;
	description: string;
	tags: string[];
	callToAction: string;
}

export interface PublishAccount {
	id: string;
	platform: string;
	name: string;
	selected: boolean;
	/** False: its service only posts now (`can_schedule` from social_accounts_list); no time can be picked while it is selected. */
	canSchedule?: boolean;
}

export type PublishSchedule = { mode: "review" } | { mode: "auto" } | { mode: "at"; at: string };

/** The Publish section under a rendered video. Every button is a tool call; none is a model decision. */
export interface PublishCard {
	queueItemId: string;
	pipelineId: string | null;
	/** Whether QC passed; approve stays off until it has. */
	qcPassed: boolean;
	accounts: PublishAccount[];
	/** Where to connect an account when none is. */
	connectUrl?: string;
	copy: PublishCopy[];
	schedule: PublishSchedule;
	status: "review" | "approved" | "scheduled" | "posted" | "rejected";
	/** Short notes: what happened last. */
	notes: string[];
	/** Copy is being written. */
	writing?: boolean;
	/** A Reject kept the clip because its post was not taken back: the next one deletes it here all the same. */
	rejectHeld?: boolean;
	/** The rendered files this card publishes, to play on the card. */
	videos?: RenderedVideo[];
}
