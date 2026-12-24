#!/usr/bin/env node
/**
 * Bundles the agent bridge into one file with nothing to install beside it:
 * bridge/dist/action-editor-bridge.mjs. Run from anywhere: `node bridge/build.mjs`.
 * esbuild and the MCP SDK come from the repository's own node_modules.
 *
 * A release: put the new version in package.json, src/main.ts (VERSION) and
 * server.json (twice), run this, then `npm publish --access public` in this
 * folder. server.json is the package's record in the MCP Registry
 * (registry.modelcontextprotocol.io), which checks that its name is the
 * `mcpName` of the version on npm: publish to npm first, then run the
 * workflow "Publish to the MCP Registry" by hand
 * (.github/workflows/publish-mcp.yml), which signs in as this repository.
 */
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(here, "dist", "action-editor-bridge.mjs");

const result = await build({
	metafile: true,
	entryPoints: [path.join(here, "src", "main.ts")],
	outfile,
	bundle: true,
	platform: "node",
	target: "node20",
	format: "esm",
	banner: {
		// A bundled dependency that calls require() still finds it in an ES module.
		js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
	},
	legalComments: "none",
	logLevel: "info",
});
chmodSync(outfile, 0o755);

// The libraries inside the one file each ask that their copyright and licence
// text travel with any copy. They ship beside it, one section per library.
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
	const at = input.lastIndexOf("node_modules/");
	if (at === -1) continue;
	const rest = input.slice(at + "node_modules/".length).split("/");
	const name = rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
	const dir = path.resolve(process.cwd(), input.slice(0, at + "node_modules/".length), name);
	if (!existsSync(path.join(dir, "package.json"))) continue;
	const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
	const file = readdirSync(dir).find((f) => /^(licen[sc]e|copying)(\.|$)/i.test(f));
	packages.set(`${pkg.name}@${pkg.version}`, {
		license: typeof pkg.license === "string" ? pkg.license : "see text",
		text: file ? readFileSync(path.join(dir, file), "utf8").trim() : "(This package ships no licence file; its package.json names the licence above.)",
	});
}
const notices = [...packages.entries()]
	.sort(([a], [b]) => a.localeCompare(b))
	.map(([id, p]) => `${"=".repeat(78)}\n${id}  (${p.license})\n${"=".repeat(78)}\n\n${p.text}\n`)
	.join("\n");
writeFileSync(
	path.join(here, "THIRD-PARTY-LICENSES.txt"),
	`dist/action-editor-bridge.mjs contains these libraries. Each is used under its own licence, given in full below.\n\n${notices}`,
);
console.log(`third-party notices: ${[...packages.keys()].sort().join(", ")}`);
