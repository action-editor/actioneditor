import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { TRACK_TYPE_IDS } from "../packages/actioneditor-core/src/types/track-types";

const ROOT = process.cwd();

const TOUR_STEP_DIRS = [
	"packages/actioneditor-editor/tour/tour-hub-steps",
	"packages/actioneditor-editor/editor/tour",
];

const MOUNT_FILES = [
	"packages/actioneditor-editor/editor/EditorTourProvider.tsx",
	"app/(workspace)/workspace/tour-provider.tsx",
	"app/(auth)/connect/[userId]/page.tsx",
	"app/(embeds)/ext/settings/tour-provider.tsx",
];

const SCAN_ROOTS = [
	"packages/actioneditor-editor",
	"app",
	"components",
];

function walkTsFiles(dir: string, out: string[] = []): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (name === "node_modules" || name === ".next" || name === "dist") continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walkTsFiles(full, out);
		else if (/\.(ts|tsx)$/.test(name)) out.push(full);
	}
	return out;
}

function read(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

function extractTourIds(source: string): string[] {
	const ids: string[] = [];
	const re = /createTour\(\s*\{[\s\S]*?\bid:\s*"([^"]+)"/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(source))) ids.push(m[1]);
	return ids;
}

function extractSelectors(source: string): string[] {
	const found: string[] = [];
	const re =
		/(?:target|fallbackTarget|waitFor|waitForRemoval|advanceOn):\s*("([^"]+)"|'([^']+)')/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(source))) {
		const raw = m[2] ?? m[3];
		if (raw && raw !== "null") found.push(raw);
	}
	return found;
}

/** Pull data-tour / id / data-section-id tokens a selector depends on. */
function selectorTokens(selector: string): { kind: string; value: string }[] {
	const tokens: { kind: string; value: string }[] = [];
	for (const m of selector.matchAll(/\[data-tour=['"]([^'"]+)['"]\]/g)) {
		tokens.push({ kind: "data-tour", value: m[1] });
	}
	for (const m of selector.matchAll(/\[data-section-id=['"]([^'"]+)['"]\]/g)) {
		tokens.push({ kind: "data-section-id", value: m[1] });
	}
	for (const m of selector.matchAll(/#([A-Za-z][\w-]*)/g)) {
		tokens.push({ kind: "id", value: m[1] });
	}
	return tokens;
}

function collectRepoAnchors(): {
	dataTour: Set<string>;
	sectionId: Set<string>;
	domId: Set<string>;
} {
	const dataTour = new Set<string>();
	const sectionId = new Set<string>();
	const domId = new Set<string>();
	for (const root of SCAN_ROOTS) {
		for (const file of walkTsFiles(join(ROOT, root))) {
			const src = readFileSync(file, "utf8");
			// Not after "[": that is a selector asking for the anchor, not the anchor.
			for (const m of src.matchAll(/(?<!\[)data-tour=["'`]([^"'`]+)["'`]/g)) {
				if (!m[1].includes("${")) dataTour.add(m[1]);
			}
			// Set from an object ({ "data-tour": "x" }, the toolbar's `tour: "x"`) or a condition.
			for (const m of src.matchAll(/(?:"data-tour"|\btour):\s*"([^"]+)"/g)) dataTour.add(m[1]);
			for (const m of src.matchAll(/data-tour=\{[^}`]*\? "([^"]+)" : "([^"]+)"\}/g)) {
				dataTour.add(m[1]);
				dataTour.add(m[2]);
			}
			for (const m of src.matchAll(/data-tour=\{`([^`$]*)`\}/g)) {
				if (m[1]) dataTour.add(m[1]);
			}
			for (const m of src.matchAll(/(?<!\[)(?:data-section-id|\bsectionId)=["']([^"']+)["']/g)) {
				sectionId.add(m[1]);
			}
			for (const m of src.matchAll(/\bid=["']([^"']+)["']/g)) {
				domId.add(m[1]);
			}
		}
	}
	// Template literals like data-tour={`pipeline-tab-${tab.id}`}
	// The Add Track menu is drawn from the track type table: data-tour={`add-track-${def.id}`}.
	for (const id of TRACK_TYPE_IDS) dataTour.add(`add-track-${id}`);
	domId.add("rail-section-pipelines");
	dataTour.add("pipeline-tab-sources");
	dataTour.add("pipeline-tab-generate");
	dataTour.add("pipeline-tab-publish");
	dataTour.add("project-tab-settings");
	dataTour.add("project-tab-sources");
	dataTour.add("project-tab-pipeline");
	dataTour.add("generate-video-tab-storyline");
	dataTour.add("generate-video-tab-local");
	dataTour.add("mcp-connector-claude");
	dataTour.add("mcp-connector-chatgpt");
	dataTour.add("mcp-connector-gemini");
	dataTour.add("voices-clone");
	return { dataTour, sectionId, domId };
}

test("every createTour id is imported from a mount", () => {
	const ids: string[] = [];
	for (const dir of TOUR_STEP_DIRS) {
		for (const name of readdirSync(join(ROOT, dir))) {
			if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
			ids.push(...extractTourIds(read(join(dir, name))));
		}
	}
	assert.ok(ids.length >= 19, `expected at least 19 tours, got ${ids.length}`);
	const mounts = MOUNT_FILES.map((f) => read(f)).join("\n");
	const missing = ids.filter((id) => {
		const importHint =
			id.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) + "Tour";
		return (
			!mounts.includes(`${id}`) &&
			!mounts.includes(importHint) &&
			!mounts.includes(`${id}Tour`)
		);
	});
	// Stronger: each id must appear as a string or as *Tour import in a mount.
	const reallyMissing = ids.filter((id) => {
		const camel = id.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
		const variants = [
			`${camel}Tour`,
			`${id}Tour`,
			`id: "${id}"`,
			`"${id}"`,
		];
		return !variants.some((v) => mounts.includes(v));
	});
	assert.deepEqual(reallyMissing, [], `unmounted tours: ${reallyMissing.join(", ")}`);
});

test("every tour target / waitFor exists in the repo", () => {
	const anchors = collectRepoAnchors();
	const missing: string[] = [];
	for (const dir of TOUR_STEP_DIRS) {
		for (const name of readdirSync(join(ROOT, dir))) {
			if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
			const rel = join(dir, name);
			const src = read(rel);
			for (const selector of extractSelectors(src)) {
				const tokens = selectorTokens(selector);
				if (tokens.length === 0) {
					missing.push(`${rel}: ${selector} (unparsed)`);
					continue;
				}
				for (const t of tokens) {
					const ok =
						t.kind === "data-tour"
							? anchors.dataTour.has(t.value)
							: t.kind === "data-section-id"
								? anchors.sectionId.has(t.value)
								: anchors.domId.has(t.value);
					if (!ok) missing.push(`${rel}: ${selector} → ${t.kind}=${t.value}`);
				}
			}
		}
	}
	assert.deepEqual(missing, [], missing.join("\n"));
});

test("mount files exist", () => {
	for (const f of MOUNT_FILES) {
		assert.ok(statSync(join(ROOT, f)).isFile(), f);
	}
	void relative;
});

test("a step that moves on when its control is used lets the control be clicked", () => {
	for (const dir of TOUR_STEP_DIRS) {
		for (const name of readdirSync(join(ROOT, dir))) {
			if (!/-steps\.tsx?$/.test(name)) continue;
			for (const step of read(join(dir, name)).split(/^\s*\{\s*$/m)) {
				if (!/\badvanceOn:/.test(step)) continue;
				assert.match(step, /\binteractive: true\b/, `${name}: the highlight blocks the click this step waits for`);
			}
		}
	}
});
