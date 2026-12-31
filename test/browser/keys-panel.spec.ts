import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Settings → Keys in a real browser, with the server faked: several keys of one kind, each with a
 * name (lib/keys/named.ts). A second Apify key is added beside the first; the person switches,
 * renames, replaces, shares and removes one of them, and every request says which. Then axe.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
let bundle: SpecBundle;
let css: string;

async function appCss(): Promise<string> {
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	return (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
}

test.beforeAll(async () => {
	const [result, sheet] = await Promise.all([
		build({
			entryPoints: [path.join(import.meta.dirname, "keys-panel-entry.ts")],
			bundle: true,
			write: false,
			format: "iife",
			platform: "browser",
			target: "chrome110",
			...specResolve(),
			banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
			loader: { ".css": "text" },
			logLevel: "silent",
			...specBundleOutput("keys-panel"),
		}),
		appCss(),
	]);
	bundle = specBundle(result.outputFiles);
	css = sheet;
});

type Kept = { provider: string; connection: string; name: string | null; hint: string; status: "ok"; account: null; inUse: boolean };
type Call = { method: string; path: string; body?: unknown };

async function open(page: Page, theme: "light" | "dark" = "light") {
	await gotoHarness(page);
	let keys: Kept[] = [{ provider: "apify", connection: "", name: null, hint: "…1111", status: "ok", account: null, inUse: true }];
	const calls: Call[] = [];
	await page.route(`${HARNESS_ORIGIN}/api/**`, async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		const body = req.postData() ? (req.postDataJSON() as Record<string, string | boolean>) : undefined;
		if (req.method() !== "GET") calls.push({ method: req.method(), path: url.pathname + url.search, body });
		if (url.pathname === "/api/keys/shares") {
			if (req.method() === "GET") calls.push({ method: "GET", path: url.pathname + url.search });
			return json({ shares: [] });
		}
		if (url.pathname === "/api/keys/service") {
			if (req.method() === "DELETE") keys = keys.filter((k) => k.connection !== url.searchParams.get("connection"));
			else if (typeof body?.connection === "string") keys = keys.map((k) => (k.connection === body.connection ? { ...k, hint: `…${String(body.key).slice(-4)}` } : k));
			else {
				if (body?.use) for (const k of keys) k.inUse = false;
				keys.push({ provider: "apify", connection: "k2", name: String(body?.name || "Key 2"), hint: `…${String(body?.key).slice(-4)}`, status: "ok", account: null, inUse: body?.use === true });
			}
			return json({ ok: true });
		}
		if (url.pathname === "/api/keys" && req.method() === "PATCH") {
			keys = keys.map((k) => (body?.use ? { ...k, inUse: k.connection === body.connection } : k.connection === body?.connection ? { ...k, name: String(body.name) } : k));
			return json({ ok: true });
		}
		if (url.pathname === "/api/keys")
			return json({
				accountAi: null,
				accountCompute: [],
				accountService: keys,
				sharedWithMe: [{ id: "s1", provider: "anthropic", name: "Team Claude", sharedBy: "Omar", inUse: false, bucket: false, space: false }],
				highLevel: null,
			});
		return json({});
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__keysPanel?.mount)).toBe("function");
	await page.evaluate((t) => window.__keysPanel.mount(t), theme);
	await expect(row(page, "account-service:me:apify")).toBeVisible();
	return calls;
}

const row = (page: Page, id: string) => page.locator(`[data-key-row='${id}']`);

test("a second Apify key is added beside the first, and each is used, renamed, replaced, shared and removed by itself", async ({ page }) => {
	const calls = await open(page);
	const first = row(page, "account-service:me:apify");
	const second = row(page, "account-service:me:apify:k2");
	const form = page.locator("[data-keys-add]");
	await expect(first.getByText("In use", { exact: true }), "one key needs no such word").toHaveCount(0);

	await form.locator("select").nth(1).selectOption("apify");
	await expect(form.getByText("Added beside the key you have, which stays.", { exact: false })).toBeVisible();
	await form.getByLabel("Name (optional)").fill("Client A");
	await form.getByLabel("API key").fill("apify_api_2222");
	await form.getByRole("button", { name: "Add key" }).click();
	await expect(page.getByRole("status").filter({ hasText: "Client A key added." })).toBeVisible();
	expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/keys/service", body: { provider: "apify", key: "apify_api_2222", name: "Client A", use: true } });
	await expect(second.getByText("In use", { exact: true })).toBeVisible();
	await expect(first.getByText("Not in use", { exact: true })).toBeVisible();
	await expect(first.getByText("…1111"), "the first is still there").toBeVisible();

	await first.getByRole("button", { name: "Use this key: Apify" }).click();
	await expect(first.getByText("In use", { exact: true })).toBeVisible();
	expect(calls.at(-1)?.body).toEqual({ provider: "apify", connection: "", use: true });

	await second.getByRole("button", { name: "Rename: Client A" }).click();
	await second.getByLabel("New name").fill("Client B");
	await second.getByRole("button", { name: "Save" }).click();
	await expect(second.getByText("Client B")).toBeVisible();

	await second.getByRole("button", { name: "Replace key: Client B" }).click();
	await second.getByLabel("New key").fill("apify_api_9999");
	await second.getByRole("button", { name: "Save" }).click();
	await expect(second.getByText("…9999")).toBeVisible();
	expect(calls.at(-1)?.body).toEqual({ provider: "apify", key: "apify_api_9999", connection: "k2" });

	await second.getByRole("button", { name: "Share Client B with other people" }).click();
	await second.getByLabel("Email they sign in with").fill("fred@example.test");
	await second.getByRole("button", { name: "Add", exact: true }).click();
	await expect.poll(() => calls.at(-1)?.body).toEqual({ provider: "apify", connection: "k2", userIdentifier: "fred@example.test" });
	expect(calls.some((c) => c.path === "/api/keys/shares?provider=apify&connection=k2")).toBe(true);

	await first.getByRole("button", { name: "Remove Apify (Me)" }).click();
	await expect(first.getByText("It is the one in use", { exact: false })).toBeVisible();
	await first.getByRole("button", { name: "Yes, remove" }).click();
	await expect(first).toHaveCount(0);
	expect(calls.at(-1)?.path).toBe("/api/keys/service?provider=apify&connection=");
	await expect(second.getByRole("button", { name: "Use this key: Client B" }), "the other waits to be chosen").toBeVisible();
	await expect(page.locator("body")).not.toContainText("apify_api_");
});

test("a key shared with the person is shown by its name", async ({ page }) => {
	await open(page);
	await expect(page.locator("[data-shared-key='anthropic']")).toContainText("Team ClaudeClaudeShared by Omar");
});

for (const theme of ["light", "dark"] as const) {
	test(`no accessibility violations with two keys, one form open (${theme})`, async ({ page }, info) => {
		await open(page, theme);
		const form = page.locator("[data-keys-add]");
		await form.locator("select").nth(1).selectOption("apify");
		await form.getByLabel("Name (optional)").fill("Client A");
		await form.getByLabel("API key").fill("apify_api_2222");
		await form.getByRole("button", { name: "Add key" }).click();
		await row(page, "account-service:me:apify").getByRole("button", { name: "Give it a name: Apify" }).click();
		await page.screenshot({ path: info.outputPath(`keys-${theme}.png`), fullPage: true });
		const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" ")}`)).toEqual([]);
	});
}
