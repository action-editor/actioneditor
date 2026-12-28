/**
 * The cards button's work: read a file's cards where they live, pick where
 * the model runs on this device and plan, and run the cut check and the
 * summaries. A file that is only on this device is read and saved in this
 * browser, so a guest's whole run happens here with no network.
 */

import { browserModelFit, CloudNotCoveredError, completeOnCloud, completeOnThisComputer } from "@/lib/ai-director/director-complete";
import type { StructuredCompleteFn, StructuredCompleteOpts } from "@/lib/ai-director/structured";
import {
	type CardsRunFile,
	type CardsRunOpts,
	type CardsRunResult,
	cardsWorkPlan,
	type LocalCardInput,
	type LocalCardSet,
	localCardSet,
	runAccountCards,
	runLocalCards,
} from "@/lib/cards/tab-run";
import { getEditorHost } from "@/packages/editor-host";
import { buildVisionOverview } from "@/lib/source/vision/details-shape";
import { cloudOptionLine, offerCloudToGuest } from "@/lib/browser-ai/device-refused";
import { deviceFitText } from "@/lib/i18n/page-text";
import { requestUpgrade } from "@/lib/plan/upgrade-offers";
import { type LocalSourceRecord, localTranscriptWords, readLocalSource, setLocalSourceCards } from "./local-sources";
import { LOCAL_PROVIDER, localVisionSourceOf } from "./local-vision";

export const isLocalCardsFile = (file: Pick<CardsRunFile, "provider">) => file.provider === LOCAL_PROVIDER;

async function inputOf(file: CardsRunFile, row: LocalSourceRecord): Promise<LocalCardInput> {
	const source = await localVisionSourceOf(row).catch(() => null);
	return { file, words: localTranscriptWords(row), overview: source ? buildVisionOverview(source) : null, saved: row.cards ?? null };
}

async function localInput(file: CardsRunFile): Promise<LocalCardInput | null> {
	const row = await readLocalSource(file.fileId);
	return row ? inputOf(file, row) : null;
}

/** A device-only file's cards, cut in this browser. Null when the file is gone from it. */
export async function readLocalCards(file: CardsRunFile): Promise<LocalCardSet | null> {
	const input = await localInput(file);
	return input ? localCardSet(input) : null;
}

/** readLocalCards for a record already read: the same cards, cut the same way (services/local-card-index.ts). */
export async function readLocalCardsOf(row: LocalSourceRecord): Promise<LocalCardSet> {
	return localCardSet(await inputOf({ provider: LOCAL_PROVIDER, fileId: row.id }, row));
}

/** The work could not start, and the person has been shown why (a sign-up or upgrade prompt). */
export class CardsNeedPlanError extends Error {}

export interface CardsWhere {
	/** Where the model is running, once known: this computer or our servers. */
	onWhere?: (where: "here" | "cloud", slow: boolean) => void;
	onStatus?: (text: string) => void;
}

/**
 * The model call for this device and plan (see cardsWorkPlan). The cloud is
 * asked first only where the plan says so, and the first refusal settles it
 * for the rest of the run.
 */
async function cardsCompleter(file: CardsRunFile, where: CardsWhere): Promise<StructuredCompleteFn> {
	const noCloud = !getEditorHost().compute.cloud;
	const fit = await browserModelFit();
	const plan = cardsWorkPlan({ fit, guest: noCloud, local: isLocalCardsFile(file) });
	const here = (slow: boolean): StructuredCompleteFn => {
		where.onWhere?.("here", slow);
		return (opts: StructuredCompleteOpts) => completeOnThisComputer({ ...opts, onStatus: where.onStatus }, "Cards");
	};
	if (plan.run === "here") return here(plan.slow);
	if (plan.run === "signup") {
		// No language model this device can hold (none fits a phone's browser):
		// the line says so, and the notice offers the cloud after it.
		const line = deviceFitText("cardsNeedModel");
		offerCloudToGuest(line);
		throw new CardsNeedPlanError(`${line} ${cloudOptionLine()}`.trim());
	}
	let local: StructuredCompleteFn | null = null;
	where.onWhere?.("cloud", false);
	return async (opts: StructuredCompleteOpts) => {
		if (local) return local(opts);
		try {
			return await completeOnCloud({ ...opts, onStatus: where.onStatus });
		} catch (err) {
			if (!(err instanceof CloudNotCoveredError)) throw err;
			if (plan.orHere) {
				local = here(true);
				return local(opts);
			}
			if (!err.upgrade) throw err;
			requestUpgrade(err.upgrade.feature, err.upgrade.trial);
			throw new CardsNeedPlanError("This device cannot run the model, and your plan does not include cloud work. Upgrade to have it run on our servers.");
		}
	};
}

/** Check the cuts and write the summaries, roles and topics of one file's cards. */
export async function writeFileCards(file: CardsRunFile, opts: CardsRunOpts & CardsWhere = {}): Promise<CardsRunResult> {
	const complete = await cardsCompleter(file, opts);
	if (!isLocalCardsFile(file)) return runAccountCards(file, complete, opts);
	const input = await localInput(file);
	if (!input) throw new Error("This file is no longer on this device.");
	if (input.words.length === 0) throw new Error("This video has no transcript yet. Transcribe it first.");
	return runLocalCards(input, complete, { ...opts, save: (cards) => setLocalSourceCards(file.fileId, cards) });
}
