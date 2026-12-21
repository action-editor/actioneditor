import assert from "node:assert/strict";
import { envGroups, expandEnvGroups } from "../lib/env/groups";
import {
	filledNames,
	groupSecretValue,
	INSTALL_KEYS_PREFIX,
	INSTALL_KEYS_SECRET,
	type InstallKeyVault,
	maskedGroupPreview,
	maskSecret,
	parseInstallKeys,
	readInstallKeys,
	readSetupToken,
	SETUP_TOKEN_SECRET,
	withInstallKey,
	writeInstallKeys,
	writeSetupToken,
} from "../lib/setup/key-vault";
import { setupKeySections } from "../lib/setup/keys";

// Values: set, trimmed, removed when empty.
let values = withInstallKey({}, "PAYPAL_CLIENT_SECRET", "  sec-123456  ");
values = withInstallKey(values, "PUBLIC_PAYPAL_CLIENT_ID", "client-id");
values = withInstallKey(values, "PAYPAL_ENV", "live");
assert.deepEqual(values, { PAYPAL_CLIENT_SECRET: "sec-123456", PUBLIC_PAYPAL_CLIENT_ID: "client-id", PAYPAL_ENV: "live" });
assert.deepEqual(withInstallKey(values, "PAYPAL_ENV", "  "), { PAYPAL_CLIENT_SECRET: "sec-123456", PUBLIC_PAYPAL_CLIENT_ID: "client-id" });

// The group's value: listed order, only filled names, one line.
const names = ["PUBLIC_PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PAYPAL_WEBHOOK_ID", "PAYPAL_ENV"];
assert.deepEqual(filledNames(names, values), ["PUBLIC_PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PAYPAL_ENV"]);
const value = groupSecretValue(names, values);
assert.equal(value, '{"PUBLIC_PAYPAL_CLIENT_ID":"client-id","PAYPAL_CLIENT_SECRET":"sec-123456","PAYPAL_ENV":"live"}');
assert.equal(groupSecretValue(names, {}), null);
assert.ok(!value?.includes("\n"));

// Characters JSON must escape survive the round trip through the server's expansion.
const tricky = withInstallKey({}, "PAYPAL_CLIENT_SECRET", 'a"b\\c\nd');
const env: Record<string, string | undefined> = { PAYPAL: groupSecretValue(["PAYPAL_CLIENT_SECRET"], tricky) ?? "" };
const report = expandEnvGroups(env, new Map([["PAYPAL", new Set(["PAYPAL_CLIENT_SECRET"])]]), new Map());
assert.deepEqual(report.invalid, []);
assert.equal(env.PAYPAL_CLIENT_SECRET, 'a"b\\c\nd');

// The preview hides secrets, shows the rest.
assert.equal(maskSecret("abc"), "••••");
assert.equal(maskSecret("sec-123456"), "••••3456");
assert.equal(
	maskedGroupPreview(names, values, (n) => n !== "PUBLIC_PAYPAL_CLIENT_ID" && n !== "PAYPAL_ENV"),
	'{"PUBLIC_PAYPAL_CLIENT_ID":"client-id","PAYPAL_CLIENT_SECRET":"••••3456","PAYPAL_ENV":"live"}',
);

// Every key /admin lists under a group is a name that group may set, so a copied group is never partly ignored.
const groups = envGroups();
for (const section of setupKeySections()) {
	if (!section.group) continue;
	const allowed = groups.get(section.group);
	assert.ok(allowed, `${section.group} is a group the server expands`);
	for (const key of section.keys) assert.ok(allowed.has(key.name), `${section.group} may set ${key.name}`);
	// A full copy of the section expands to every one of its names.
	const all: Record<string, string> = {};
	for (const key of section.keys) all[key.name] = `v-${key.name}`;
	const e: Record<string, string | undefined> = { [section.group]: groupSecretValue(section.keys.map((k) => k.name), all) ?? "" };
	const r = expandEnvGroups(e, new Map([[section.group, allowed]]), new Map());
	assert.deepEqual(r.ignored, {}, `${section.group}: nothing ignored`);
	for (const key of section.keys) assert.equal(e[key.name], `v-${key.name}`);
}

// The stored record: junk dropped; an empty set removes it.
assert.deepEqual(parseInstallKeys('{"A":"1","B":2,"C":""}'), { A: "1" });
assert.deepEqual(parseInstallKeys("[1]"), {});
assert.deepEqual(parseInstallKeys("not json"), {});

const store = new Map<string, string>();
const vault: InstallKeyVault = {
	getSecret: async (id) => store.get(id) ?? null,
	saveSecret: async (id, _label, v) => void store.set(id, v),
	deleteSecret: async (id) => void store.delete(id),
};
await writeInstallKeys(vault, values);
assert.deepEqual(await readInstallKeys(vault), values);
await writeInstallKeys(vault, {});
assert.equal(store.has(INSTALL_KEYS_SECRET), false);

// The setup token has its own record: the /admin sign-in sees it while the vault is locked.
assert.ok(SETUP_TOKEN_SECRET.startsWith(INSTALL_KEYS_PREFIX), "the editor never lists it as a left-over key");
store.clear();
await writeSetupToken(vault, "  tok-1 ");
assert.equal(await readSetupToken(vault), "tok-1");
assert.deepEqual(await readInstallKeys(vault), { SETUP_TOKEN: "tok-1" });
// Saving other keys, from a tab that never saw the token or saw an older one, leaves it alone.
await writeInstallKeys(vault, { A: "1" });
await writeInstallKeys(vault, { A: "1", SETUP_TOKEN: "older" });
assert.equal(await readSetupToken(vault), "tok-1");
assert.equal(store.get(INSTALL_KEYS_SECRET), '{"A":"1"}');
await writeSetupToken(vault, "");
assert.equal(store.has(SETUP_TOKEN_SECRET), false);
// A token typed on Keys before it had its own record moves there on the first read; a newer one wins.
store.set(INSTALL_KEYS_SECRET, '{"A":"1","SETUP_TOKEN":"typed"}');
assert.deepEqual(await readInstallKeys(vault), { SETUP_TOKEN: "typed", A: "1" });
assert.equal(store.get(SETUP_TOKEN_SECRET), "typed");
assert.equal(store.get(INSTALL_KEYS_SECRET), '{"A":"1"}');
store.set(INSTALL_KEYS_SECRET, '{"SETUP_TOKEN":"typed-old"}');
assert.deepEqual(await readInstallKeys(vault), { SETUP_TOKEN: "typed" });
assert.equal(store.has(INSTALL_KEYS_SECRET), false);

console.log("install-key-vault: ok");
