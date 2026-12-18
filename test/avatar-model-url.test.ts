import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	avatarProxyHostAllowed,
	needsAvatarProxy,
	resolveModelUrl,
} from "../lib/avatar/model-url";

// A made-up project, configured the way an install configures its own.
process.env.PUBLIC_SUPABASE_URL = "https://storage.install.test";
delete process.env.SUPABASE_URL;
delete process.env.PUBLIC_SUPABASE_ANON_KEY;
const fleetGlb =
	"https://storage.install.test/storage/v1/object/public/post-media/fleet/x/job.glb";
const rpm =
	"https://models.readyplayer.me/64bfa15f0e72c63d7c3934a6.glb";

test("fleet GLBs load directly — proxying them 403'd the object preview", () => {
	assert.equal(needsAvatarProxy(fleetGlb), false);
	assert.equal(resolveModelUrl(fleetGlb), fleetGlb);
	assert.equal(avatarProxyHostAllowed("storage.install.test"), true);
});

test("the proxy takes this install's storage, not any Supabase project", () => {
	assert.equal(avatarProxyHostAllowed("someoneelse.supabase.co"), false);
	assert.equal(avatarProxyHostAllowed("x.supabase.in"), false);
	assert.equal(avatarProxyHostAllowed("files.leadconnectorhq.com"), true);
	const route = readFileSync(join(process.cwd(), "app/api/avatar-proxy/route.ts"), "utf8");
	assert.match(route, /readAllowedUrlBytes\(parsed\.toString\(\), proxyable,/, "each redirect is checked against the allowlist");
	assert.match(route, /"Content-Type": "model\/gltf-binary"/, "never the upstream's type");
	assert.match(route, /"X-Content-Type-Options": "nosniff"/);
});

test("Ready Player Me still goes through the CORS proxy", () => {
	assert.equal(needsAvatarProxy(rpm), true);
	assert.equal(
		resolveModelUrl(rpm),
		`/api/avatar-proxy?url=${encodeURIComponent(rpm)}`,
	);
	assert.equal(avatarProxyHostAllowed("models.readyplayer.me"), true);
});

test("relative, blob, and data URLs are left alone", () => {
	assert.equal(resolveModelUrl("/models/a.glb"), "/models/a.glb");
	assert.equal(resolveModelUrl("blob:https://app/1"), "blob:https://app/1");
	assert.equal(needsAvatarProxy("/models/a.glb"), false);
});

test("unknown hosts are not proxied (they used to 403 on the RPM allowlist)", () => {
	assert.equal(needsAvatarProxy("https://cdn.example/a.glb"), false);
	assert.equal(resolveModelUrl("https://cdn.example/a.glb"), "https://cdn.example/a.glb");
	assert.equal(avatarProxyHostAllowed("cdn.example"), false);
});

test("avatar-proxy and loaders share the host policy", () => {
	const route = readFileSync(join(process.cwd(), "app/api/avatar-proxy/route.ts"), "utf8");
	assert.match(route, /avatarProxyHostAllowed/);
	const character = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/editor/preview/character-instance.ts"),
		"utf8",
	);
	assert.match(character, /import \{ resolveModelUrl \} from "@\/lib\/avatar\/model-url"/);
	assert.doesNotMatch(
		character,
		/\/api\/avatar-proxy\?url=\$\{encodeURIComponent/,
		"character-instance must not proxy every https URL",
	);
	const overlay = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/editor/preview/avatar-layer-renderer.ts"),
		"utf8",
	);
	assert.match(overlay, /resolveModelUrl/);
	assert.doesNotMatch(
		overlay,
		/\/api\/avatar-proxy\?url=\$\{encodeURIComponent/,
		"overlay avatar loader must not proxy every https URL",
	);
});
