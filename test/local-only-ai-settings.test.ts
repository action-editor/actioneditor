/**
 * The device-side settings that pointed at cloud vendors are gone rather than
 * merely hidden: no default provider or model in the settings store, no service
 * registry, no generic key panel, no proxy from the browser to a vendor through
 * our server. This asserts they stay gone, because the failure mode is quiet: a
 * leftover `defaultLlmProvider` read compiles fine against a `string` and only
 * misbehaves at runtime.
 *
 * Cloud models are back in one way only: a person's own Claude, OpenAI or
 * Gemini key (`lib/llm/own-keys/`, Settings → AI Keys,
 * `editor/settings/OwnAiKeysPanel.tsx`). It is kept encrypted on the account and
 * used by the server, or kept in this browser's vault behind a master password
 * and used by the tab (`lib/llm/own-keys/device.ts`). The settings store holds
 * neither the key nor a list of services: test/device-ai-keys.test.ts covers
 * the device side.
 *
 * These are source assertions — the store is a Zustand module that pulls in the
 * browser LLM engine, which does not import under Node.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const store = read("packages/actioneditor-editor/stores/settings-store.ts");
const general = read("packages/actioneditor-editor/editor/settings/GeneralPanel.tsx");

// ─── The settings themselves are gone ────────────────────────────────────────

for (const symbol of [
	"defaultLlmProvider",
	"defaultLlmModel",
	"LlmProvider",
	"LLM_MODEL_REGISTRY",
	"DEFAULT_LLM_MODELS",
	"LlmModelOption",
	"defaultAggregator",
	"AggregatorProvider",
]) {
	assert.ok(
		!store.includes(symbol),
		`settings-store still declares ${symbol}; the cloud LLM setting is back`,
	);
}

// The old registry of services that took a pasted key, and the list of which
// ones had one, went with the generic key panel. A key is one of three
// providers' now and never passes through this store.
for (const symbol of ["SERVICE_REGISTRY", "ServiceConfig", "configuredServices", "ConfiguredService"]) {
	assert.ok(!store.includes(symbol), `settings-store still declares ${symbol}`);
}
for (const vendor of ["elevenlabs", "openai", "anthropic", "kie-ai"]) {
	assert.ok(!store.includes(`id: "${vendor}"`), `settings-store still offers ${vendor}`);
}
assert.doesNotMatch(store, /secure-storage|getSecret|saveSecret/, "the settings store reaches into the key vault");

// ─── The UI section is gone, not just unmounted ──────────────────────────────

assert.ok(
	!general.includes("Default AI Providers"),
	"the Default AI Providers section is still rendered",
);
for (const symbol of [
	"LLM_MODEL_REGISTRY",
	"defaultLlmProvider",
	"SERVICE_REGISTRY",
]) {
	assert.ok(!general.includes(symbol), `GeneralPanel still reads ${symbol}`);
}

// ─── The generic key panel is gone; the vault holds the three providers' keys ─

// The old panel listed whatever the registry named and let a key be revealed.
// Its job is done by Settings → AI Keys, which also removes what the old panel
// left in the vault (keys for a retired service).
assert.ok(
	!existsSync(join(ROOT, "packages/actioneditor-editor/editor/settings/ApiKeysPanel.tsx")),
	"the generic device key panel is back",
);
const ownKeys = read("packages/actioneditor-editor/editor/settings/OwnAiKeysPanel.tsx");
assert.ok(ownKeys.includes("otherDeviceSecrets()"), "an older key left in the vault can no longer be seen");
assert.ok(ownKeys.includes("removeOtherDeviceSecret("), "an older key left in the vault can no longer be removed");

// ─── Nothing can be proxied to a cloud AI vendor any more ────────────────────

// The proxy existed only for ElevenLabs. Re-adding it is the cheap way to
// smuggle a cloud dependency back in, so its absence is the assertion. A key
// kept on the device goes from the tab straight to its provider, not through us.
assert.ok(
	!existsSync(join(ROOT, "packages/actioneditor-editor/services/api-proxy.ts")),
	"api-proxy.ts is back; the browser proxies nothing to a vendor through our server",
);

console.log("local-only-ai-settings: all assertions passed");
