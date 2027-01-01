/**
 * Browser bundle entry for the accessibility check (a11y.spec.ts).
 *
 * The guest page needs the app's server, so this mounts the editor chrome it
 * is made of: the top toolbar, the pipeline rail, the inspector with the Media
 * Library, the timeline with clips on it, the guest account panel, the work
 * bar, Settings → Plugins (with a stand-in for the desktop app's bridge, and
 * once as the one line a browser gets) and Settings → AI Keys (a person's own
 * Claude, OpenAI and Gemini keys), the models a person added themselves
 * (Settings → AI Models), a countdown's clip settings (a clip
 * kind's inspector section), the Workflows card of the settings page inside
 * HighLevel, and /admin → Paid workflow runs. Each part
 * mounts on its own behind an error boundary, and the spec fails if one did
 * not render, so a part that stops mounting cannot quietly drop out of the
 * check.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@actioneditor/ui";
import { IntlProvider } from "use-intl";
import { LightScope } from "../../app/(embeds)/ext/light-scope";
import { WorkflowsSection } from "../../app/(embeds)/ext/settings/workflows-section";
import type { PaidAdminView, PaidChargeView } from "../../integrations/highlevel-workflows/paid-admin";
import messages from "../../lib/i18n/messages/en";
import { PaidWorkflows } from "../../src/screens/admin-paid-workflows";
import { GuestWorkBar } from "../../components/guest-editor/guest-work-bar";
import { defaultBrowserAiPreference } from "../../lib/browser-ai/browser-ai-preference";
import { OWN_MODEL_TEST_VERSION, type OwnModel, ownFileUrl, saveOwnModel } from "../../lib/llm/backends/own-models";
import { OwnModels } from "../../packages/actioneditor-editor/components/browser-ai/OwnModels";
import { AccountHub } from "../../packages/actioneditor-editor/editor/AccountHub";
import { KeysPanel } from "../../packages/actioneditor-editor/editor/settings/KeysPanel";
import { OwnAiKeysBody } from "../../packages/actioneditor-editor/editor/settings/OwnAiKeysPanel";
import type { DeviceKeysState, OwnKeysState } from "../../lib/llm/own-keys/uses";
import { InspectorPanel } from "../../packages/actioneditor-editor/editor/InspectorPanel";
import { PluginClipSection } from "../../packages/actioneditor-editor/editor/inspector/PluginClipSection";
import { registerBuiltinClipKinds } from "../../packages/actioneditor-editor/plugins/builtin";
import { countdownClipKind } from "../../packages/actioneditor-editor/plugins/builtin/countdown";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { PipelineSidebar } from "../../packages/actioneditor-editor/editor/PipelineSidebar";
import { PluginsPanel, type PluginsBridge } from "../../packages/actioneditor-editor/editor/settings/PluginsPanel";
import { appendPluginLog, updatePluginStatus } from "../../packages/actioneditor-editor/services/plugins/status";
import { syncToolServers } from "../../packages/actioneditor-editor/services/plugins/tool-servers";
import { useSettingsStore } from "../../packages/actioneditor-editor/stores/settings-store";
import type { DesktopPluginInfo } from "../../lib/desktop/bridge";
import { Timeline } from "../../packages/actioneditor-editor/editor/Timeline";
import { Toolbar } from "../../packages/actioneditor-editor/editor/Toolbar";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useUIStore } from "../../packages/actioneditor-editor/stores/ui-store";
import { seedCaptions, seedMarkersAndKeyframes, seedTimeline } from "./timeline-fixture";

type Theme = "light" | "dark";

/** Parts that threw while rendering, by name, with the error. */
const failed: Record<string, string> = {};

class Part extends React.Component<{ name: string; children: React.ReactNode }, { error: string | null }> {
	state = { error: null as string | null };
	static getDerivedStateFromError(error: unknown) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	componentDidCatch(error: unknown) {
		failed[this.props.name] = error instanceof Error ? error.message : String(error);
	}
	render() {
		if (this.state.error) return null;
		return React.createElement("div", { "data-a11y-part": this.props.name }, this.props.children);
	}
}

const noop = () => {};

/**
 * Plugins as the desktop app would list them: one running, from a file,
 * with every kind of permission and something of everything it can add; one
 * switched off by the app, from a developer's folder, asking for nothing; and
 * a tool server.
 */
