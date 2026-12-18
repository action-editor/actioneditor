/**
 * Every third-party AI account a person can connect with their own key, and the adapter for each.
 * The manifest (pure, `IntegrationManifest.provider`) says what a page may show; the adapter is
 * the integration's `generator` export. Server only: it imports the integrations' code.
 *
 * `AI_PROVIDERS` (comma-separated ids) narrows the list for an install; unset means all.
 */
import { generator as heygen } from "@/integrations/heygen";
import { generator as higgsfield } from "@/integrations/higgsfield";
import { getIntegration, type IntegrationManifest } from "@/integrations/index";
import type { GeneratorProvider, ProviderDescriptor } from "@/lib/generators/types";

const ALL_GENERATORS: readonly GeneratorProvider[] = [heygen, higgsfield];

function allowed(id: string, env: Record<string, string | undefined> = process.env): boolean {
	const only = (env.AI_PROVIDERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	return only.length === 0 || only.includes(id);
}

/** The adapter for a provider id, or null when it is unknown or switched off on this install. */
export function generatorProvider(id: string): GeneratorProvider | null {
	if (!allowed(id)) return null;
	return ALL_GENERATORS.find((g) => g.id === id) ?? null;
}

export interface ListedProvider {
	id: string;
	label: string;
	summary: string;
	descriptor: ProviderDescriptor;
}

/** The providers this install offers, in the order Settings lists them. */
export function listedProviders(): ListedProvider[] {
	const out: ListedProvider[] = [];
	for (const g of ALL_GENERATORS) {
		if (!allowed(g.id)) continue;
		const m: IntegrationManifest | undefined = getIntegration(g.id);
		if (!m?.provider) continue;
		out.push({ id: m.id, label: m.label, summary: m.summary, descriptor: m.provider });
	}
	return out;
}
