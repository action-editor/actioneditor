import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Settings → AI accounts in a real browser, with the server faked: a card per
 * provider drawn from its descriptor; a refused key is shown in the vendor's
 * words and what was typed stays; a good key connects, is announced, and does
 * not stay on the page; Replace and Remove (which asks first); a key the vendor
 * stopped accepting says so; a guest gets the sign-up card and asks the server
 * nothing. Then axe (WCAG 2.2 A/AA) on the filled cards in light and dark, with
 * the app's own stylesheet.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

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
		entryPoints: [path.join(import.meta.dirname, "ai-accounts-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("ai-accounts"),
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

type Connection = {
	provider: string;
	hint: string;
	account: { label?: string; balance?: { amount: number; unit: string } } | null;
	status: "ok" | "needs_reconnect";
	lastError: string | null;
	lastVerifiedAt: string | null;
	createdAt: string;
	sharedBy?: string;
};

const policy = { trainingExcluded: true, reason: "terms", aiDisclosure: true };

/** Two providers as the route lists them: one key field, and a key id with a secret. */
const PROVIDERS = [
	{
		id: "heygen",
		label: "HeyGen",
		summary: "Your own HeyGen account, connected with your own key.",
		descriptor: {
			capabilities: ["video.generate", "account.browse"],
			credentialFields: [{ key: "apiKey", label: "API key", secret: true }],
			keysUrl: "https://app.heygen.com/settings?nav=API",
			docsUrl: "https://docs.heygen.com/",
			credentialScope: "user",
			outputPolicy: policy,
			browse: [
				{ kind: "avatars", label: "Avatars", media: "image", importable: false, pickable: true },
				{ kind: "videos", label: "Videos", media: "video", importable: true, pickable: false },
				// A kind no language file knows: the manifest's own English is shown.
				{ kind: "brand_kits", label: "Brand kits", media: "other", importable: false, pickable: false },
			],
		},
	},
	{
		id: "higgsfield",
		label: "Higgsfield",
		summary: "Your own Higgsfield account, connected with your own key.",
		descriptor: {
			capabilities: ["image.generate", "video.generate"],
			credentialFields: [
				{ key: "keyId", label: "Key ID", secret: false },
				{ key: "keySecret", label: "Key secret", secret: true },
			],
			keysUrl: "https://cloud.higgsfield.ai/api-keys",
			credentialScope: "user",
			outputPolicy: policy,
			browse: [],
		},
	},
];

/** A stand-in for /api/user/provider-credentials that remembers what was connected. */
async function fakeApi(page: Page, start: Record<string, Connection> = {}) {
	const connections: Record<string, Connection> = { ...start };
	const calls: Array<{ method: string; body?: unknown; query?: string }> = [];
	await page.route(`${HARNESS_ORIGIN}/api/user/provider-credentials**`, async (route) => {
		const req = route.request();
		const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		if (req.method() === "GET") {
			calls.push({ method: "GET" });
			return json({ providers: PROVIDERS.map((p) => ({ ...p, connection: connections[p.id] ?? null })) });
		}
		if (req.method() === "PUT") {
			const body = req.postDataJSON() as { provider: string; secrets: Record<string, string> };
			calls.push({ method: "PUT", body });
			if (Object.values(body.secrets).includes("wrong")) return json({ error: "HeyGen does not accept that key.", code: "bad_key" }, 400);
			const made: Connection = {
				provider: body.provider,
				hint: `…${Object.values(body.secrets)[0].slice(-4)}`,
				account: { label: "ada@example.com", balance: { amount: 1200, unit: "credits" } },
				status: "ok",
				lastError: null,
				lastVerifiedAt: "2026-12-01T10:00:00Z",
				createdAt: "2026-12-01T10:00:00Z",
			};
			connections[body.provider] = made;
			return json({ connection: made });
		}
		const provider = new URL(req.url()).searchParams.get("provider") ?? "";
		calls.push({ method: req.method(), query: provider });
		delete connections[provider];
		return json({ ok: true });
	});
	return { calls, connections };
}

/** Opens the harness page, fakes the API (after the harness's own catch-all, so it wins) and mounts the panel. */
async function open(page: Page, theme: "light" | "dark", start: Record<string, Connection> = {}, opts: { guest?: boolean; browse?: boolean } = {}) {
	await gotoHarness(page);
	const faked = await fakeApi(page, start);
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__aiAccounts?.mount)).toBe("function");
	// The key link opens outside the page: record it and open nothing.
	await page.evaluate(() => {
		const opened: string[] = [];
		(window as unknown as { __opened: string[] }).__opened = opened;
		window.open = (url) => {
			opened.push(String(url));
			return null;
		};
	});
	await page.evaluate(([t, o]) => window.__aiAccounts.mount(t, o), [theme, opts] as const);
	return faked;
}

