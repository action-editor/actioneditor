// Where a path recorded in scripts/repo-organization/moves.json lives now. Follows chains (a file
// moved in stage 3 and again in stage 5) and folder moves. Used by tests that check paths cited in
// applied migrations, which are never edited.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const moves = JSON.parse(fs.readFileSync(path.join(root, "scripts/repo-organization/moves.json"), "utf8"));
const keys = Object.keys(moves).sort((a, b) => b.length - a.length);

/** @param {string} file repo-relative path @returns {string} */
export function movedPath(file) {
	let p = file;
	for (let hop = 0; hop < 10; hop++) {
		const next = moves[p] ?? (() => {
			const dir = keys.find((from) => p.startsWith(`${from}/`));
			return dir ? moves[dir] + p.slice(dir.length) : null;
		})();
		if (!next || next === p) return p;
		p = next;
	}
	return p;
}
