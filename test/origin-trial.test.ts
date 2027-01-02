/**
 * What Chrome is still trying out, switched on for a site's visitors by the token its owner pastes into /admin → Site
 * (lib/site/origin-trial.ts): kept only whole, told by what it is for, and sent with the app's pages alone.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { aboutOriginTrialToken } from "../lib/site/origin-trial";
import { parseSiteSetting, SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { proxy } from "../proxy";

const ENDS = Date.parse("2027-05-24T12:00:00Z") / 1000;

/** A token as Chrome's trials page makes one, but for the signature, which only Chrome checks. */
function token(says: Record<string, unknown> = {}): string {
	const json = Buffer.from(JSON.stringify({ origin: "https://www.example.com:443", feature: "WebMCP", expiry: ENDS, ...says }));
	const length = Buffer.alloc(4);
	length.writeUInt32BE(json.length);
	return Buffer.concat([Buffer.from([2]), Buffer.alloc(64, 0xfb), length, json]).toString("base64");
}
const WEB_MCP = token();

test("only whole tokens are kept, each once", () => {
	assert.deepEqual(SITE_SETTING_DEFAULTS.originTrialTokens, []);
	assert.deepEqual(parseSiteSetting("originTrialTokens", []), []);
	const other = token({ feature: "Another" });
	assert.deepEqual(parseSiteSetting("originTrialTokens", [WEB_MCP, other, WEB_MCP]), [WEB_MCP, other]);
	for (const wrong of [WEB_MCP, null, [42], [""], ["WebMCP"], [WEB_MCP.slice(0, -8)], [`${WEB_MCP}\r\nSet-Cookie: a=b`], [`${WEB_MCP.slice(0, 80)}\n${WEB_MCP.slice(80)}`], [`${WEB_MCP} `], [token({ expiry: "soon" })], Array(11).fill(WEB_MCP)]) {
		assert.equal(parseSiteSetting("originTrialTokens", wrong), undefined, JSON.stringify(wrong));
	}
});

test("the owner is told what a token is for, until when, and when Chrome will not take it", () => {
	const about = (one: string, address: string, now = "2027-01-01T00:00:00Z") => aboutOriginTrialToken(one, [address], Date.parse(now));
	assert.deepEqual(about(WEB_MCP, "https://www.example.com"), { works: true, text: "WebMCP on www.example.com, until May 24, 2027." });
	assert.deepEqual(about(WEB_MCP, "https://example.com"), {
		works: false,
		text: "WebMCP on www.example.com, until May 24, 2027. Chrome does not take it here: this site's address is https://example.com.",
	});
	assert.deepEqual(about(WEB_MCP, "https://www.example.com", "2027-05-25T00:00:00Z"), { works: false, text: "WebMCP on www.example.com ended on May 24, 2027. Renew it where you registered." });
	assert.match(about(WEB_MCP.slice(0, 120), "https://www.example.com").text, /^.{24}… is not a whole token\. Copy all of it\.$/);
	const wide = token({ origin: "https://example.com:443", isSubdomain: true });
	assert.equal(about(wide, "https://www.example.com").text, "WebMCP on example.com and its subdomains, until May 24, 2027.");
	assert.deepEqual(["https://example.com", "https://notexample.com", "http://www.example.com"].map((address) => about(wide, address).works), [true, false, false]);
	// The admin page may be open at another address than the site's own.
	assert.equal(aboutOriginTrialToken(WEB_MCP, ["https://old.example", "https://www.example.com"], 0).works, true);
});

test("the app's pages carry the tokens, and nothing else does", async () => {
	const sent = async (path: string) =>
		(await proxy(new AppRequest(`https://www.example.com${path}`, { headers: { host: "www.example.com", "sec-fetch-dest": "document" } }))).headers.get("Origin-Trial");
	try {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
		assert.equal(await sent("/guest"), null, "a site without a token");
		const second = token({ feature: "Another" });
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, originTrialTokens: [WEB_MCP, second] });
		for (const path of ["/guest", "/app/media/editor/abc", "/login"]) assert.equal(await sent(path), `${WEB_MCP}, ${second}`, path);
		for (const path of ["/oauth/consent", "/host/link", "/licenses", "/cfs-web/worker.js", "/api/health"]) assert.equal(await sent(path), null, path);
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	}
});
