/**
 * What every third-party AI account declares (the manifest's `provider`, integrations/define.ts):
 * a key that belongs to one account, at least one thing to type, an output policy, and an adapter
 * in the registry. What a vendor makes is kept out of training unless its id is on the list below,
 * which only a reviewed change to this file can lengthen.
 *
 * Run: npx tsx test/provider-descriptors.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDER_CAPABILITIES } from "../integrations/define";
import { INTEGRATIONS } from "../integrations/index";
import { generatorProvider, listedProviders } from "../lib/generators/registry";

/** Providers whose terms were read and allow training on their output. Empty: none has been. */
const TRAINING_ALLOWED: readonly string[] = [];

delete process.env.AI_PROVIDERS;

const providers = INTEGRATIONS.filter((m) => m.provider);

test("there is at least one provider, and the allow-list names only real ones", () => {
	assert.ok(providers.length >= 2, "HeyGen and Higgsfield declare a provider");
	for (const id of TRAINING_ALLOWED) assert.ok(providers.some((m) => m.id === id), `${id} is not a provider`);
});

test("every provider declares its key, its scope and its output policy", () => {
	for (const m of providers) {
		const p = m.provider;
		assert.ok(p, m.id);
		assert.equal(p.credentialScope, "user", `${m.id}: a key belongs to the account it was typed into`);

		assert.ok(Array.isArray(p.credentialFields) && p.credentialFields.length >= 1, `${m.id}: at least one credential field`);
		const keys = new Set<string>();
		for (const f of p.credentialFields) {
			assert.match(f.key, /^[A-Za-z][A-Za-z0-9_]*$/, `${m.id}: field key ${f.key}`);
			assert.ok(!keys.has(f.key), `${m.id}: field ${f.key} listed twice`);
			keys.add(f.key);
			assert.ok(f.label.trim(), `${m.id}.${f.key}: a label`);
			assert.equal(typeof f.secret, "boolean", `${m.id}.${f.key}: secret`);
		}
		assert.ok(p.credentialFields.some((f) => f.secret), `${m.id}: at least one field is a secret`);

		assert.ok(p.outputPolicy, `${m.id}: outputPolicy`);
		assert.equal(typeof p.outputPolicy.trainingExcluded, "boolean", `${m.id}: trainingExcluded`);
		assert.equal(typeof p.outputPolicy.aiDisclosure, "boolean", `${m.id}: aiDisclosure`);
		assert.ok(p.outputPolicy.reason.trim(), `${m.id}: the policy says why`);
		if (!TRAINING_ALLOWED.includes(m.id)) {
			assert.equal(p.outputPolicy.trainingExcluded, true, `${m.id}: output is training-excluded unless this test's allow-list names it`);
		}

		assert.ok(p.capabilities.length >= 1, `${m.id}: at least one capability`);
		for (const c of p.capabilities) assert.ok((PROVIDER_CAPABILITIES as readonly string[]).includes(c), `${m.id}: capability ${c}`);
		assert.match(p.keysUrl, /^https:\/\//, `${m.id}: keysUrl`);
		if (p.signupUrl !== undefined) assert.match(p.signupUrl, /^https:\/\//, `${m.id}: signupUrl`);
		// A referral link is always shown with its note, so the flag needs the link.
		if (p.referral) assert.ok(p.signupUrl, `${m.id}: referral without signupUrl`);
		const kinds = new Set<string>();
		for (const b of p.browse) {
			assert.ok(!kinds.has(b.kind), `${m.id}: browse kind ${b.kind} listed twice`);
			kinds.add(b.kind);
		}
	}
});

test("every provider has an adapter in the registry, and the registry lists nothing else", () => {
	for (const m of providers) {
		const adapter = generatorProvider(m.id);
		assert.ok(adapter, `${m.id}: no adapter in lib/generators/registry.ts`);
		assert.equal(adapter.id, m.id);
		for (const fn of ["verify", "browse", "resolveImport", "models", "validate", "submit", "poll"] as const) {
			assert.equal(typeof adapter[fn], "function", `${m.id}.${fn}`);
		}
	}
	assert.deepEqual(listedProviders().map((p) => p.id).sort(), providers.map((m) => m.id).sort());
	for (const p of listedProviders()) assert.equal(p.descriptor, INTEGRATIONS.find((m) => m.id === p.id)?.provider);
	assert.equal(generatorProvider("comfy"), null, "our own engines are not providers");
});

test("AI_PROVIDERS narrows what this install offers", () => {
	const first = providers[0].id;
	process.env.AI_PROVIDERS = first;
	try {
		assert.deepEqual(listedProviders().map((p) => p.id), [first]);
		assert.ok(generatorProvider(first));
		for (const m of providers.slice(1)) assert.equal(generatorProvider(m.id), null);
	} finally {
		delete process.env.AI_PROVIDERS;
	}
});
