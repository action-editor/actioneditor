/**
 * The desktop app's links in from outside and the addresses it trusts: the
 * account's job link stays on the chosen site, an install link is asked about
 * before anything downloads, "Set up ComfyUI" runs only in a folder the person
 * picked, the artifact's helper is checked before it runs, and the agent
 * bridge answers only the site it opened.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { linkAddressOk, linkBelongsToSite } from "../lib/desktop/account-link";
import { parsePluginLink, pluginInstallLink, pluginLinkConfirmText } from "../lib/desktop/plugin-link";

const read = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, "..", file), "utf8");

test("the account's job link belongs to the chosen site and no other", () => {
	assert.equal(linkBelongsToSite("https://www.actioneditor.com", "https://www.actioneditor.com"), true);
	assert.equal(linkBelongsToSite("https://www.actioneditor.com/", "https://www.actioneditor.com"), true);
	assert.equal(linkBelongsToSite("http://localhost:3000", "http://localhost:3000"), true);
	// Another site, the same host under another name or port, a path, plain http elsewhere.
	assert.equal(linkBelongsToSite("https://evil.example", "https://www.actioneditor.com"), false);
	assert.equal(linkBelongsToSite("https://actioneditor.com", "https://www.actioneditor.com"), false);
	assert.equal(linkBelongsToSite("https://www.actioneditor.com:8443", "https://www.actioneditor.com"), false);
	assert.equal(linkBelongsToSite("https://www.actioneditor.com/x", "https://www.actioneditor.com"), false);
	assert.equal(linkBelongsToSite("http://studio.example", "http://studio.example"), false);
	assert.equal(linkBelongsToSite("not a url", "https://www.actioneditor.com"), false);
	assert.equal(linkAddressOk("https://me@www.actioneditor.com/"), false);
	assert.equal(linkAddressOk("http://127.0.0.1:3000/"), true);
	assert.equal(linkAddressOk("http://192.168.1.4/"), false);

	const fleet = read("desktop/src/comfy-fleet.ts");
	// Saved as the chosen site's origin, whatever the page named; checked on every read (each poll does one).
	assert.match(fleet, /const appBaseUrl = liveOrigin\(\);/);
	assert.match(fleet, /if \(!linkBelongsToSite\(link\.appBaseUrl, liveOrigin\(\)\)\) \{[\s\S]*?forgetLink\(\);/);
	assert.match(fleet, /async function tick\(\): Promise<void> \{\n\tconst link = readLink\(\);/);
	// Switching site drops the link file and its token before the restart.
	const site = read("desktop/src/site.ts");
	assert.match(site, /const ACCOUNT_LINK_FILE = "local-ai-account\.json";/);
	assert.match(site, /fs\.rmSync\(path\.join\(app\.getPath\("userData"\), ACCOUNT_LINK_FILE\), \{ force: true \}\);[\s\S]*app\.relaunch/);
	assert.match(fleet, /"local-ai-account\.json"/, "site.ts and comfy-fleet.ts name the same file");
});

test("an install link is https only, and the app asks before it downloads anything", () => {
	assert.equal(parsePluginLink("actioneditor://plugin/install?url=http%3A%2F%2Fx.example%2Fa.aeplugin"), null);
	const link = parsePluginLink(pluginInstallLink({ url: "https://cdn.example.org/p/thing.aeplugin" }));
	assert.ok(link);
	const text = pluginLinkConfirmText(link);
	assert.match(text.message, /cdn\.example\.org/);
	assert.match(text.detail, /does not name its checksum/);
	assert.deepEqual(text.buttons, ["Cancel", "Download"]);
	const fromDirectory = parsePluginLink(
		pluginInstallLink({ url: "https://studio.example/api/site/plugins/com.x.y/download", sha256: "a".repeat(64), site: "https://studio.example" }),
	);
	assert.ok(fromDirectory);
	assert.match(pluginLinkConfirmText(fromDirectory).detail, /plugin directory of studio\.example/);

	const plugins = read("desktop/src/plugins.ts");
	// The question comes first, answered "Download" (button 1); Cancel is the default.
	assert.match(plugins, /if \(link\) \{[\s\S]*?yes = await confirmLink\(link\);[\s\S]*?if \(!yes\) \{[\s\S]*?return;\n\t\t\}\n\t\}\n[\s\S]*?addPackageLink\(link\)/);
	assert.match(plugins, /defaultId: 0, cancelId: 0 \};[\s\S]*?return answer\.response === 1;/);
	assert.match(plugins, /if \(askingAboutLink\) \{/, "a page cannot pile questions up");
});

test("every actioneditor:// link the app answers: Google sign-in (bound to the app's own verifier) and a plugin install (asked first)", () => {
	const main = read("desktop/src/main.ts");
	assert.match(main, /function openAppLink\(url: string\): void \{\n\tif \(!finishGoogleSignIn\(url, mainWindow\)\) openPluginLink\(url\);\n\}/);
	const signIn = read("desktop/src/google-sign-in.ts");
	assert.match(signIn, /if \(!code \|\| !waiting \|\| Date\.now\(\) - waiting\.at > DESKTOP_SIGN_IN_TTL_MS\)/, "a link the app did not ask for is ignored");
	assert.match(signIn, /new URLSearchParams\(\{ code, verifier: waiting\.verifier/);
});

test("Set up ComfyUI runs only in the app's own folder or one picked in its dialog", () => {
	const comfy = read("desktop/src/comfy.ts");
	assert.match(comfy, /if \(folder\) pickedFolders\.add\(path\.resolve\(folder\)\);/);
	assert.match(comfy, /if \(!setupFolderAllowed\(folder\)\) \{[\s\S]*?return \{ ok: false as const/);
	assert.match(comfy, /return pickedFolders\.has\(target\) \|\| own\.some/);
});

test("the artifact's helper is checked against this build's hash before it is written out and run", () => {
	const bridge = read("desktop/src/artifact/page-bridge.ts");
	const check = bridge.indexOf("if (got !== SIDECAR_SHA256) throw");
	const write = bridge.indexOf("await desktop.fs.writeFile(scriptPath, script);");
	const spawn = bridge.indexOf("desktop.childProcess.spawn(`${appCopy}/Contents/MacOS/Action Editor`, [scriptPath]");
	assert.ok(check > 0 && write > check && spawn > write);
});

test("the agent bridge's tab line answers the site it opened, on 127.0.0.1 only, with the token", () => {
	const main = read("bridge/src/main.ts");
	// The site `--origin` names, or the project's own when it names none.
	assert.match(main, /const origins = agentPageOrigins\(site\);/);
	assert.match(main, /origins: opts\.origins,/);
	const link = read("lib/agent-bridge/node/http-link.ts");
	assert.match(link, /server\.listen\(port, "127\.0\.0\.1"\);/);
	// The refusal comes before every route.
	assert.ok(link.indexOf("const refusal = refuseBridgeRequest(") < link.indexOf('if (req.method === "GET" && path === "/events")'));
});
