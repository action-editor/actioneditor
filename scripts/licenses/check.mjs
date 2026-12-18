#!/usr/bin/env node
/**
 * License gate, run in CI and before a push to main.
 *
 * 1. Every production npm package (scripts/licenses/lib.mjs) has a license in
 *    third-party/policy.json `allowed`, or an exception naming the package
 *    and its exact license string, with a reason.
 * 2. No pnpm patch touches an MPL-2.0 package (allowed only unmodified).
 * 3. Every file git tracks under public/ is covered by an entry in
 *    third-party/assets.json, every entry has a source and a license, and a
 *    license outside `allowed` carries an `exception` with the reason.
 *
 *   node scripts/licenses/check.mjs            all checks
 *   node scripts/licenses/check.mjs --assets   3 only (needs no node_modules)
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { globToRegExp, productionClosure, readJson, root, spdxAllowed, trackedFiles } from "./lib.mjs";

const policy = readJson(path.join(root, "third-party", "policy.json"));
const allowed = new Set(policy.allowed);
const errors = [];

if (!process.argv.includes("--assets")) {
	const closure = productionClosure();
	for (const p of closure) {
		if (spdxAllowed(p.license, allowed)) continue;
		const ex = policy.exceptions[p.name];
		if (ex && ex.license === p.license && ex.reason) continue;
		errors.push(
			ex
				? `${p.id}: license is now "${p.license}", but the exception in third-party/policy.json was granted for "${ex.license}". Review it again.`
				: `${p.id}: license "${p.license}" is not in third-party/policy.json "allowed". Replace the package, or add an exception with the reason.`,
		);
	}
	const patched = Object.keys(readJson(path.join(root, "package.json")).pnpm?.patchedDependencies ?? {});
	for (const spec of patched) {
		const name = spec.replace(/@[^@/]+$/, "");
		const hit = closure.find((p) => p.name === name);
		if (hit && policy.copyleftFileLevel.some((id) => hit.license.includes(id))) {
			errors.push(`${spec}: patched, but its license (${hit.license}) is allowed only for unmodified use. Publish the change upstream or drop the patch.`);
		}
	}
	console.log(`npm: ${closure.length} production packages checked.`);
}

const { assets } = readJson(path.join(root, "third-party", "assets.json"));
const seen = new Set();
for (const a of assets) {
	const label = a.id ?? a.name ?? "(entry without id)";
	if (!a.id || seen.has(a.id)) errors.push(`assets.json: ${label}: every entry needs a unique "id".`);
	seen.add(a.id);
	for (const field of ["name", "source", "license"]) {
		if (typeof a[field] !== "string" || !a[field].trim()) errors.push(`assets.json: ${label}: missing "${field}".`);
	}
	if (!Array.isArray(a.files)) errors.push(`assets.json: ${label}: "files" must be a list (empty for items with no file in this repository).`);
	if (a.owner !== "project" && a.license && !spdxAllowed(a.license, allowed) && !a.exception) {
		errors.push(`assets.json: ${label}: license "${a.license}" is not in third-party/policy.json "allowed"; add an "exception" with the reason, or replace the asset.`);
	}
	for (const f of a.licenseFiles ?? []) {
		if (!existsSync(path.join(root, "third-party", "licenses", f))) errors.push(`assets.json: ${label}: license file third-party/licenses/${f} does not exist.`);
	}
}
const matchers = assets.flatMap((a) => (a.files ?? []).map((g) => ({ id: a.id, re: globToRegExp(g) })));
const publicFiles = await trackedFiles("public");
for (const file of publicFiles) {
	if (!matchers.some((m) => m.re.test(file))) {
		errors.push(`${file}: not listed in third-party/assets.json. Add it to an entry with its source URL and license (or to a project-owned entry if it is our own work).`);
	}
}
console.log(`assets: ${assets.length} entries, ${publicFiles.length} files under public/ checked.`);

if (errors.length) {
	console.error(`\n${errors.length} license problem(s):\n${errors.map((e) => `- ${e}`).join("\n")}`);
	process.exit(1);
}
console.log("License checks passed.");
