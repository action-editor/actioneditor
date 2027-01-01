/**
 * Product facts for AI Director and Help.
 *
 * TourHub and the in-editor director have no RAG over the docs. When a question
 * matches here, the chat can answer even if the local model is unloaded — and
 * the loaded model gets the same text as grounding instead of guessing.
 *
 * Facts the team answered in "Ask our team" and the site owner approved are
 * added from ./learned.ts.
 */

import { publicSite } from "@/lib/site/public-site";
import { learnedFactMatches, learnedHelpFacts } from "./learned";

export interface HelpFact {
	id: string;
	answer: string;
	match: (query: string) => boolean;
}

export const DELETE_VS_RIPPLE_ANSWER =
	"Delete removes the clip and leaves a hole, so later clips keep their times. Ripple Delete (Shift+Delete) also removes it, then pulls later clips on that same track left to close the gap — other tracks stay put, so captions or B-roll can fall out of sync.";

export const PRODUCT_LAB_ANSWER =
	"Product Lab (Monetization → Products) plans a low-ticket digital product, usually $5–$27 with any custom price (checklist, planner, calendar, mini membership, …), builds the files, and zips a listing kit. It is a maker, not a store: it does not create a checkout. Mini membership is a 4-week content pack plus how-to, not a hosted paywall. Guests can make and save offers in their browser. Use product_lab_* MCP tools or Monetization → Products.";

export const MOTION_LOOK_ANSWER =
	"A Look is the one motion-graphics choice you make for a project: Clean, Punchy, Playful, Corporate or Cinematic. It sets how every graphic enters, rests, idles and exits, plus its frame, colours, timing and sounds. Pick it in the Motion section of the Inspector or at the top of the Motion graphics panel; changing it recolours the graphics already on the timeline and recompiles every clip that has not been hand-edited, in one undo step. A colour you picked yourself stays. Any knob can still be overridden per clip under Advanced.";

export const MOTION_SECTION_ANSWER =
	"The Motion section is in the Inspector for every selected clip. The Look dropdown comes first; Advanced holds the knobs — Enter, Rest, Idle, Exit, Frame, Path, Emphasis, Speed — a Follow picker (None, Face, Hand, Custom region), the Shadow, Avoid face, Sound and Snap to beat toggles, the project-level toggles, and Save as my graphic. A clip with hand-made keyframes shows Custom until you change a knob; each change is one undo step.";

export const GRAPHICS_PANEL_ANSWER =
	"The Motion graphics panel is the section right under Media Library in the Inspector's project assets. It lists every graphic kind in groups — Media, Diagrams, Text, Shapes, Particles, Lottie — plus Mine (graphics you saved) and Team. Click a tile to add it at the playhead (a picture kind uses the item highlighted in the Media Library; text kinds ask for their words) or drag it onto a track.";

export const GRAPHICS_DENSITY_ANSWER =
	"Graphics density is the project setting for how many graphics the Director adds: light, medium or heavy. It is under Project in the Motion section's Advanced row, next to Graphics sounds, Snap to beat and Avoid face. Light keeps a graphic every few sentences; heavy puts one on most beats.";

export const TIMELINE_KEYBOARD_ANSWER =
	"The timeline works from the keyboard. Tab or F6 goes to it. On a clip, the arrows, Home and End move between clips, Enter selects, Alt+Left/Right moves the clip by a frame (Alt+Shift: a second), Alt+Up/Down moves it to another track, and Shift+F10 opens its menu with Move to time and Move to track. Tab from a clip reaches its start and end handles: Left/Right trims. The playhead is a slider before the clips: Left/Right steps a frame, Shift a second, Home and End go to the ends. On a marker, Enter goes to it, F2 renames it and Delete removes it. On a keyframe, Alt+Left/Right moves it, Enter opens it and Delete deletes it. Each edit is read out to a screen reader. These keys apply when the focus reached the timeline by keyboard; after a click the arrows step the playhead. Press ? for the full list.";

/** Names this site, whose owner may have given it another name. */
const highLevelWorkflowsAnswer = () =>
	`HighLevel workflows can use ${publicSite().name} as optional building blocks. Triggers start a workflow when something happens here: a video is ready for review or was approved or rejected, a post went out or failed, a render finished, clip ideas are ready, a source was transcribed, a feed has a new item, a post is coming up, storage is filling up, or your plan changed. Actions are steps a workflow runs here: render a template, generate a pipeline's videos, add a source, approve or reject a video, post a video, write social copy, find clip ideas, narrate, translate, run a saved call, or read your account's status. In HighLevel, open Automation → Workflows and pick them from the ${publicSite().name} group. HighLevel charges its own fee for each run (LC Premium Triggers & Actions). Every plan can run actions: their work runs on what the location or its agency connected (an AI key, Hugging Face, Clore or SaladCloud), and a step with nothing connected takes Limit reached. It never runs on ${publicSite().name}'s own machines or AI, unless the step itself chooses a paid run, on a site that offers them, once the agency turned them on with a monthly limit: HighLevel then charges ${publicSite().name}'s price for each finished run. A site can also have a price for each workflow run itself, once for all its steps within 24 hours and whatever they run on; the HighLevel settings page says so under Workflows where there is one. The agency chooses who pays for connections: the agency (a location may use the agency's connections) or each sub-account (only its own). A step can also name its AI key, where it runs and where its files are saved. An admin can set monthly limits on the HighLevel settings page under Workflows. A location installed before they existed must uninstall and reinstall the app to see them.`;

