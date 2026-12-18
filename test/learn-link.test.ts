/**
 * Action Editor's training and community on another site: which routes pass through /api/ae, how lists are marked, the
 * `learn` scope, and that a token never makes someone an owner.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	ACTION_EDITOR_SOURCE,
	emptyLearnList,
	isLearnRemote,
	learnApiBase,
	learnListKind,
	learnProxyPath,
	tagLearnList,
	unlockProductParam,
} from "@/lib/learn/types";
import { OAUTH_SCOPES, parseScope } from "@/lib/oauth/scopes";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "@/lib/site/settings";

const ID = "0b9f6c1e-6d2a-4b6e-9a51-3c2f1e0d9a77";
let n = 0;
function test(name: string, fn: () => void) {
	fn();
	n++;
	void name;
}

test("reads pass with their query; writes never carry one", () => {
	assert.equal(learnProxyPath("GET", ["training"], ""), "/api/training");
	assert.equal(learnProxyPath("GET", ["training", "search"], "?q=hooks&course=x"), "/api/training/search?q=hooks&course=x");
	assert.equal(learnProxyPath("GET", ["training", "lessons", ID], ""), `/api/training/lessons/${ID}`);
	assert.equal(learnProxyPath("HEAD", ["training", "media", ID], ""), `/api/training/media/${ID}`);
	assert.equal(learnProxyPath("POST", ["training", "progress"], "?x=1"), "/api/training/progress");
	assert.equal(learnProxyPath("GET", ["community", "boards", ID], "?sort=activity"), `/api/community/boards/${ID}?sort=activity`);
	assert.equal(learnProxyPath("POST", ["community", "threads", ID], ""), `/api/community/threads/${ID}`);
	assert.equal(learnProxyPath("PATCH", ["community", "posts", ID], ""), `/api/community/posts/${ID}`);
	assert.equal(learnProxyPath("DELETE", ["community", "posts", ID], ""), `/api/community/posts/${ID}`);
	assert.equal(learnProxyPath("POST", ["community", "posts", ID, "report"], ""), `/api/community/posts/${ID}/report`);
	assert.equal(learnProxyPath("GET", ["access", "offers"], "?for=course:x"), "/api/access/offers?for=course:x");
});

test("anything else is refused: admin, other methods, odd ids, path tricks", () => {
	assert.equal(learnProxyPath("GET", ["community", "admin"], ""), null);
	assert.equal(learnProxyPath("POST", ["community", "admin"], ""), null);
	assert.equal(learnProxyPath("GET", ["training", "admin"], ""), null);
	assert.equal(learnProxyPath("POST", ["access", "admin"], ""), null);
	assert.equal(learnProxyPath("DELETE", ["training", "lessons", ID], ""), null);
	assert.equal(learnProxyPath("POST", ["training"], ""), null);
	assert.equal(learnProxyPath("GET", ["training", "lessons", "not-an-id"], ""), null);
	assert.equal(learnProxyPath("GET", ["training", "..", "admin"], ""), null);
	assert.equal(learnProxyPath("GET", ["oauth", "token"], ""), null);
	assert.equal(learnProxyPath("GET", ["mcp"], ""), null);
	assert.equal(learnProxyPath("GET", ["training", ""], ""), null);
});

test("lists are marked as Action Editor's, never owned here, and say whether linked", () => {
	assert.equal(learnListKind(["training"]), "courses");
	assert.equal(learnListKind(["community"]), "boards");
	assert.equal(learnListKind(["training", "search"]), null);
	const tagged = tagLearnList({ courses: [{ id: "a" }, null, 3], signedIn: true, owner: true }, "courses", true);
	assert.deepEqual(tagged.courses, [{ id: "a", source: ACTION_EDITOR_SOURCE }]);
	assert.equal(tagged.owner, false);
	assert.equal(tagged.linked, true);
	assert.equal(tagged.signedIn, true);
	assert.deepEqual(tagLearnList(null, "boards", false).boards, []);
	assert.deepEqual(emptyLearnList("boards", "off"), { boards: [], signedIn: false, owner: false, linked: false, off: true });
});

test("the page calls this site's routes or /api/ae", () => {
	assert.equal(learnApiBase(undefined), "/api");
	assert.equal(learnApiBase(ACTION_EDITOR_SOURCE), "/api/ae");
});

test("actioneditor.com does not show its own courses twice", () => {
	assert.equal(isLearnRemote("https://www.actioneditor.com"), true);
	assert.equal(isLearnRemote("https://actioneditor.com"), true);
	assert.equal(isLearnRemote("https://mysite.example"), false);
	assert.equal(isLearnRemote("http://localhost:3000"), false);
	assert.equal(isLearnRemote("not a url"), false);
});

test("only an access product id goes on to checkout", () => {
	assert.equal(unlockProductParam(`access_${ID}`), `access_${ID}`);
	assert.equal(unlockProductParam("prod_STARTER"), null);
	assert.equal(unlockProductParam("access_../x"), null);
	assert.equal(unlockProductParam(null), null);
});

test("the learn scope is granted and named on the consent pages", () => {
	assert.ok((OAUTH_SCOPES as readonly string[]).includes("learn"));
	assert.deepEqual(parseScope("learn"), ["learn"]);
	for (const page of ["src/routes/oauth/consent.tsx"]) {
		assert.match(readFileSync(page, "utf8"), /learn: "scopeLearn"/, page);
	}
});

test("the site switch is on by default and takes booleans only", () => {
	assert.equal(SITE_SETTING_DEFAULTS.actionEditorSource, true);
	assert.equal(parseSiteSetting("actionEditorSource", false), false);
	assert.equal(parseSiteSetting("actionEditorSource", "no"), undefined);
});

test("a token reads as the account but never as an owner", () => {
	for (const f of ["lib/training/store.ts", "lib/community/store.ts"]) {
		const src = readFileSync(f, "utf8");
		assert.match(src, /learnCallerForRequest\(request\)/, f);
		assert.match(src, /if \(caller\.via === "session"\) \{/, f);
	}
	assert.match(readFileSync("lib/learn/viewer.ts", "utf8"), /hasScope\(user, "learn"\)/);
});

test("the proxy refuses writes from other sites and keeps the token on the server", () => {
	const route = readFileSync("app/api/ae/[...path]/route.ts", "utf8");
	assert.match(route, /request\.headers\.get\("origin"\) !== origin/);
	assert.doesNotMatch(route, /access_token/);
});

console.log(`learn-link: ok (${n})`);
