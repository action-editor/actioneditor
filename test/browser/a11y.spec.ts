import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Accessibility floor for the editor chrome, in light and dark: axe-core
 * against WCAG 2.2 A/AA with the app's own stylesheet, so colour contrast is
 * measured on the real theme tokens.
 *
 * A baseline scan of actioneditor.com/guest on 2026-12-01 found unnamed rail
 * buttons, muted text and green buttons under 4.5:1, and view toggles under
 * 24 px. This keeps them from coming back. Only critical and serious findings
 * fail; moderate ones (landmarks, heading order) are printed.
 *
 * Automated checks find a minority of WCAG problems. Keyboard use and screen
 * readers still need a person.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const PARTS = [
	"toolbar",
	"pipeline-rail",
	"inspector",
	"timeline",
	"account-panel",
	"work-bar",
	"settings-plugins",
	"settings-plugins-elsewhere",
	"settings-keys",
	"own-ai-keys",
	"own-models",
	"clip-settings",
	"workflows-card",
	"paid-runs",
];

/** What GET /api/keys answers for an admin inside HighLevel. */
const KEYS = {
	accountAi: {
		configured: true,
		providers: [
			{ id: "anthropic", label: "Claude", keyUrl: "https://example.com", connected: true, hint: "aaaa", status: "ok", lastError: null },
			{ id: "openai", label: "OpenAI", keyUrl: "https://example.com", connected: true, hint: "bbbb", status: "refused", lastError: "Test refusal" },
			{ id: "gemini", label: "Gemini", keyUrl: "https://example.com", connected: false, hint: null, status: null, lastError: null },
		],
		uses: { director: { provider: "anthropic", model: "claude-test-model" } },
	},
	accountCompute: [{ provider: "huggingface", method: "key", hint: "…dddd", account: { name: "acme" }, status: "ok", lastError: null }],
	accountService: [{ provider: "apify", connection: "", isDefault: false, hint: "…eeee", account: { label: "acme-data" }, status: "ok", lastError: null }],
	sharedWithMe: [{ id: "share-in", provider: "heygen", sharedBy: "Omar Diaz", inUse: true, bucket: false, space: false }, { id: "share-hf", provider: "huggingface", sharedBy: "Omar Diaz", inUse: false, bucket: true, space: true }],
	highLevel: {
		backends: [
			{ scope: "location", provider: "huggingface", keyId: "a1b2c3d4e5", keyName: "Client A", accountName: "acme", hint: "…cccc", status: "ok", message: null, details: { space: "acme/test" }, linked: null, usage: null, updatedAt: "" },
		],
		canEditLocation: true,
		canEditCompany: true,
		hasAgency: true,
		remote: null,
	},
};

/** What GET /api/highlevel-workflows/settings answers for an agency's admin: paid runs on, and a charge that has not gone through. */
const WORKFLOWS = {
	configured: true,
	pauses: true,
	triggers: [{ key: "video_ready", name: "Video ready for review", workflows: 1 }],
	actions: [{ key: "render_template", name: "Render a template", runsThisMonth: 3 }],
	runsThisMonth: 3,
	limits: [{ scope: "company", userId: null, userEmail: null, monthlyRuns: 500 }],
	canEditLocation: true,
	canEditCompany: true,
	hasAgency: true,
	recentRuns: [
		{ id: "r1", kind: "action", key: "render_template", status: "done", error: null, createdAt: "2026-12-29T10:00:00.000Z", paid: true },
		{ id: "r2", kind: "action", key: "narrate", status: "limit", error: "Test limit", createdAt: "2026-12-29T09:00:00.000Z" },
	],
	backends: [
		{ scope: "location", provider: "huggingface", keyId: null, keyName: null, accountName: "acme", hint: "…cccc", status: "ok", message: null, details: { space: "acme/worker" }, updatedAt: "" },
		{ scope: "company", provider: "clore", keyId: null, keyName: null, accountName: null, hint: "…dddd", status: "needs_reconnect", message: "Test refusal", details: { keep: "0", max: "2", note: "Test note" }, updatedAt: "" },
	],
	payer: { effective: "agency", location: null, company: null },
	runPrice: { micros: 10_000, month: { runs: 12, micros: 120_000 } },
	paid: {
		on: true,
		agencyOn: true,
		here: null,
		pricesUrl: `${HARNESS_ORIGIN}/ext/workflow-prices`,
		offers: { machine: true, ai: true, kinds: ["writing", "render", "voice"], both: ["write_social_copy"], own: ["generate_clip_ideas"] },
		money: { capMicros: 50_000_000, spentMicros: 12_340_000, owedMicros: 1_500_000, prices: { render: 100_000, copyMachine: 60_000, copyAi: 40_000, clipsMachine: 100_000, translateMachine: 20_000 }, aiSteps: ["copy"] },
	},
};