export const HELP_FACTS: HelpFact[] = [
	{
		id: "highlevel-workflows",
		get answer() {
			return highLevelWorkflowsAnswer();
		},
		match: looksLikeHighLevelWorkflows,
	},
	{
		id: "delete-vs-ripple",
		answer: DELETE_VS_RIPPLE_ANSWER,
		match: looksLikeDeleteVsRipple,
	},
	{
		id: "product-lab",
		answer: PRODUCT_LAB_ANSWER,
		match: looksLikeProductLab,
	},
	{
		id: "graphics-density",
		answer: GRAPHICS_DENSITY_ANSWER,
		match: looksLikeGraphicsDensity,
	},
	{
		id: "motion-section",
		answer: MOTION_SECTION_ANSWER,
		match: looksLikeMotionSection,
	},
	{
		id: "graphics-panel",
		answer: GRAPHICS_PANEL_ANSWER,
		match: looksLikeGraphicsPanel,
	},
	{
		id: "motion-look",
		answer: MOTION_LOOK_ANSWER,
		match: looksLikeMotionLook,
	},
	{
		id: "timeline-keyboard",
		answer: TIMELINE_KEYBOARD_ANSWER,
		match: looksLikeTimelineKeyboard,
	},
];

/** The built-in facts that match, then the learned ones the site owner approved (./learned.ts). */
export function matchHelpFacts(query: string): HelpFact[] {
	const q = query.toLowerCase();
	const learned = learnedHelpFacts()
		.filter((fact) => learnedFactMatches(fact, q))
		.map((fact) => ({ id: `learned:${fact.id}`, answer: fact.answer, match: (text: string) => learnedFactMatches(fact, text) }));
	return [...HELP_FACTS.filter((fact) => fact.match(q)), ...learned];
}

export function helpFactsPromptBlock(facts: HelpFact[]): string {
	if (facts.length === 0) return "";
	return `Product facts (use these when they apply):\n${facts
		.map((fact) => `- ${fact.answer}`)
		.join("\n")}`;
}

function looksLikeTimelineKeyboard(q: string): boolean {
	const timeline = /\b(timeline|clips?|playhead|markers?|keyframes?|trim|tracks?)\b/.test(q);
	if (timeline && /\b(keyboard|without (a |the )?mouse|screen ?reader|voiceover|nvda|jaws|arrow keys?)\b/.test(q)) return true;
	if (/\bkeyboard\b/.test(q) && /\b(accessib\w*|navigat\w*)\b/.test(q)) return true;
	return /\b(move|nudge) (a |the )?clip\b/.test(q) && /\b(keys?|keyboard|shortcut)\b/.test(q);
}

function looksLikeGraphicsDensity(q: string): boolean {
	if (/\b(graphics?|motion) density\b/.test(q)) return true;
	if (/\bdensity\b/.test(q) && /\b(graphics?|motion|light|medium|heavy)\b/.test(q)) return true;
	return /\b(light|medium|heavy) graphics\b/.test(q);
}

function looksLikeMotionSection(q: string): boolean {
	if (/\bmotion (section|knobs?|settings|inspector)\b/.test(q)) return true;
	if (/\b(enter|rest|idle|exit|frame|emphasis) knobs?\b/.test(q)) return true;
	return /\bsave as my graphic\b/.test(q);
}

function looksLikeGraphicsPanel(q: string): boolean {
	if (/\b(motion )?graphics (panel|library|tab|section)\b/.test(q)) return true;
	if (/\bmotion graphics\b/.test(q) && /\b(where|find|open|insert|add|list|kinds?)\b/.test(q)) return true;
	return /\b(floating clip|keyword pop|lower third|phone frame)\b/.test(q) && /\b(where|how|add|insert)\b/.test(q);
}

function looksLikeMotionLook(q: string): boolean {
	if (/\blooks? (at|for|into|up|like|good|bad|right|wrong|off|fine|great)\b/.test(q)) return false;
	if (/\b(what('s| is| are)|which|change|pick|choose|set|switch|explain)\b.*\b(a|the|my|project) looks?\b/.test(q)) return true;
	if (/\b(which|what) looks?\b/.test(q)) return true;
	if (/\blooks? (dropdown|setting|menu|picker|option)\b/.test(q)) return true;
	return /\b(clean|punchy|playful|corporate|cinematic) look\b/.test(q);
}

function looksLikeHighLevelWorkflows(q: string): boolean {
	if (!/\b(high ?level|ghl|lead ?connector)\b/.test(q)) return false;
	return /\b(workflows?|automations?|triggers?|custom actions?)\b/.test(q);
}

function looksLikeProductLab(q: string): boolean {
	if (/\bproduct[- ]?lab\b/.test(q)) return true;
	if (
		(/\blow[- ]?ticket\b/.test(q) || /\blisting kit\b/.test(q) || /\$7|\$17|\$27/.test(q)) &&
		/\b(offer|product|digital)\b/.test(q)
	) {
		return true;
	}
	if (/\bmini[- ]?membership\b/.test(q) && /\b(product|pack|paywall)\b/.test(q)) return true;
	return false;
}

function looksLikeDeleteVsRipple(q: string): boolean {
	if (/\bripple([- ]?delete)?\b/.test(q)) return true;
	if (/\bdelete\b/.test(q) && /\b(gap|hole)\b/.test(q)) return true;
	if (/\bdelete\b/.test(q) && /\b(difference|versus|vs|between)\b/.test(q)) {
		return true;
	}
	return false;
}
