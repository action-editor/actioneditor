import assert from "node:assert/strict";
import { aiStudioProjectUrl, newSetupToken, parseAiStudioProjectUrl } from "../lib/setup/ai-studio-link";

const p = parseAiStudioProjectUrl("https://app.gohighlevel.com/v2/location/AbC123xyz9/vibe/projects/1796501244392781055?view=more&more=github");
assert.deepEqual(p, { location: "AbC123xyz9", project: "1796501244392781055" });
assert.equal(
	aiStudioProjectUrl(p as NonNullable<typeof p>),
	"https://app.gohighlevel.com/v2/location/AbC123xyz9/vibe/projects/1796501244392781055?view=more&more=secrets",
);
assert.equal(parseAiStudioProjectUrl("https://app.gohighlevel.com/vibe/projects/123"), null, "no location: no link");
assert.equal(parseAiStudioProjectUrl("https://example.com/"), null);

const t = newSetupToken();
assert.match(t, /^[0-9a-f]{64}$/);
assert.notEqual(t, newSetupToken(), "two tokens differ");
assert.equal(newSetupToken((b) => b.fill(1)), "01".repeat(32));
console.log("setup-ai-studio-link: ok");
