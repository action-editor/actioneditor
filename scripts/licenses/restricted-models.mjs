// The restricted-model list (third-party/restricted-models.json) as a matcher.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "third-party", "restricted-models.json");
const rules = JSON.parse(readFileSync(file, "utf8")).patterns.map((p) => ({ re: new RegExp(p.pattern, "i"), reason: p.reason }));

/** The reason a Hugging Face-style path (<owner>/<repo>/...) must not be hosted, or null. */
export function restrictedReason(hfPath) {
	const key = String(hfPath).replace(/^\/+/, "");
	return rules.find((r) => r.re.test(key))?.reason ?? null;
}
