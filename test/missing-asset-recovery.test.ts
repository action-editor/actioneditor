import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MISSING_ASSET_SCRIPT, PAGE_STARTED_GLOBAL } from "../lib/util/missing-asset-recovery";

// What the script does is proven in a browser: test/browser/missing-asset-recovery.spec.ts.

test("the script parses, fits inside a script tag and waits for the page's own mark", () => {
	assert.doesNotThrow(() => new Function(MISSING_ASSET_SCRIPT));
	assert.doesNotMatch(MISSING_ASSET_SCRIPT, /<\/script|<!--/i);
	assert.ok(MISSING_ASSET_SCRIPT.includes(PAGE_STARTED_GLOBAL));
});

test("both root documents run it first, before anything that loads a file", () => {
	const root = readFileSync("src/routes/__root.tsx", "utf8");
	const heads = root.split("<head>").slice(1).map((part) => part.slice(0, part.indexOf("</head>")));
	assert.equal(heads.length, 2);
	for (const head of heads) {
		const at = head.indexOf("<AssetRecovery nonce={nonce} />");
		assert.ok(at >= 0);
		for (const later of ["<PublicEnvScript />", "<HeadContent />"]) {
			if (head.includes(later)) assert.ok(at < head.indexOf(later), later);
		}
	}
	const component = readFileSync("components/asset-recovery.tsx", "utf8");
	assert.match(component, /useEffect\(\(\) => \{\s*\(window as [^;]*\)\[PAGE_STARTED_GLOBAL\] = true/);
});