const PLUGINS: DesktopPluginInfo[] = [
	{
		id: "com.example.webhook",
		shortId: "webhook",
		name: "Webhook Export",
		version: "1.2.0",
		author: "Example Studio",
		description: "Sends each exported video to an address you choose.",
		source: "package",
		enabled: true,
		permissions: [
			"project.read",
			"project.write",
			"media.read",
			"media.import",
			"export.receive",
			"director.tools",
			"ui.panel",
			"secrets",
			"llm.local",
			"network:hooks.example.com",
			"network:local:8188",
			"network:lan:192.168.1.20:8188",
		],
		// project.write was taken back: it shows as not allowed.
		grants: [
			"project.read",
			"media.read",
			"media.import",
			"export.receive",
			"director.tools",
			"ui.panel",
			"secrets",
			"llm.local",
			"network:hooks.example.com",
			"network:local:8188",
			"network:lan:192.168.1.20:8188",
		],
		lastError: null,
		hasPage: true,
		contributes: {
			commands: [
				{ id: "send", label: "Send the last export" },
				{ id: "setup", label: "Set up the webhook" },
			],
			exportDestinations: [{ id: "hook", label: "My webhook" }],
			panel: { label: "Webhook" },
			mcpServers: [{ url: "https://tools.example.com/mcp" }],
		},
		secrets: [],
	},
	{
		id: "dev.example.hello",
		shortId: "hello",
		name: "Hello",
		version: "0.1.0",
		author: "Me",
		source: "folder",
		enabled: false,
		permissions: [],
		grants: [],
		lastError: "Its files changed since you approved it.",
		hasPage: true,
		contributes: {},
		secrets: [],
	},
	// A tool server added by its address: connected, with a tool folded in, one it listed that is off, and a key.
	{
		id: "toolserver.u1abcdef.example",
		shortId: "example_1abcdef",
		name: "Example tools",
		version: "1.0.0",
		author: "mcp.example.com",
		source: "tool-server",
		enabled: true,
		permissions: ["network:mcp.example.com", "director.tools", "secrets"],
		grants: ["network:mcp.example.com", "director.tools", "secrets"],
		lastError: null,
		hasPage: false,
		contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp", secret: "key" }] },
		secrets: [{ name: "key", label: "Key", sendTo: ["mcp.example.com"], set: true }],
		server: {
			state: "ready",
			error: "The tool server took too long to answer.",
			tools: [
				{ name: "search_docs", description: "Search the documentation for a phrase.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
				{ name: "by_reference", description: "A tool whose arguments point elsewhere.", inputSchema: { type: "object", properties: { item: { $ref: "#/$defs/item" } } } },
			],
			total: 30,
			serverName: "example",
			rev: 1,
		},
	},
];

const pluginsBridge: PluginsBridge = {
	list: async () => PLUGINS,
	add: async () => ({ ok: false, error: "That file is not a plugin." }),
	addFolder: async () => ({ ok: false, error: "", canceled: true }),
	enable: async (id) => ({ ok: true, plugin: PLUGINS.find((p) => p.id === id) ?? PLUGINS[0] }),
	revoke: async (id) => ({ ok: true, plugin: PLUGINS.find((p) => p.id === id) ?? PLUGINS[0] }),
	remove: async () => ({ ok: true }),
	openFolder: async () => ({ ok: true }),
	addServer: async () => ({ ok: false, error: "Plain http is only for a program on this computer or a device on your home network." }),
	icon: async () => null,
	onChanged: () => noop,
};

/** The Developer switch on, and what the broker would say about the running plugin. */
function seedPlugins(): void {
	useSettingsStore.setState({ pluginDeveloperMode: true });
	updatePluginStatus("com.example.webhook", {
		state: "running",
		lastError: "The webhook answered 500.",
		commands: [{ id: "send", label: "Send the last export" }],
	});
	appendPluginLog("com.example.webhook", "info", "started");
	appendPluginLog("com.example.webhook", "warn", "media.list refused: media.read is not granted", { refused: true });
	// What the broker does with the list: the tool server's tools are folded in, with nothing to call.
	void syncToolServers(PLUGINS, null, { registerHandler: noop, unregisterHandler: noop, followSwitches: noop });
}

/**
 * Settings → AI Keys as a signed-in account sees it, in each state a key can be in:
 * one working, one the provider refused, one not connected, and a use given to a key.
 * The models come from the route a11y.spec.ts answers. Under it, the keys kept on this
 * device: a vault with a master password, locked, holding one key.
 */
const OWN_KEYS: OwnKeysState = {
	configured: true,
	providers: [
		{ id: "anthropic", label: "Claude", keyUrl: "https://console.anthropic.com/settings/keys", connected: true, hint: "1a2b", status: "ok", lastError: null },
		{ id: "openai", label: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", connected: true, hint: "9z8y", status: "refused", lastError: "OpenAI did not accept this key." },
		{ id: "gemini", label: "Gemini", keyUrl: "https://aistudio.google.com/app/apikey", connected: false, hint: null, status: "ok", lastError: null },
	],
	uses: {
		director: { provider: "anthropic", model: "claude-test-model" },
		clipping: null,
		contentWriting: { provider: "openai", model: "gpt-test-model" },
		svgGraphics: null,
	},
};

const DEVICE_KEYS: DeviceKeysState = {
	passwordSet: true,
	unlocked: false,
	providers: [
		{ id: "anthropic", label: "Claude", keyUrl: "https://console.anthropic.com/settings/keys", connected: false, hint: null, status: "ok", lastError: null },
		{ id: "openai", label: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", connected: false, hint: null, status: "ok", lastError: null },
		{ id: "gemini", label: "Gemini", keyUrl: "https://aistudio.google.com/app/apikey", connected: true, hint: "7k3m", status: "ok", lastError: null },
	],
	uses: { director: null, clipping: { provider: "gemini", model: "gemini-test-model" }, contentWriting: null, svgGraphics: null },
};

const PAID_CHARGE: PaidChargeView = {
	id: "11111111-1111-4111-8111-111111111111",
	createdAt: "2026-12-29T10:00:00.000Z",
	way: "highlevel",
	payer: null,
	companyId: "co1",
	locationId: "loc1",
	locationName: "North Dental",
	action: "render_template",
	actionName: "Render a template",
	wholeRun: false,
	machine: true,
	ai: false,
	micros: 100_000,
	units: 1,
	feeMicros: 0,
	minuteMicros: null,
	seconds: null,
	status: "charged",
	ran: true,
	error: null,
	chargeId: "ch1",
	jobId: "j1",
	nextTryAt: null,
};

/**
 * /admin → Paid workflow runs: something missing, two machine accounts at one provider and two AI keys, put in an
 * order with limits and one switched off, translations sold over x402 for another price with no payment set up yet
 * (and, which a site has at another time, too many runs that brought nothing in), a charge that can be cancelled, one
 * that can be tried again, an x402 run, one whose payment is not known, and two of workflow runs themselves.
 */
const PAID_ADMIN: PaidAdminView = {
	on: true,
	meter: { id: "meter-1234567", minMicros: 10_000, maxMicros: 100_000 },
	meters: { render: { id: "meter-7654321", minMicros: 10_000, maxMicros: 1_000_000 } },
	prices: { render: { minute: 100_000, least: 50_000, most: 2_000_000 }, copyMachine: 60_000, copyAi: 140_000, clipsMachine: 100_000, translateMachine: 20_000 },
	runMicros: 10_000,
	runMeter: { id: "meter-2222222", minMicros: 10_000, maxMicros: 100_000 },
	aiSteps: ["copy"],
	ways: { x402: { translate: 35_000 } },
	shops: [
		{
			way: "x402",
			ready: false,
			needs: ["EVM_PAYEE_ADDRESS", "CDP_API_KEY_ID", "CDP_API_KEY_SECRET"],
			ordersUrl: "https://harness.test/llms.txt",
			runs: { translate: { micros: 35_000, not: "payment" } },
			feeMicros: 10_000,
			state: { lost: 21, going: 0, paid: 1, closed: true, since: "2026-12-29T10:00:00.000Z", until: "2026-12-30T10:00:00.000Z" },
		},
	],
	unpaidMicros: 5_000_000,
	appId: "app-a11y",
	configured: false,
	pricesUrl: "https://harness.test/ext/workflow-prices",
	house: [
		{ scope: "company", provider: "clore", keyId: null, keyName: null, accountName: null, hint: "…cccc", status: "ok", message: null, details: { keep: "1", max: "2", cap: "40", spendUsd: "3.1", rentError: "No Clore machine fits right now." }, updatedAt: "", linked: null, usage: null },
		{ scope: "company", provider: "huggingface", keyId: null, keyName: null, accountName: "acme", hint: "…dddd", status: "needs_reconnect", message: "Test refusal", details: { space: "acme/worker" }, updatedAt: "", linked: null, usage: null },
		{ scope: "company", provider: "huggingface", keyId: "bbbbbbbbbb", keyName: "Second account", accountName: "zenith", hint: "…eeee", status: "ok", message: null, details: { space: "zenith/worker" }, updatedAt: "", linked: null, usage: null },
		{ scope: "company", provider: "anthropic", keyId: null, keyName: null, accountName: null, hint: "…aaaa", status: "ok", message: null, details: { model: "claude-test-model" }, updatedAt: "", linked: null, usage: null },
		{ scope: "company", provider: "openai", keyId: null, keyName: null, accountName: null, hint: "…ffff", status: "ok", message: null, details: {}, updatedAt: "", linked: null, usage: null },
	],
	accounts: { order: ["huggingface:bbbbbbbbbb", "clore"], jobs: { voice: ["huggingface"] }, rules: { huggingface: { off: true }, anthropic: { ways: ["x402"], runs: 500 } } },
	load: { clore: { open: 2, runs: 14 }, anthropic: { open: 0, runs: 9 } },
	cloreUsdPerDay: 3,
	machinesCapped: false,
	dearestMicros: 200_000,
	missing: ["secret"],
	charges: [
		PAID_CHARGE,
		{ ...PAID_CHARGE, id: "55555555-5555-4555-8555-555555555555", micros: 160_000, minuteMicros: 100_000, seconds: 92.4 },
		{ ...PAID_CHARGE, id: "22222222-2222-4222-8222-222222222222", locationName: null, status: "owed", error: "The wallet is empty.", chargeId: null, nextTryAt: "2026-12-30T10:00:00.000Z" },
		{ ...PAID_CHARGE, id: "33333333-3333-4333-8333-333333333333", way: "x402", payer: "0x3333333333333333333333333333333333333333", companyId: null, locationId: null, locationName: null, action: "translate", actionName: "Translate text", machine: false, ai: true, micros: 80_000, units: 2, feeMicros: 10_000, chargeId: "0xabc", jobId: null },
		{ ...PAID_CHARGE, id: "44444444-4444-4444-8444-444444444444", way: "x402", payer: "0x4444444444444444444444444444444444444444", companyId: null, locationId: null, locationName: null, action: "translate", actionName: "Translate text", machine: false, ai: true, micros: 35_000, status: "sending", error: "The payment service did not say whether the payment was made.", chargeId: null, jobId: null },
		{ ...PAID_CHARGE, id: "66666666-6666-4666-8666-666666666666", action: "workflow_run", actionName: "Workflow run", wholeRun: true, machine: false, micros: 10_000, jobId: null },
		{ ...PAID_CHARGE, id: "77777777-7777-4777-8777-777777777777", action: "workflow_run", actionName: "Workflow run", wholeRun: true, machine: false, micros: 10_000, status: "owed", error: "The wallet is empty.", chargeId: null, jobId: null, nextTryAt: "2026-12-30T10:00:00.000Z" },
	],
};
const nothing = async () => undefined;

/**
 * Settings → AI Models → "Your own models": one that passed its test but for the clips, and one
 * from a file whose copy is gone. What a pasted page has comes from the route a11y.spec.ts answers.
 */
const OWN_MODELS: OwnModel[] = [
	{
		id: "own-a11ytested",
		label: "Example 7B Instruct",
		source: "link",
		url: "https://huggingface.co/example/Example-7B-GGUF/resolve/main/Example-7B-Q4_K_M.gguf",
		pageUrl: "https://huggingface.co/example/Example-7B-GGUF",
		bytes: 4_400_000_000,
		contextMax: 32_768,
		family: "llama",
		billions: 7,
		quant: "Q4_K_M",
		license: "apache-2.0",
		addedAt: 1,
		test: {
			v: OWN_MODEL_TEST_VERSION,
			at: 1,
			jobs: { director: true, clips: false, posts: true, drawing: true },
			why: { clips: "smallTalk" },
			readPerSec: 60,
			writePerSec: 16,
		},
		allow: [],
	},
	{
		id: "own-a11yfile",
		label: "Model from a file",
		source: "file",
		url: ownFileUrl("own-a11yfile", "mine.gguf"),
		pageUrl: null,
		bytes: 2_500_000_000,
		contextMax: null,
		family: "qwen3",
		billions: 4,
		quant: "Q4_K_M",
		license: null,
		addedAt: 2,
		test: null,
		allow: [],
	},
];

function seedOwnModels(): void {
	for (const model of OWN_MODELS) saveOwnModel(model);
	// The boxes that give a model its jobs are off until the page has read its preference.
	useSettingsStore.getState().setBrowserAi(defaultBrowserAiPreference({ isMobile: false, ramBudgetBytes: null }));
}

async function mount(theme: Theme): Promise<{ failed: Record<string, string> }> {
	const html = document.documentElement;
	html.lang = "en";
	html.classList.remove("light", "dark");
	html.classList.add(theme);
	html.style.colorScheme = theme;

	// Clips on three tracks, so the timeline's grid, cells and names are checked too.
	seedTimeline();
	// Markers, and keyframe rows on an opened track, so their buttons are checked as well.
	seedMarkersAndKeyframes();
	// Captions in their lane, which is a grid of its own.
	seedCaptions();
	seedPlugins();
	seedOwnModels();
	// A countdown for the clip settings part, on a row the timeline does not show,
	// so its cell count stays as the spec expects. Its background is see-through,
	// so the opacity slider is drawn too.
	registerBuiltinClipKinds();
	useEngineStore.getState().getGraphicsEngine()?.addPluginClip({
		id: "plugin-a11y-countdown",
		type: "plugin",
		kind: countdownClipKind.kind,
		v: countdownClipKind.version,
		data: countdownClipKind.defaults(),
		trackId: "a11y-offstage",
		startTime: 0,
		duration: 10,
		transform: {
			position: { x: 0.5, y: 0.5 },
			scale: { x: 0.3, y: 0.2 },
			rotation: 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 1,
		},
		keyframes: [],
	});
	useUIStore.getState().setSessionMode("guest");
	useUIStore.getState().setSurface("action-editor");
	(useProjectStore.getState() as { setEditorInitialized?: (v: boolean) => void }).setEditorInitialized?.(true);

	const host = document.createElement("main");
	host.id = "a11y-host";
	document.body.appendChild(host);

	const part = (name: string, el: React.ReactElement) =>
		React.createElement(Part, { key: name, name, children: el } as React.ComponentProps<typeof Part> & { key: string });
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(
				TooltipProvider,
				null,
				React.createElement(
				"div",
				{ className: "openreel-editor bg-background text-text-primary flex flex-col gap-4 p-4" },
				part("toolbar", React.createElement(Toolbar)),
				React.createElement(
					"div",
					{ className: "flex gap-4 h-[640px]" },
					part(
						"pipeline-rail",
						React.createElement(PipelineSidebar, {
							pipelines: [{ id: "p1", name: "Launch week" } as never],
							activePipelineId: null,
							onSelectPipeline: noop,
							onCreatePipeline: noop,
							onImportPipeline: noop,
							livestreams: [{ id: "l1", name: "Lobby loop" } as never],
							activeLivestreamId: null,
							onSelectLivestream: noop,
							onCreateLivestream: noop,
						}),
					),
					part("inspector", React.createElement("div", { className: "w-80 h-full" }, React.createElement(InspectorPanel))),
				),
				part("timeline", React.createElement("div", { className: "h-72" }, React.createElement(Timeline))),
				part("account-panel", React.createElement(AccountHub)),
				part("work-bar", React.createElement(GuestWorkBar)),
				part("settings-plugins", React.createElement("div", { className: "max-w-2xl" }, React.createElement(PluginsPanel, { bridge: pluginsBridge }))),
				part("settings-plugins-elsewhere", React.createElement(PluginsPanel, { bridge: null })),
				part("clip-settings", React.createElement("div", { className: "w-80" }, React.createElement(PluginClipSection, { clipId: "plugin-a11y-countdown" }))),
				part("settings-keys", React.createElement("div", { className: "max-w-2xl" }, React.createElement(KeysPanel, { highLevel: { locationId: "loc1", companyId: "co1", ssoPayload: "test" } }))),
				part("own-ai-keys", React.createElement("div", { className: "max-w-2xl" }, React.createElement(OwnAiKeysBody, { state: OWN_KEYS, device: DEVICE_KEYS }))),
				part("own-models", React.createElement("div", { className: "max-w-2xl" }, React.createElement(OwnModels))),
				// The settings page inside HighLevel is a light page in both themes, as HighLevel is.
				part(
					"workflows-card",
					React.createElement(LightScope, null, React.createElement("div", { className: "max-w-3xl p-5" }, React.createElement(WorkflowsSection, { apiUrl: "/api/highlevel-workflows/settings", ssoPayload: "test" }))),
				),
				part(
					"paid-runs",
					// On the page's own background, not the editor's.
					React.createElement("div", { className: "max-w-3xl text-gray-12 p-5", style: { background: "var(--color-page-background)" } }, React.createElement(PaidWorkflows, { view: PAID_ADMIN, actions: { save: nothing, change: async () => PAID_ADMIN, models: async () => [], reload: async () => PAID_ADMIN } })),
				),
				),
			),
		),
	);
	// The account panel opens on its own once the editor is up.
	await new Promise((r) => setTimeout(r, 1500));
	return { failed: { ...failed } };
}

declare global {
	interface Window {
		__a11y: { mount: typeof mount };
	}
}

window.__a11y = { mount };
