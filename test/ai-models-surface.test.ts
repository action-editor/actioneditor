/**
 * Per-task local model choices were writable from two places and readable from
 * neither.
 *
 * `SettingsTab` has always included "ai-models", but SettingsDialog listed only
 * General/API Keys/Experience, so the tab existed as a type and could be opened
 * by `openSettings("ai-models")` into an empty panel. The controls lived in a
 * separate toolbar dialog.
 *
 * `hydrateTaskPreferences` was declared on the store and called by nothing, so
 * the backend row — the one `ai_set_model_for_task` writes — was write-only:
 * an agent's choice never reached the engine that reads the store.
 *
 * And both MCP tools required a deviceId that only the browser knows, which no
 * tool returned.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { aiModelTools } from "../lib/mcp/tools/ai-models";
import { TASK_CATEGORIES } from "../lib/llm/backends/task-model-registry";

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const dialog = read("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx");
const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
const store = read("packages/actioneditor-editor/stores/settings-store.ts");
const editor = read("packages/actioneditor-editor/editor/EditorInterface.tsx");
const relay = read("lib/mcp/relay.ts");

// ─── The tab is mounted ──────────────────────────────────────────────────────

assert.ok(
	dialog.includes(`id: "ai-models"`),
	"SettingsDialog must offer the ai-models tab",
);
assert.ok(
	/id: "ai-models",[^\n]*render: \(\) => <AiModelsSettings \/>/.test(dialog),
	"the ai-models tab must render the model controls, not an empty panel",
);

// Rendered inside SettingsDialog's own Dialog, so the controls cannot bring a
// second Dialog with them.
assert.ok(
	panel.includes("export const AiModelsSettings"),
	"the controls must be extractable from the toolbar dialog",
);
const settingsBody = panel.slice(panel.indexOf("export const AiModelsSettings"));
assert.ok(
	!settingsBody.includes("<Dialog"),
	"AiModelsSettings must not nest a dialog",
);
assert.ok(
	settingsBody.includes("TASK_CATEGORIES.map"),
	"AiModelsSettings must render a card per task category",
);

// Settings is the only AI Models surface. The toolbar does not open a second one.
assert.ok(
	dialog.includes("ai-models-panel"),
	"the settings AI Models tab is the tour target",
);
assert.ok(
	dialog.includes(`settingsTab === "ai-models"`),
	"the tour attribute belongs on the AI Models tab",
);
const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
assert.equal(toolbar.includes("toolbar-ai-models"), false);
assert.equal(toolbar.includes("AiModelsPanel"), false);

// ─── Backend preferences are actually read ───────────────────────────────────

assert.ok(
	store.includes("export function hydrateTaskPreferences"),
	"the store must expose a backend hydrate",
);
assert.ok(
	store.includes("/api/user/device-ai-preferences?deviceId="),
	"hydrate must GET the per-device row",
);
assert.ok(
	editor.includes("useHydrateAiPreferences()"),
	"the editor must hydrate preferences on mount",
);
assert.ok(
	settingsBody.includes("hydrateTaskPreferences({ force: true })"),
	"opening the panel must re-read, so a mid-session MCP write is visible",
);

// An empty response means "no row yet"; applying it would wipe local choices.
assert.ok(
	store.includes("Object.keys(prefs).length === 0"),
	"an empty backend row must not reset preferences to defaults",
);

// Hydrating fires the persist subscriber, which would PATCH back over a
// concurrent agent write.
assert.ok(
	store.includes("if (hydrating) return;"),
	"the backend sync must be suppressed while hydrating",
);

// ─── deviceId is inferable ───────────────────────────────────────────────────

assert.ok(
	relay.includes("export async function getActiveDeviceForUser"),
	"the relay must be able to name the caller's device",
);

for (const name of ["ai_get_model_preferences", "ai_set_model_for_task"]) {
	const tool = aiModelTools.find((t) => t.name === name);
	assert.ok(tool, `${name} must exist`);
	const schema = tool!.inputSchema as {
		required?: string[];
		properties?: Record<string, unknown>;
	};
	assert.ok(
		!(schema.required ?? []).includes("deviceId"),
		`${name} must not require a deviceId the caller cannot know`,
	);
	assert.ok(
		schema.properties?.deviceId,
		`${name} must still accept an explicit deviceId`,
	);
	// Echoed back so the agent can report which device it changed.
	const out = tool!.outputSchema as { required?: string[] } | undefined;
	assert.ok(
		(out?.required ?? []).includes("deviceId"),
		`${name} must return the device it resolved`,
	);
}

// Generate settings (pipeline drawer) used to keep the picker in local state
// and then call ensureModelForTask("clipping"), which reads the store — so
// changing the dropdown never changed the model that loaded.
const clipIdeas = read(
	"app/(workspace)/workspace/media/components/clip-ideas-panel.tsx",
);
assert.ok(
	clipIdeas.includes('setTaskModelPreference("clipping"'),
	"the Generate settings picker must write the clipping task preference",
);
assert.ok(
	clipIdeas.includes("applyClippingModel(selectedBackend, selectedModelId)"),
	"Load Model must persist the picker choice before ensureModelForTask",
);

// The category enum has to match the registry, or a valid choice is rejected
// before it reaches the compatibility check.
const setTool = aiModelTools.find((t) => t.name === "ai_set_model_for_task")!;
const categoryEnum = (
	setTool.inputSchema as unknown as {
		properties: { category: { enum: string[] } };
	}
).properties.category.enum;
assert.deepEqual(
	[...categoryEnum].sort(),
	TASK_CATEGORIES.map((c) => c.id).sort(),
	"the tool's category enum drifted from TASK_CATEGORIES",
);

console.log("ai-models-surface: all assertions passed");
