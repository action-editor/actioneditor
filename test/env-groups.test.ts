import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyEnvDefaults, publicEnvAtBuild } from "../lib/env/defaults";
import { envGroups, expandEnvGroups, groupNameFor } from "../lib/env/groups";
import { publicEnvScript, publicEnvSnapshot } from "../lib/env/public-env";

assert.equal(groupNameFor("google-drive"), "GOOGLE_DRIVE");

// The real groups: manifests plus core's own.
const real = envGroups();
assert.ok(real.get("PAYPAL")?.has("PAYPAL_CLIENT_SECRET"));
assert.ok(real.get("PAYPAL")?.has("PUBLIC_PAYPAL_CLIENT_ID"));
assert.ok(real.get("HIGHLEVEL")?.has("GHL_CLIENT_SECRET"), "core names merge into the manifest's group");
assert.ok(real.get("HIGHLEVEL")?.has("HIGHLEVEL_SIGNUP_URL"));
assert.ok(real.get("FLEET")?.has("WORKER_TOKEN_SECRET"));
for (const [group, names] of real) {
	assert.ok(!names.has("GHL_SHARED_SECRET"), `${group} must not set the session secret`);
	assert.ok(![...names].some((n) => /SUPABASE/.test(n)), `${group} must not set a database key`);
}

const groups = new Map([
	["PAYPAL", new Set(["PAYPAL_CLIENT_SECRET", "PAYPAL_ENV", "PUBLIC_PAYPAL_CLIENT_ID"])],
	["FLEET", new Set(["CLORE_API_KEY"])],
]);

// Expands allowed names; ignores the rest; reports bad JSON.
{
	const env: Record<string, string | undefined> = {
		PAYPAL: JSON.stringify({ PAYPAL_CLIENT_SECRET: "s", PAYPAL_ENV: "live", SUPABASE_SERVICE_ROLE_KEY: "x" }),
		FLEET: "{not json",
	};
	const mine = new Map<string, string>();
	const report = expandEnvGroups(env, groups, mine);
	assert.equal(env.PAYPAL_CLIENT_SECRET, "s");
	assert.equal(env.PAYPAL_ENV, "live");
	assert.equal(env.SUPABASE_SERVICE_ROLE_KEY, undefined);
	assert.deepEqual(report.ignored, { PAYPAL: ["SUPABASE_SERVICE_ROLE_KEY"] });
	assert.deepEqual(report.invalid, ["FLEET"]);

	// Repeating is harmless; a changed value refreshes; a removed one goes.
	expandEnvGroups(env, groups, mine);
	assert.equal(env.PAYPAL_CLIENT_SECRET, "s");
	env.PAYPAL = JSON.stringify({ PAYPAL_CLIENT_SECRET: "s2" });
	expandEnvGroups(env, groups, mine);
	assert.equal(env.PAYPAL_CLIENT_SECRET, "s2");
	assert.equal(env.PAYPAL_ENV, undefined);
}

// A variable set on its own wins over the group.
{
	const env: Record<string, string | undefined> = {
		PAYPAL_ENV: "sandbox",
		PAYPAL: JSON.stringify({ PAYPAL_ENV: "live" }),
	};
	const mine = new Map<string, string>();
	expandEnvGroups(env, groups, mine);
	assert.equal(env.PAYPAL_ENV, "sandbox");
	expandEnvGroups(env, groups, mine);
	assert.equal(env.PAYPAL_ENV, "sandbox");
}

// Defaults fill only what is empty.
{
	const env: Record<string, string | undefined> = { A: "own", B: "" };
	assert.deepEqual(applyEnvDefaults(env, { A: "d", B: "d", C: "d" }), ["B", "C"]);
	assert.deepEqual(env, { A: "own", B: "d", C: "d" });
}

// What a build writes into the browser's code is what the server fills in as it starts: a plain `pnpm build` shows what
// the Docker image does (the link for an AI app on this computer).
{
	const env = { SECRET: "x", PUBLIC_APP_URL: "https://a.example", PUBLIC_AGENT_BRIDGE: "" };
	const built = publicEnvAtBuild(env);
	assert.deepEqual(built, { PUBLIC_APP_URL: "https://a.example", PUBLIC_AGENT_BRIDGE: "1", PUBLIC_AGENT_BRIDGE_PACKAGE: "action-editor-mcp", PUBLIC_APP_NAME: "Action Editor" });
	const server: Record<string, string | undefined> = { ...env };
	applyEnvDefaults(server);
	assert.deepEqual(built, publicEnvSnapshot(server));
	assert.equal(publicEnvAtBuild({ PUBLIC_AGENT_BRIDGE: "0" }).PUBLIC_AGENT_BRIDGE, "0", "the install's own value stays");
	assert.match(readFileSync("vite.config.mts", "utf8"), /const builtPublic = publicEnvAtBuild\(process\.env\);/);
}

// Only public names reach the page, and a value cannot close the script tag.
{
	const snap = publicEnvSnapshot({ SECRET: "x", PUBLIC_B: "2", PUBLIC_A: "</script><b>" });
	assert.deepEqual(Object.keys(snap), ["PUBLIC_A", "PUBLIC_B"]);
	const script = publicEnvScript(snap);
	assert.ok(!script.includes("</script>"));
	const g: Record<string, unknown> = {};
	new Function("globalThis", script)(g);
	assert.deepEqual(g.__AE_PUBLIC_ENV__, snap);
}

console.log("env-groups: ok");