/** What Hugging Face answers about a pasted model page: its facts, and its files. */
const MODEL_PAGE = { cardData: { license: "cc-by-nc-4.0" }, gguf: { total: 1_700_000_000, architecture: "llama", context_length: 4096, chat_template: "{{ messages }}" } };
const MODEL_FILES = [
	{ type: "file", path: "Small-Q4_K_M.gguf", size: 1_100_000_000 },
	{ type: "file", path: "Small-Q8_0.gguf", size: 1_800_000_000 },
];

let bundle: SpecBundle;
let css: string;

/** The app's stylesheet, compiled with Tailwind's PostCSS plugin. */
async function appCss(): Promise<string> {
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	const out = await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from });
	return out.css;
}

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "a11y-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		// Vite's build values, which the /admin pages read as they load.
		define: { "import.meta.env": "{}" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("a11y"),
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

for (const theme of ["light", "dark"] as const) {
	test(`editor chrome has no critical or serious axe findings (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 1400 });
		await gotoHarness(page);
		// Whatever the parts ask the server for answers empty, so nothing waits.
		await page.route(`${HARNESS_ORIGIN}/api/**`, (route) =>
			route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
		);
		// Settings → AI Keys reads each working key's models; registered after the catch-all, so it answers first.
		await page.route(`${HARNESS_ORIGIN}/api/user/ai-keys/models**`, (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ models: [{ id: "claude-test-model", label: "Claude Test" }, { id: "claude-test-small", label: "Claude Test Small" }] }),
			}),
		);
		// Settings → Keys: a working key of the account's, a refused one, and a location's named key.
		await page.route(`${HARNESS_ORIGIN}/api/keys**`, (route) =>
			route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(KEYS) }),
		);
		// Who the account shares its Claude key with.
		await page.route(`${HARNESS_ORIGIN}/api/keys/shares**`, (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ shares: [{ id: "share-out", user_id: "u2", user_name: "Dana Lee", user_email: "dana@example.com", in_use: true, share_bucket: false, share_space: false, uses: 14, created_at: "" }] }),
			}),
		);
		await page.route(`${HARNESS_ORIGIN}/api/highlevel-workflows/settings**`, (route) =>
			route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(WORKFLOWS) }),
		);
		await page.route("https://huggingface.co/api/models/example/Small-GGUF**", (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				headers: { "access-control-allow-origin": "*" },
				body: JSON.stringify(route.request().url().includes("/tree/") ? MODEL_FILES : MODEL_PAGE),
			}),
		);
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await expect.poll(() => page.evaluate(() => typeof window.__a11y?.mount)).toBe("function");

		const { failed } = await page.evaluate((t) => window.__a11y.mount(t), theme);
		expect(failed, "every part renders").toEqual({});
		for (const name of PARTS) {
			await expect(page.locator(`[data-a11y-part='${name}']`), `${name} is on the page`).toHaveCount(1);
		}
		await expect(page.locator("[data-account-panel='guest']")).toBeVisible({ timeout: 5_000 });
		await expect(page.getByRole("gridcell")).toHaveCount(11);
		// Settings → Plugins: the plugins listed, the running one with its command, its log and a permission to take back.
		await expect(page.locator("[data-plugin]")).toHaveCount(3);
		// A tool server: its address, a tool with its switch, and one it listed that cannot be switched on.
		await expect(page.locator("[data-plugin='toolserver.u1abcdef.example'] [data-plugin-server-address]")).toHaveText("https://mcp.example.com/mcp");
		await expect(page.getByRole("switch", { name: "Let the AI use search_docs from Example tools" })).toBeVisible();
		await expect(page.getByRole("switch", { name: "by_reference from Example tools cannot be switched on" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Add tool server…" })).toBeVisible();
		await expect(page.locator("[data-plugin='com.example.webhook'][data-plugin-state='running']")).toHaveCount(1);
		await expect(page.getByRole("button", { name: "Run Send the last export" })).toBeVisible();
		await expect(page.getByRole("log", { name: "Log of Webhook Export" })).toBeVisible();
		await expect(page.getByRole("switch", { name: "Switch Hello on" })).toBeVisible();
		await expect(page.locator("[data-plugins-elsewhere]")).toBeVisible();
		// Keys: every saved key is a row, a named one by its name with its own buttons, and the one form that adds a key.
		const keys = page.locator("[data-a11y-part='settings-keys']");
		await expect(keys.locator("[data-key-row='account-ai:me:anthropic']")).toHaveCount(1);
		await expect(keys.locator("[data-key-row='account-ai:me:openai']")).toContainText("Test refusal");
		const named = keys.locator("[data-key-row='workflow:location:huggingface:a1b2c3d4e5']");
		await expect(named).toContainText("Client A");
		// By keyboard: the account panel's backdrop covers this harness page.
		await named.getByRole("button", { name: "Rename" }).press("Enter");
		await expect(named.locator("form input")).toHaveValue("Client A");
		await expect(keys.locator("[data-keys-add]")).toHaveCount(1);
		// Apify: its row can be shared, and the form links to a key and, marked as an affiliate link, to an account.
		await expect(keys.locator("[data-key-row='account-service:me:apify']")).toContainText("acme-data");
		await expect(keys.locator("[data-key-row='account-service:me:apify'] [data-key-share='apify']")).toHaveCount(1);
		await keys.locator("[data-keys-add] select:has(option[value='apify'])").selectOption("apify");
		await expect(keys.locator("[data-keys-add]").getByRole("link", { name: "Sign up at Apify (affiliate link)" })).toHaveAttribute("href", "https://www.apify.com?fpr=actioneditor");
		await expect(keys.locator("[data-keys-add]").getByRole("link", { name: "Get a key from Apify" })).toHaveCount(1);
		// Research runs on the server: the form says a key kept only in this browser is not used by it.
		const keepIt = keys.locator("[data-keys-add] select:has(option[value='both'])");
		await keepIt.selectOption("browser");
		await expect(keys.locator("[data-keys-add]")).toContainText("they need the key kept on your account");
		await keepIt.selectOption("site");
		// A key of one's own, shared; and one another person shared.
		await keys.locator("[data-key-share='anthropic'] button").press("Enter");
		await expect(keys.locator("[data-key-share='anthropic'] [data-key-share-person]")).toContainText("used 14 times in the last 30 days");
		await keys.locator("[data-key-share='huggingface'] button").press("Enter");
		await expect(keys.getByRole("checkbox", { name: "Also share my bucket" })).toHaveCount(1);
		await expect(keys.locator("[data-shared-key='huggingface']")).toContainText("saved in Omar Diaz's bucket");
		await expect(keys.locator("[data-shared-key='heygen']")).toContainText("Shared by Omar Diaz");
		// A Space comes with a warning first: nothing is chosen until it is accepted.
		await expect(keys.getByRole("checkbox", { name: "Also share my Space" })).toHaveCount(1);
		await keys.locator("[data-shared-key='huggingface']").getByRole("button", { name: "Use this key" }).press("Enter");
		await expect(keys.locator("[data-space-warning]")).toContainText("Omar Diaz could open, change or export any project in your account");
		// Which model does which work, from the keys above.
		const ownKeys = page.locator("[data-a11y-part='own-ai-keys']");
		// Keys kept on this device: a locked vault, and the choice its key answers here.
		const onDevice = ownKeys.locator("[data-own-ai-keys-place='device']");
		await expect(onDevice.locator("[data-device-vault='locked']")).toHaveCount(1);
		await expect(ownKeys.locator("[data-own-key-use='clipping'][data-own-key-use-place='device']")).toHaveCount(1);
		await expect(ownKeys.locator("#own-ai-key-use-director option", { hasText: "Claude Test Small" })).toHaveCount(1);
		// Models of one's own: a tested one with its jobs, one whose file has to be chosen again, and what a pasted page has.
		const ownModels = page.locator("[data-a11y-part='own-models']");
		const tested = ownModels.getByTestId("own-model-own-a11ytested");
		await expect(tested.getByRole("checkbox")).toHaveCount(4);
		await expect(tested).toContainText("Took small talk for a good moment");
		await expect(tested).toContainText("A request to the AI Director takes about");
		await expect(ownModels.getByTestId("own-model-own-a11yfile").getByRole("button", { name: "Choose the file again" })).toBeVisible();
		await expect(ownModels.getByTestId("own-model-own-a11yfile")).toContainText("No license stated");
		await ownModels.getByRole("textbox").fill("https://huggingface.co/example/Small-GGUF");
		await ownModels.getByRole("textbox").press("Enter");
		const found = ownModels.getByTestId("own-model-found");
		await expect(found).toContainText("cc-by-nc-4.0");
		await expect(ownModels.getByText("You are responsible for following this model’s license.")).toHaveCount(3);
		await expect(found.getByRole("combobox").getByRole("option")).toHaveCount(2);
		await expect(found.getByRole("listitem").first()).toBeVisible();
		// A countdown's settings: every field named, and the see-through background's opacity slider.
		const clipSettings = page.locator("[data-a11y-part='clip-settings']");
		await expect(clipSettings.getByRole("spinbutton", { name: "Seconds" })).toBeVisible();
		await expect(clipSettings.getByRole("slider", { name: "Background opacity" })).toHaveValue("60");
		// The Workflows card inside HighLevel: both switches of paid runs and the monthly limit by their names, and the amounts.
		const workflows = page.locator("[data-a11y-part='workflows-card']");
		await expect(workflows.getByRole("spinbutton", { name: "Monthly limit in US dollars" })).toHaveValue("50");
		await expect(workflows).toContainText("$12.34");
		await expect(workflows).toContainText("12 workflow runs, $0.12.");
		await expect(workflows.getByRole("link", { name: "See the prices" })).toBeVisible();
		// Paid workflow runs: what is missing, and each run's button named by what it does.
		const paidRuns = page.locator("[data-a11y-part='paid-runs']");
		await expect(paidRuns.getByTestId("paid-missing").getByRole("listitem")).toHaveCount(1);
		await expect(paidRuns.getByRole("checkbox", { name: /Offer paid workflow runs on this site/ })).toBeChecked();
		await expect(paidRuns.getByRole("group", { name: "Also sold over x402" }).getByRole("checkbox")).toBeChecked();
		// The paid steps, and apart from them the workflow runs charged for themselves (each table with its row of headings).
		await expect(paidRuns.getByRole("table", { name: "Paid runs", exact: true }).getByRole("row")).toHaveCount(6);
		await expect(paidRuns.getByRole("table", { name: "Workflow runs themselves", exact: true }).getByRole("row")).toHaveCount(3);
		await expect(paidRuns.getByRole("button", { name: "Start runs over x402 again" })).toBeVisible();
		await expect(paidRuns.getByRole("button", { name: /^It was (not )?paid/ })).toHaveCount(2);
		// Contrast measured mid-fade is a blend of two colours: wait for the panels to settle.
		await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"), null, {
			timeout: 10_000,
		});

		const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
		const shot = test.info().outputPath(`a11y-${theme}.png`);
		await page.screenshot({ path: shot, fullPage: true });
		await test.info().attach(`a11y-${theme}`, { path: shot, contentType: "image/png" });
		const report = (impacts: string[]) =>
			results.violations
				.filter((v) => impacts.includes(v.impact ?? ""))
				.map(
					(v) =>
						`[${v.impact}] ${v.id}: ${v.help}\n${v.nodes
							.slice(0, 5)
							.map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").slice(1, 2).join("").trim() ?? ""}`)
							.join("\n")}`,
				);

		const minor = report(["moderate", "minor"]);
		if (minor.length) console.log(`a11y (${theme}) moderate/minor:\n${minor.join("\n")}`);
		expect(report(["critical", "serious"]), `critical/serious axe findings in ${theme}`).toEqual([]);
	});
}
