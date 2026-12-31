/**
 * The runs on this site's own AI that are sold here, an entry for each: how one is ordered, how it is priced and
 * made, and what the documents say of it. Everything that quotes, sells or describes a run goes by this list
 * (./run-routes.ts, ./published.ts). A new run needs its entry here and its name in `runs` of x402's entry in
 * lib/site/paid-ways.ts, which gives it a price in /admin.
 *
 * A run fits here when its request can bring everything it needs and it ends while a payment stays open (5
 * minutes). The others work on an account's templates and files, on a machine, for longer.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { LANGUAGE_CHOICES, PAID_LIMITS, translateOnHouse } from "@/integrations/highlevel-workflows";
import { X402_WAY } from "@/lib/site/paid-ways";
import type { PricedStep } from "@/lib/site/workflow-price-table";

/** What a run gave: its answer, or why it gave none. `aiDown`: because the service of this site's AI did not work, which is nobody's fault here. */
export type Made = { refusal?: undefined; [name: string]: unknown } | { refusal: string; aiDown?: true };

type Json = { [name: string]: z.core.util.JSONType };

export interface RunRoute<Order = unknown> {
	/** The run, by its name in lib/site/workflow-price-table.ts. */
	run: PricedStep;
	/** Its address after /api/agent/. */
	path: string;
	/** For the API's description (openapi.json). */
	description: string;
	/** For the guidance agents read (llms.txt), after "POST <address> ": what to send, what comes back, and what it costs. `price` is one unit's, "$0.02 USDC". */
	guidance(price: string): string;
	order: z.ZodType<Order>;
	/** The least that can be ordered. A request without a body, which is how directories look a price up, is quoted for this. */
	least: Order;
	/** How many times the run's price an order costs, and the most that can be. */
	units(order: Order): number;
	mostUnits: number;
	/** What comes back, beside `runId`. */
	answer: z.ZodObject;
	/** For the API's description, checked against `order` and `answer` when the server starts. */
	example: { order: Json; answer: Json };
	/** Make it. `id` is the run's row in paid_runs, where each question to the AI is counted. */
	make(supabase: SupabaseClient, id: string, order: Order): Promise<Made>;
}

const languages = LANGUAGE_CHOICES.map((c) => c.value) as [string, ...string[]];
const characters = PAID_LIMITS.translateCharacters.toLocaleString("en-US");

const Translate = z.object({
	text: z.string().trim().min(1).max(PAID_LIMITS.translateCharacters).describe("The text to translate."),
	languages: z.array(z.enum(languages)).min(1).max(languages.length).describe("The languages to translate into. Each one is paid for."),
	source: z.enum(languages).optional().describe("The language the text is in. Left out, it is found."),
});

/** A language that is named twice is made, and paid for, once. */
const into = (order: z.infer<typeof Translate>) => [...new Set(order.languages)];

const translate: RunRoute<z.infer<typeof Translate>> = {
	run: "translate",
	path: "runs/translate",
	description: `Translate a text of up to ${characters} characters into any of ${LANGUAGE_CHOICES.map((c) => `${c.label} (${c.value})`).join(", ")}. Priced for each language. All languages are answered together, or none is.`,
	guidance: (price) => `{ text, languages: ["es", "fr"], source? } translates up to ${characters} characters into ${languages.join(", ")}, for ${price} a language`,
	order: Translate,
	least: { text: "?", languages: [languages[0]] },
	units: (order) => into(order).length,
	mostUnits: languages.length,
	answer: z.object({ results: z.array(z.object({ language: z.string(), text: z.string() })) }),
	example: {
		order: { text: "Watch how we fix a leaking tap in ten minutes.", languages: ["es", "fr"] },
		answer: { results: [{ language: "es", text: "Mira cómo arreglamos un grifo que gotea en diez minutos." }] },
	},
	make: (supabase, id, order) => translateOnHouse(supabase, { id, way: X402_WAY, text: order.text, languages: into(order), source: order.source }),
};

export const RUN_ROUTES: readonly RunRoute[] = [translate];
