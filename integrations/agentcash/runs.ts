/**
 * The runs of this site's own models and AI that are sold here, an entry for each: how one is ordered, how it is priced
 * and made, and what the documents say of it. Everything that quotes, sells or describes a run goes by this list
 * (./run-routes.ts, ./published.ts). A new run needs its entry here and its name in `runs` of x402's entry in
 * lib/site/paid-ways.ts, which gives it a price in /admin.
 *
 * A run fits here when its request can bring everything it needs and it ends while a payment stays open (5
 * minutes). The others work on an account's templates and files, for longer.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { LANGUAGE_CHOICES, PAID_LIMITS, translateOnHouse } from "@/integrations/highlevel-workflows";
import { X402_WAY } from "@/lib/site/paid-ways";
import type { PricedStep } from "@/lib/site/workflow-price-table";
import { hasWords, textLanguage } from "@/lib/translate/text-language";

/** What a run gave: its answer, or why it gave none. `countsFor`: for a reason that is this site's, so it counts against nobody (lib/site/paid-runs.ts dropPaidRun). */
export type Made = { refusal?: undefined; [name: string]: unknown } | { refusal: string; countsFor?: "nobody" };

type Json = { [name: string]: z.core.util.JSONType };

export interface RunRoute<Order = unknown> {
	/** The run, by its name in lib/site/workflow-price-table.ts. */
	run: PricedStep;
	/** Its address after /api/agent/. */
	path: string;
	/** For the API's description (openapi.json). */
	description: string;
	/**
	 * For the guidance agents read (llms.txt), after "POST <address> ": what to send, what comes back, and what it costs.
	 * `price` is one unit's, "$0.02 USDC", and `once` what each order costs beside its units, or null.
	 */
	guidance(price: string, once: string | null): string;
	order: z.ZodType<Order>;
	/** The least that can be ordered. A request without a body, which is how directories look a price up, is quoted for this. */
	least: Order;
	/** How many times the run's price an order costs, at least once, and the most that can be. */
	units(order: Order): number;
	mostUnits: number;
	/** What comes back, beside `runId`. */
	answer: z.ZodObject;
	/** For the API's description, checked against `order` and `answer` when the server starts. */
	example: { order: Json; answer: Json };
	/** Make it. `id` is the run's row in paid_runs; `signal` tells that the buyer's connection ended. */
	make(supabase: SupabaseClient, id: string, order: Order, signal: AbortSignal): Promise<Made>;
}

const languages = LANGUAGE_CHOICES.map((c) => c.value) as [string, ...string[]];
const most = PAID_LIMITS.translateCharacters;
const characters = most.toLocaleString("en-US");

interface TranslateOrder {
	text: string;
	languages: string[];
	source?: string;
}

/** The language the text is in. Empty: the order does not say, and it cannot be told for certain. */
const sourceOf = (order: TranslateOrder) => order.source ?? textLanguage(order.text);
/** Every language of the order once, and those that have to be made: into its own a text is not translated. */
const asked = (order: TranslateOrder) => [...new Set(order.languages)];
const toMake = (order: TranslateOrder) => asked(order).filter((language) => language !== sourceOf(order));

const Translate = z
	.object({
		text: z.string().trim().min(1).max(most).describe(`The text to translate. Its characters times the languages may be ${characters} at most.`),
		languages: z.array(z.enum(languages)).min(1).max(languages.length).describe("The languages to translate into. Each one is paid for, except the one the text is in."),
		source: z.enum(languages).optional().describe("The language the text is in. Left out, it is found, or asked for when it cannot be told for certain."),
	})
	.superRefine((order, ctx) => {
		const no = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
		const make = toMake(order);
		if (!hasWords(order.text)) no("text", "There is no word in this text to translate.");
		else if (!sourceOf(order)) no("source", "Which language the text is in could not be told for certain. Name it here.");
		else if (make.length === 0) no("languages", "The text is in this language already. Name another one.");
		else if (order.text.length * make.length > most) {
			no("text", `This is ${order.text.length.toLocaleString("en-US")} characters into ${make.length} languages, and one order takes ${characters} characters in all. Order fewer languages at once.`);
		}
	});

const translate: RunRoute<TranslateOrder> = {
	run: "translate",
	path: "runs/translate",
	description: `Translate a text from and into any of ${LANGUAGE_CHOICES.map((c) => `${c.label} (${c.value})`).join(", ")}. Priced for each language; a site may add a little for each order. One order takes ${characters} characters in all: those of the text times the languages. All languages are answered together, or none is. The answer can take up to four minutes.`,
	guidance: (price, once) =>
		`{ text, languages: ["es", "fr"], source? } translates a text into ${languages.join(", ")}, for ${price} a language${once ? ` and ${once} for the order` : ""}. Its characters times the languages may be ${characters} at most. Wait up to five minutes for the answer`,
	order: Translate,
	least: { text: "Hello", languages: [languages[1]], source: languages[0] },
	units: (order) => toMake(order).length,
	// Every language but the text's own.
	mostUnits: languages.length - 1,
	answer: z.object({ results: z.array(z.object({ language: z.string(), text: z.string() })) }),
	example: {
		order: { text: "Watch how we fix a leaking tap in ten minutes.", languages: ["es", "fr"] },
		answer: {
			results: [
				{ language: "es", text: "Mira cómo arreglamos un grifo que gotea en diez minutos." },
				{ language: "fr", text: "Regardez comment nous réparons un robinet qui fuit en dix minutes." },
			],
		},
	},
	make: async (supabase, id, order, signal) => {
		const made = await translateOnHouse(supabase, { id, way: X402_WAY, text: order.text, languages: toMake(order), source: sourceOf(order), signal });
		if ("refusal" in made) return made;
		return { results: asked(order).map((language) => ({ language, text: made.results.find((r) => r.language === language)?.text ?? order.text })) };
	},
};

export const RUN_ROUTES: readonly RunRoute[] = [translate];
