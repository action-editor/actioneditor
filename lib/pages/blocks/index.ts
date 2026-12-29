/**
 * Every block type, in the order the
 * editor's "Add a block" list shows them. A new type is one module here plus
 * its view in components/pages/block-views.tsx; test/pages.test.ts checks both.
 */

import type { BlockDefinition } from "../types";
import { buttonBlock } from "./button";
import { cardsBlock } from "./cards";
import { clipsBlock } from "./clips";
import { clientPlanBlock } from "./client-plan";
import { contactBlock } from "./contact";
import { ctaBlock } from "./cta";
import { downloadsBlock } from "./downloads";
import { editorBlock } from "./editor";
import { embedBlock } from "./embed";
import { estimatorBlock } from "./estimator";
import { factsBlock } from "./facts";
import { faqBlock } from "./faq";
import { featuresBlock } from "./features";
import { footerBlock } from "./footer";
import { headerBlock } from "./header";
import { headingBlock } from "./heading";
import { heroBlock } from "./hero";
import { imageBlock } from "./image";
import { packagesBlock } from "./packages";
import { planPipelineBlocks } from "./plan-pipeline";
import { planSectionBlocks } from "./plan-sections";
import { plansBlock } from "./plans";
import { quoteBlock } from "./quote";
import { rendersBlock } from "./renders";
import { storylineBlock } from "./storyline";
import { templateBlock } from "./template";
import { textBlock } from "./text";
import { videoBlock } from "./video";

export const BLOCK_TYPES: readonly BlockDefinition[] = [
	headerBlock,
	heroBlock,
	editorBlock,
	headingBlock,
	textBlock,
	imageBlock,
	videoBlock,
	embedBlock,
	buttonBlock,
	featuresBlock,
	cardsBlock,
	quoteBlock,
	factsBlock,
	downloadsBlock,
	contactBlock,
	plansBlock,
	packagesBlock,
	estimatorBlock,
	clientPlanBlock,
	...planPipelineBlocks,
	...planSectionBlocks,
	faqBlock,
	ctaBlock,
	footerBlock,
	clipsBlock,
	rendersBlock,
	templateBlock,
	storylineBlock,
];

/**
 * Blocks that show the page's own member's things from the app (stage 4).
 * Only on a member's own page: never in a kind's layout (it would show one
 * person's things on everyone's page) or the homepage.
 */
export const APP_BLOCK_TYPES: readonly string[] = ["clips", "renders", "template", "storyline"];

export function isAppBlock(type: string): boolean {
	return APP_BLOCK_TYPES.includes(type);
}

export function blockType(type: string): BlockDefinition | undefined {
	return BLOCK_TYPES.find((b) => b.type === type);
}