const card = (page: Page, id: string) => page.locator(`[data-ai-account='${id}']`);

test("a key is refused in the vendor's words, then connects, is replaced and removed", async ({ page }) => {
	const api = await open(page, "light", {}, { browse: true });
	const heygen = card(page, "heygen");

	await expect(heygen.getByRole("heading", { name: "HeyGen" })).toBeVisible();
	await expect(heygen).toHaveAttribute("data-ai-account-status", "none");
	await expect(heygen.getByText("Not connected")).toBeVisible();
	await expect(heygen.getByText("Make videos")).toBeVisible();
	await expect(heygen.getByText("Videos · can be copied into your library")).toBeVisible();
	await expect(heygen.getByText("Brand kits"), "a kind with no translation shows the manifest's English").toBeVisible();
	await expect(heygen.getByText("Your key is kept encrypted on your account.")).toBeVisible();
	await expect(heygen.getByText("It is used only for work you start.")).toBeVisible();
	await expect(heygen.getByText("What HeyGen makes is billed by HeyGen, on your own HeyGen account.")).toBeVisible();

	// The key is hidden until asked for.
	const key = heygen.getByLabel("API key", { exact: true });
	await expect(key).toHaveAttribute("type", "password");
	await heygen.getByRole("button", { name: "Show API key" }).click();
	await expect(key).toHaveAttribute("type", "text");
	await heygen.getByRole("button", { name: "Hide API key" }).click();
	await expect(key).toHaveAttribute("type", "password");

	await heygen.getByRole("button", { name: "Where do I find my HeyGen key?" }).click();
	expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual(["https://app.heygen.com/settings?nav=API"]);

	// Nothing typed: said on the card, and the server is not asked.
	await heygen.getByRole("button", { name: "Connect HeyGen" }).click();
	await expect(heygen.getByRole("alert")).toHaveText("Enter your API key.");
	expect(api.calls.filter((c) => c.method === "PUT")).toHaveLength(0);

	await key.fill("wrong");
	await heygen.getByRole("button", { name: "Connect HeyGen" }).click();
	await expect(heygen.getByRole("alert")).toHaveText("HeyGen does not accept that key.");
	await expect(key, "what was typed stays for another try").toHaveValue("wrong");

	await key.fill("  sk-live-0123456789a91f \n");
	await heygen.getByRole("button", { name: "Connect HeyGen" }).click();
	await expect(page.getByRole("status")).toHaveText("HeyGen connected.");
	await expect(heygen).toHaveAttribute("data-ai-account-status", "ok");
	await expect(heygen.getByText("Connected", { exact: true })).toBeVisible();
	await expect(heygen.getByText("…a91f")).toBeVisible();
	await expect(heygen.getByText("ada@example.com")).toBeVisible();
	await expect(heygen.getByText("1,200 credits")).toBeVisible();
	await expect(heygen.getByLabel("API key", { exact: true }), "the form closes").toHaveCount(0);
	await expect(page.locator("body")).not.toContainText("sk-live-0123456789a91f");
	await expect(heygen.getByRole("heading", { name: "HeyGen" }), "focus is not lost with the form").toBeFocused();
	expect(api.calls.filter((c) => c.method === "PUT")[1].body).toEqual({ provider: "heygen", secrets: { apiKey: "sk-live-0123456789a91f" }, name: "" });

	// The host's browser is offered once connected.
	await heygen.getByRole("button", { name: "Browse account" }).click();
	expect(await page.evaluate(() => window.__aiAccounts.browsed)).toEqual(["heygen"]);
	await expect(card(page, "higgsfield").getByRole("button", { name: "Browse account" })).toHaveCount(0);

	// Replace opens the form again; Cancel puts the details back.
	await heygen.getByRole("button", { name: "Replace key" }).click();
	await expect(heygen.getByLabel("API key", { exact: true })).toBeFocused();
	await heygen.getByRole("button", { name: "Cancel" }).click();
	await expect(heygen.getByLabel("API key", { exact: true })).toHaveCount(0);
	await heygen.getByRole("button", { name: "Replace key" }).click();
	await heygen.getByLabel("API key", { exact: true }).fill("sk-live-0123456789b222");
	await heygen.getByRole("button", { name: "Save new key" }).click();
	await expect(page.getByRole("status")).toHaveText("Your HeyGen key was replaced.");
	await expect(heygen.getByText("…b222")).toBeVisible();
	expect(api.calls.filter((c) => c.method === "PUT")[2].body, "over the key it shows").toMatchObject({ connection: "" });

	// Another key goes beside it, with a name.
	await heygen.getByRole("button", { name: "Add another key" }).click();
	await heygen.getByLabel("Name (optional)").fill("Client A");
	await heygen.getByLabel("API key", { exact: true }).fill("sk-live-0123456789c333");
	await heygen.getByRole("button", { name: "Save new key" }).click();
	await expect(heygen.getByText("…c333")).toBeVisible();
	expect(api.calls.filter((c) => c.method === "PUT")[3].body).toEqual({ provider: "heygen", secrets: { apiKey: "sk-live-0123456789c333" }, name: "Client A" });

	// Remove asks first: declined keeps it, accepted removes it.
	const question = page.getByRole("alertdialog");
	await heygen.getByRole("button", { name: "Remove key" }).click();
	await expect(question).toContainText("Remove your HeyGen key from this account?");
	await expect(question.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(question).toHaveCount(0);
	await expect(heygen).toHaveAttribute("data-ai-account-status", "ok");
	await heygen.getByRole("button", { name: "Remove key" }).click();
	await question.getByRole("button", { name: "Remove" }).click();
	await expect(page.getByRole("status")).toHaveText("Your HeyGen key was removed.");
	await expect(heygen).toHaveAttribute("data-ai-account-status", "none");
	await expect(heygen.getByLabel("API key", { exact: true })).toBeVisible();
	expect(api.calls.at(-1)).toEqual({ method: "DELETE", query: "heygen" });
	expect(api.connections).toEqual({});
});

test("a provider with two fields sends both, and names the one still empty", async ({ page }) => {
	const api = await open(page, "light");
	const higgsfield = card(page, "higgsfield");
	await expect(higgsfield.getByLabel("Key ID", { exact: true })).toHaveAttribute("type", "text");
	await expect(higgsfield.getByLabel("Key secret", { exact: true })).toHaveAttribute("type", "password");
	await expect(higgsfield.getByRole("button", { name: "Show Key ID" }), "only a secret field has show and hide").toHaveCount(0);

	await higgsfield.getByLabel("Key ID", { exact: true }).fill("id-1");
	await higgsfield.getByRole("button", { name: "Connect Higgsfield" }).click();
	await expect(higgsfield.getByRole("alert")).toHaveText("Enter your Key secret.");

	await higgsfield.getByLabel("Key secret", { exact: true }).fill("s3cret-value-9z9z");
	await higgsfield.getByRole("button", { name: "Connect Higgsfield" }).click();
	await expect(page.getByRole("status")).toHaveText("Higgsfield connected.");
	expect(api.calls.at(-1)?.body).toEqual({ provider: "higgsfield", secrets: { keyId: "id-1", keySecret: "s3cret-value-9z9z" }, name: "" });
});

const BROKEN: Connection = {
	provider: "heygen",
	hint: "…a91f",
	account: { label: "ada@example.com" },
	status: "needs_reconnect",
	lastError: "Invalid API key",
	lastVerifiedAt: "2026-11-30T10:00:00Z",
	createdAt: "2026-11-20T10:00:00Z",
};

test("a key the provider stopped accepting says so, with what the provider said", async ({ page }) => {
	await open(page, "light", { heygen: BROKEN }, { browse: true });
	const heygen = card(page, "heygen");
	await expect(heygen).toHaveAttribute("data-ai-account-status", "needs_reconnect");
	await expect(heygen.getByText("Needs connecting again")).toBeVisible();
	await expect(heygen.getByText("HeyGen no longer accepts this key.")).toBeVisible();
	await expect(heygen.getByText("HeyGen said: Invalid API key")).toBeVisible();
	await expect(heygen.getByRole("button", { name: "Replace key" })).toBeVisible();
	await expect(heygen.getByRole("button", { name: "Browse account" }), "a broken key cannot browse").toHaveCount(0);
});

test("a guest gets the sign-up card and the server is not asked", async ({ page }) => {
	const api = await open(page, "light", {}, { guest: true });
	await expect(page.locator("[data-guest-signup='ai-accounts']")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Connect your own AI accounts" })).toBeVisible();
	await expect(page.locator("[data-ai-account]")).toHaveCount(0);
	expect(api.calls).toEqual([]);
});

for (const theme of ["light", "dark"] as const) {
	test(`the cards have no critical or serious axe findings (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 900, height: 1400 });
		// One card that needs connecting again, with its form open and an error on it; one never connected.
		await open(page, theme, { heygen: BROKEN }, { browse: true });
		const heygen = card(page, "heygen");
		await heygen.getByRole("button", { name: "Replace key" }).click();
		await heygen.getByRole("button", { name: "Save new key" }).click();
		await expect(heygen.getByRole("alert")).toHaveText("Enter your API key.");
		await expect(card(page, "higgsfield").getByLabel("Key secret", { exact: true })).toBeVisible();

		const scan = async (name: string) => {
			const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
			const shot = test.info().outputPath(`${name}-${theme}.png`);
			await page.screenshot({ path: shot, fullPage: true });
			await test.info().attach(`${name}-${theme}`, { path: shot, contentType: "image/png" });
			return results.violations
				.filter((v) => v.impact === "critical" || v.impact === "serious")
				.map((v) => `[${v.impact}] ${v.id}: ${v.help}\n${v.nodes.slice(0, 5).map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").slice(1, 2).join("").trim() ?? ""}`).join("\n")}`);
		};
		expect(await scan("ai-accounts-form"), `critical/serious axe findings in ${theme}, forms open`).toEqual([]);

		// And connected: the details, the notice and the three buttons.
		await card(page, "higgsfield").getByLabel("Key ID", { exact: true }).fill("id-1");
		await card(page, "higgsfield").getByLabel("Key secret", { exact: true }).fill("s3cret-value-9z9z");
		await card(page, "higgsfield").getByRole("button", { name: "Connect Higgsfield" }).click();
		await expect(page.getByRole("status")).toHaveText("Higgsfield connected.");
		expect(await scan("ai-accounts-connected"), `critical/serious axe findings in ${theme}, connected`).toEqual([]);
	});
}

test("a key another person shared: named as theirs, and only a key of one's own can take its place", async ({ page }) => {
	const base = { account: null, status: "ok" as const, lastError: null, lastVerifiedAt: null, createdAt: "2026-12-01T10:00:00Z" };
	await open(page, "light", { heygen: { ...base, provider: "heygen", hint: "", sharedBy: "Omar Diaz" }, higgsfield: { ...base, provider: "higgsfield", hint: "…77aa" } });
	const theirs = page.locator("[data-ai-account='heygen']");
	await expect(theirs.locator("[data-ai-account-shared]")).toContainText("Shared by Omar Diaz");
	await expect(theirs.getByRole("button", { name: "Remove key" })).toHaveCount(0);
	await expect(theirs.locator("[data-key-share]")).toHaveCount(0);
	await theirs.getByRole("button", { name: "Use a key of my own" }).click();
	await expect(theirs.locator("form input")).toHaveCount(1);
	// The person's own key may be shared.
	await expect(page.locator("[data-ai-account='higgsfield'] [data-key-share='higgsfield']")).toHaveCount(1);
});
