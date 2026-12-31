import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { INTEGRATIONS, isIntegrationEnabled } from "../integrations";
import { schemaHasTable } from "./helpers/schema-sql";

/**
 * Each integration's manifest (integrations/<id>/manifest.ts) is checked against the repository,
 * so it stays an accurate inventory.
 */

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
const envExample = read(".env.example");
const vercel = JSON.parse(read("lib/cron/schedule.json")) as { crons?: { path: string }[] };
const cronPaths = new Set((vercel.crons ?? []).map((c) => c.path.split("?")[0]));

function routeFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(join(root, dir))) {
		const p = `${dir}/${name}`;
		if (statSync(join(root, p)).isDirectory()) out.push(...routeFiles(p));
		else if (name === "route.ts") out.push(p);
	}
	return out;
}

const SEGMENT_CONFIG =
	/^export const (runtime|dynamic|maxDuration|revalidate|preferredRegion|fetchCache|dynamicParams) = ("[^"]*"|\d+|true|false);$/;

test("every folder under integrations/ is in the list, and every manifest has its folder", () => {
	const folders = readdirSync(join(root, "integrations")).filter((n) =>
		statSync(join(root, "integrations", n)).isDirectory(),
	);
	assert.deepEqual([...folders].sort(), INTEGRATIONS.map((m) => m.id).sort());
	for (const m of INTEGRATIONS) {
		for (const file of ["manifest.ts", "index.ts", "README.md"]) {
			assert.ok(existsSync(join(root, "integrations", m.id, file)), `integrations/${m.id}/${file}`);
		}
		// Its reader sets up a site of his own: an address to enter somewhere is that site's, never the project's.
		assert.doesNotMatch(read(`integrations/${m.id}/README.md`), /https:\/\/(www\.)?actioneditor\.com/, `integrations/${m.id}/README.md`);
	}
});

for (const m of INTEGRATIONS) {
	test(`${m.id}: env vars are in .env.example`, () => {
		for (const name of new Set([...m.enabledWhen, ...m.env.map((e) => e.name)])) {
			assert.match(envExample, new RegExp(`^#?\\s*${name}=`, "m"), `${name} in .env.example`);
		}
		for (const name of m.enabledWhen) {
			assert.ok(m.env.some((e) => e.name === name), `${name} (enabledWhen) is listed in env`);
		}
	});

	test(`${m.id}: route files only re-export the integration's handlers`, () => {
		for (const route of m.routes) {
			const dir = `app/api/${route}`;
			assert.ok(existsSync(join(root, dir)), dir);
			for (const file of routeFiles(dir)) {
				const code = read(file)
					.replace(/\/\*[\s\S]*?\*\//g, "")
					.split("\n")
					.map((l) => l.replace(/\/\/.*$/, "").trim())
					.filter(Boolean);
				for (const line of code) {
					const reExport = new RegExp(`^export \\{ [\\w, ]+ \\} from "@/integrations/${m.id}/routes/[\\w/-]+";$`);
					assert.ok(reExport.test(line) || SEGMENT_CONFIG.test(line), `${file}: ${line}`);
				}
				assert.ok(code.some((l) => l.startsWith("export {")), `${file} re-exports a handler`);
			}
		}
	});

	test(`${m.id}: webhooks, crons, tables and tools exist`, () => {
		for (const w of m.webhooks) {
			assert.ok(
				m.routes.some((r) => w.path === `/api/${r}` || w.path.startsWith(`/api/${r}/`)),
				`${w.path} is under a listed route`,
			);
			assert.ok(existsSync(join(root, "app", `${w.path}/route.ts`)), `${w.path} has a route file`);
		}
		for (const c of m.crons) assert.ok(cronPaths.has(c), `${c} in lib/cron/schedule.json`);
		for (const t of m.tables) assert.ok(schemaHasTable(t), `${t} is a table in supabase/schema.sql`);
		for (const t of m.mcpTools) {
			assert.ok(
				readdirSync(join(root, "lib/mcp/tools"), { recursive: true, encoding: "utf8" }).some((f) => f.endsWith(".ts") && read(`lib/mcp/tools/${f}`).includes(`name: "${t}"`)),
				`MCP tool ${t}`,
			);
		}
	});
}

test("an integration is enabled only when every enabledWhen env var is set", () => {
	assert.equal(isIntegrationEnabled("firstpromoter", {}), false);
	assert.equal(isIntegrationEnabled("firstpromoter", { FIRSTPROMOTER_POSTBACK_SECRET: " " }), false);
	assert.equal(isIntegrationEnabled("firstpromoter", { FIRSTPROMOTER_POSTBACK_SECRET: "x" }), true);
	assert.equal(isIntegrationEnabled("nope", { FIRSTPROMOTER_POSTBACK_SECRET: "x" }), false);
});
