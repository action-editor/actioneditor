/**
 * The shop's discovery documents (/openapi.json, /.well-known/x402, /llms.txt) as this site publishes them.
 * The router writes them once, with the address it was built with, which a site that sets its address in
 * /admin does not know by then. Here they get the site's address (lib/site/app-origin.ts), and the runs (./runs.ts)
 * that are sold now with what they cost: the site's owner may change that, or stop selling one, at any time.
 */

import { workflowUsd } from "@/lib/site/workflow-paid";
import type { PricedStep } from "@/lib/site/workflow-price-table";
import { usdcFromMicros } from "./pricing";
import { RUN_ROUTES, type RunRoute } from "./runs";

/** The runs that are sold, and what they cost. */
export interface Offered {
	/** Micros for one unit of each run (a translation: one language). One that is not here is in no document. */
	runs: Partial<Record<PricedStep, number>>;
	/** Micros that each order costs once beside its units. 0: nothing. */
	feeMicros: number;
}

export const NOTHING_SOLD: Offered = { runs: {}, feeMicros: 0 };

export interface PublishedAt extends Offered {
	/** This site's address, `https://host`. Null: the one in the document stays. */
	origin: string | null;
}

const addressOf = (route: RunRoute) => `/api/agent/${route.path}`;

/** What the guidance says of the runs that are sold. */
function runsGuidance({ runs, feeMicros }: PublishedAt): string {
	const usdc = (micros: number) => `${workflowUsd(micros)} USDC`;
	const sold = RUN_ROUTES.flatMap((route) => {
		const micros = runs[route.run];
		return micros === undefined ? [] : [`POST ${addressOf(route)} ${route.guidance(usdc(micros), feeMicros ? usdc(feeMicros) : null)}`];
	});
	if (sold.length === 0) return "";
	return ` Runs of this site's own AI, paid over x402: ${sold.join("; ")}. A run that gives nothing is not charged. After status 500, or when no answer reached you, send the same request with the same payment again before you sign another one: status 409 says what became of the payment.`;
}

type Doc = {
	info?: { "x-guidance"?: string };
	servers?: Array<{ url: string }>;
	tags?: Array<{ name: string }>;
	paths?: Record<string, Record<string, { tags?: string[]; "x-payment-info"?: { price?: unknown } }>>;
	resources?: string[];
	instructions?: string;
	code?: string;
	discovery?: Record<string, string>;
};

/** A document of the router's, or its answer to an address it does not have, as this site gives it. `path` is what was asked for. */
export function published(path: string, made: string, at: PublishedAt): string {
	if (path.endsWith("/llms.txt")) return made + runsGuidance(at);
	const doc = JSON.parse(made) as Doc;
	const here = (address: string) => (at.origin ? address.replace(/https?:\/\/[^/\s]+/, at.origin) : address);
	if (doc.info?.["x-guidance"]) doc.info["x-guidance"] += runsGuidance(at);
	if (doc.instructions) doc.instructions += runsGuidance(at);
	if (doc.servers) doc.servers = doc.servers.map((s) => ({ ...s, url: here(s.url) }));
	if (doc.discovery) doc.discovery = Object.fromEntries(Object.entries(doc.discovery).map(([name, address]) => [name, here(address)]));
	for (const route of RUN_ROUTES) {
		const micros = at.runs[route.run];
		const priced = doc.paths?.[addressOf(route)]?.post?.["x-payment-info"];
		if (micros === undefined) {
			delete doc.paths?.[addressOf(route)];
			doc.resources = doc.resources?.filter((r) => !r.endsWith(addressOf(route)));
		} else if (priced) priced.price = { mode: "dynamic", currency: "USD", min: usdcFromMicros(micros + at.feeMicros), max: usdcFromMicros(micros * route.mostUnits + at.feeMicros) };
	}
	if (doc.resources) doc.resources = doc.resources.map(here);
	// A group of addresses goes with its last one.
	const groups = new Set(Object.values(doc.paths ?? {}).flatMap((methods) => Object.values(methods).flatMap((m) => m.tags ?? [])));
	if (doc.tags) doc.tags = doc.tags.filter((t) => groups.has(t.name));
	return JSON.stringify(doc);
}
