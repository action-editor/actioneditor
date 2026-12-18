import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Settings → Storage connections in a real browser, with the server faked: a
 * way to connect that this install lacks is said, not hidden; S3 keys are
 * posted and the new connection listed without its secret; a refusal is shown
 * in the server's words; Remove asks first; a provider's sign-in returning to
 * the page is announced and tidied out of the address; where what the person
 * makes is saved is chosen from a working connection, apart from where their
 * uploads go. Then axe (WCAG 2.2 A/AA) on the filled card in light and dark,
 * with the app's own stylesheet.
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
		entryPoints: [path.join(import.meta.dirname, "storage-connections-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("storage-connections"),
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

type Connection = { id: string; provider: string; label: string; displayName: string; method: string; status: string; lastError: null; createdAt: string };

type Destination = { provider: string; connectionId: string; location: Record<string, string | null>; label: string; keepCopy: boolean };

/** A stand-in for /api/storage/connections that remembers what was connected. */
async function fakeApi(page: Page, opts: { dropbox: boolean; role: boolean; connections?: Connection[]; writable?: string[]; destination?: Destination | null }) {
	const connections: Connection[] = [...(opts.connections ?? [])];
	const posts: Array<Record<string, string>> = [];
	// Two destinations, one per role: "input" is where uploads go, "output" is where what is made goes.
	const destination: { input: Destination | null; output: Destination | null; puts: Array<Record<string, unknown>> } = {
		input: null,
		output: opts.destination ?? null,
		puts: [],
	};
	const writable = opts.writable ?? [];
	// /api/storage/output-destination: saving proves the write, so a bucket the keys cannot write is refused in words.
	await page.route(`${HARNESS_ORIGIN}/api/storage/output-destination**`, async (route) => {
		const req = route.request();
		const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		if (req.method() === "GET") {
			return json({
				destination: destination.output,
				input: destination.input,
				writable,
				// Only a working connection on a provider that can be written to is offered.
				choices: connections
					.filter((c) => c.status === "ok" && writable.includes(c.provider))
					.map((c) => ({ id: c.id, provider: c.provider, label: c.label, displayName: c.displayName, fields: ["bucket", "folder"] })),
			});
		}
		if (req.method() === "DELETE") {
			destination[new URL(req.url()).searchParams.get("role") === "input" ? "input" : "output"] = null;
			return json({ ok: true });
		}
		const body = req.postDataJSON() as { role: "input" | "output"; connectionId: string; bucket: string; prefix: string; keepCopy: boolean };
		destination.puts.push(body);
		if (body.bucket === "locked") return json({ error: "These AWS keys may not write to locked (AccessDenied).", code: "invalid" }, 400);
		const saved: Destination = {
			provider: "s3",
			connectionId: body.connectionId,
			location: { bucket: body.bucket, prefix: body.prefix ? `${body.prefix}/` : "", region: "us-east-1" },
			label: `s3://${body.bucket}/${body.prefix ? `${body.prefix}/` : ""}`,
			keepCopy: body.keepCopy,
		};
		destination[body.role] = saved;
		return json({ destination: saved });
	});
	await page.route(`${HARNESS_ORIGIN}/api/storage/connections**`, async (route) => {
		const req = route.request();
		const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		if (req.method() === "GET") {
			return json({
				connections,
				providers: [
					{ id: "dropbox", provider: "dropbox", label: "Dropbox", methods: [{ id: "oauth", available: opts.dropbox, startPath: "/api/dropbox/auth/start" }] },
					{
						id: "s3",
						provider: "s3",
						label: "S3",
						methods: [
							{ id: "keys", available: true },
							opts.role
								? { id: "role", available: true, trust: { awsAccountId: "999988887777", externalId: "ae-0123456789abcdef0123456789abcdef" } }
								: { id: "role", available: false },
						],
					},
				],
			});
		}
		if (req.method() === "POST") {
			const body = req.postDataJSON() as Record<string, string>;
			posts.push(body);
			if (body.secretAccessKey === "wrong") return json({ error: "AWS does not accept that access key and secret.", code: "invalid" }, 400);
			const made: Connection = {
				id: `c${connections.length + 1}`,
				provider: "s3",
				label: "S3",
				displayName: body.method === "role" ? "ActionEditorRead (111122223333)" : "user/media-reader (111122223333)",
				method: body.method,
				status: "ok",
				lastError: null,
				createdAt: "2026-12-01T00:00:00Z",
			};
			connections.unshift(made);
			return json({ connection: made });
		}
		const id = new URL(req.url()).searchParams.get("id");
		connections.splice(connections.findIndex((c) => c.id === id), 1);
		return json({ ok: true });
	});
	return { posts, connections, destination };
}

/** Opens the harness page at `address`, fakes the API (after the harness's own catch-all, so it wins) and mounts the card. */
async function open(page: Page, theme: "light" | "dark", api: Parameters<typeof fakeApi>[1], address = "/") {
	await gotoHarness(page);
	if (address !== "/") await page.goto(`${HARNESS_ORIGIN}${address}`, { waitUntil: "domcontentloaded" });
	const faked = await fakeApi(page, api);
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__storageConnections?.mount)).toBe("function");
	await page.evaluate((t) => window.__storageConnections.mount(t), theme);
	return faked;
}

test("S3 keys connect, a refusal is shown, Remove asks first, and a missing sign-in is said", async ({ page }) => {
	const api = await open(page, "light", { dropbox: false, role: false });

	await expect(page.getByText("Nothing connected yet.")).toBeVisible();
	await expect(page.getByText("Dropbox sign-in is not set up on this site.")).toBeVisible();
	await expect(page.getByText("Connecting with a role is not set up on this site.")).toBeVisible();
	await expect(page.getByRole("link", { name: "Connect Dropbox" })).toHaveCount(0);

	await page.getByLabel("Access key ID").fill("AKIAIOSFODNN7EXAMPLE");
	await page.getByLabel("Secret access key").fill("wrong");
	await page.getByRole("button", { name: "Connect with access keys" }).click();
	await expect(page.getByRole("alert")).toHaveText("AWS does not accept that access key and secret.");
	await expect(page.getByLabel("Access key ID"), "what was typed stays for another try").toHaveValue("AKIAIOSFODNN7EXAMPLE");

	await page.getByLabel("Secret access key").fill("a-real-secret");
	await page.getByRole("button", { name: "Connect with access keys" }).click();
	await expect(page.getByRole("status")).toHaveText("S3 connected.");
	await expect(page.getByRole("listitem")).toContainText("user/media-reader (111122223333)");
	await expect(page.getByRole("listitem")).toContainText("Access keys");
	await expect(page.getByLabel("Secret access key")).toHaveValue("");
	await expect(page.locator("body")).not.toContainText("a-real-secret");
	expect(api.posts[1]).toEqual({ provider: "s3", method: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "a-real-secret" });

	// Remove asks first: declined keeps it, accepted removes it.
	const question = page.getByRole("alertdialog");
	await page.getByRole("button", { name: "Remove" }).click();
	await question.getByRole("button", { name: "Cancel" }).click();
	await expect(question).toHaveCount(0);
	await expect(page.getByRole("listitem")).toHaveCount(1);
	await page.getByRole("button", { name: "Remove" }).click();
	await expect(question).toContainText("Remove user/media-reader (111122223333)?");
	await question.getByRole("button", { name: "Remove" }).click();
	await expect(page.getByText("Nothing connected yet.")).toBeVisible();
	expect(api.connections).toHaveLength(0);
});

test("a provider's sign-in returning to the page is announced once and tidied out of the address", async ({ page }) => {
	await open(page, "light", { dropbox: true, role: false }, "/app/settings?storage=error&provider=dropbox&message=Dropbox%20was%20not%20connected.&tab=1");
	await expect(page.getByRole("alert")).toHaveText("Dropbox was not connected.");
	expect(new URL(page.url()).search).toBe("?tab=1");
	await expect(page.getByRole("link", { name: "Connect Dropbox" })).toHaveAttribute(
		"href",
		// The sign-in opens in its own tab, which comes back marked so it only reports the result and closes.
		"/api/dropbox/auth/start?return_to=%2Fapp%2Fsettings%3Fconnect_tab%3D1",
	);
});

const S3_ROLE: Connection = { id: "c2", provider: "s3", label: "S3", displayName: "ActionEditorRead (111122223333)", method: "role", status: "ok", lastError: null, createdAt: "2026-12-01T00:00:00Z" };

test("where what you make is saved is chosen from a working S3 connection, a refused bucket is said, and it can be cleared", async ({ page }) => {
	const heading = page.getByRole("heading", { name: "Where what you make is saved" });
	// The section under that heading: the card has the same form again for uploads.
	const made = heading.locator("xpath=..");

	// No provider here can be written to: the section is not shown at all.
	await open(page, "light", { dropbox: true, role: true, connections: [S3_ROLE] });
	await expect(page.getByText("Nothing connected yet.")).toHaveCount(0);
	await expect(page.getByRole("list")).toContainText("ActionEditorRead (111122223333)");
	await expect(heading).toHaveCount(0);

	// Writable, but the only S3 connection needs connecting again: there is nothing to choose.
	await open(page, "light", { dropbox: true, role: true, writable: ["s3"], connections: [{ ...S3_ROLE, status: "needs_reconnect" }] });
	await expect(made.getByText("What you make is saved to Account storage.")).toBeVisible();
	await expect(made.getByText("To save to your own storage instead, connect it above.")).toBeVisible();
	await expect(made.getByLabel("Save to").getByRole("option")).toHaveCount(1);
	await expect(made.getByRole("button", { name: "Save" })).toBeDisabled();
	await expect(page.getByLabel("Bucket")).toHaveCount(0);

	const api = await open(page, "light", { dropbox: true, role: true, writable: ["s3"], connections: [S3_ROLE] });
	await expect(made.getByLabel("Save to")).toHaveValue("account");
	await made.getByLabel("Save to").selectOption("c2");
	await made.getByLabel("Bucket").fill("locked");
	await made.getByRole("button", { name: "Save" }).click();
	await expect(made.getByRole("alert")).toHaveText("These AWS keys may not write to locked (AccessDenied).");
	await expect(made.getByLabel("Bucket"), "what was typed stays for another try").toHaveValue("locked");

	await made.getByLabel("Bucket").fill("my-media");
	await made.getByLabel("Folder (optional)").fill("renders");
	await made.getByLabel("Also keep a copy in Account storage").check();
	await made.getByRole("button", { name: "Save" }).click();
	await expect(made.getByRole("status")).toHaveText("Destination saved. A test file was written and removed.");
	await expect(made.getByText("What you make is saved to Account storage, with a copy in s3://my-media/renders/.")).toBeVisible();
	expect(api.destination.puts[1]).toEqual({ role: "output", connectionId: "c2", bucket: "my-media", prefix: "renders", keepCopy: true });
	// Uploads have their own destination, which this did not touch.
	await expect(page.getByText("Uploads are saved to Account storage, in My Files.")).toBeVisible();
	expect(api.destination.input).toBeNull();

	// Back to account storage: chosen in the same list and saved.
	await made.getByLabel("Save to").selectOption("account");
	await expect(made.getByLabel("Bucket")).toHaveCount(0);
	await made.getByRole("button", { name: "Save" }).click();
	await expect(made.getByRole("status")).toHaveText("What you make goes to Account storage again.");
	await expect(made.getByText("What you make is saved to Account storage.")).toBeVisible();
	expect(api.destination.output).toBeNull();
});

for (const theme of ["light", "dark"] as const) {
	test(`the filled card has no critical or serious axe findings (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 900, height: 1200 });
		await open(page, theme, {
			dropbox: true,
			role: true,
			writable: ["s3"],
			destination: { provider: "s3", connectionId: "c2", location: { bucket: "my-media", prefix: "renders/", region: "us-east-1" }, label: "s3://my-media/renders/", keepCopy: false },
			connections: [
				{ id: "c1", provider: "dropbox", label: "Dropbox", displayName: "Ada (a@example.com)", method: "oauth", status: "needs_reconnect", lastError: null, createdAt: "2026-12-01T00:00:00Z" },
				{ id: "c2", provider: "s3", label: "S3", displayName: "ActionEditorRead (111122223333)", method: "role", status: "ok", lastError: null, createdAt: "2026-12-01T00:00:00Z" },
			],
		}, "/app/settings?storage=connected&provider=dropbox");
		await expect(page.getByRole("status")).toHaveText("Dropbox connected.");
		await expect(page.getByText("Needs connecting again")).toBeVisible();
		await expect(page.getByText("ae-0123456789abcdef0123456789abcdef")).toBeVisible();
		await expect(page.getByLabel("Role ARN")).toBeVisible();
		await expect(page.getByText("Uploads are saved to Account storage, in My Files.")).toBeVisible();
		await expect(page.getByText("What you make is saved to s3://my-media/renders/.")).toBeVisible();
		// The saved folder fills its form, so both sections are scanned with one of them open.
		await expect(page.getByLabel("Bucket")).toHaveValue("my-media");

		const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
		const shot = test.info().outputPath(`storage-connections-${theme}.png`);
		await page.screenshot({ path: shot, fullPage: true });
		await test.info().attach(`storage-connections-${theme}`, { path: shot, contentType: "image/png" });
		const serious = results.violations
			.filter((v) => v.impact === "critical" || v.impact === "serious")
			.map((v) => `[${v.impact}] ${v.id}: ${v.help}\n${v.nodes.slice(0, 5).map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").slice(1, 2).join("").trim() ?? ""}`).join("\n")}`);
		expect(serious, `critical/serious axe findings in ${theme}`).toEqual([]);
	});
}
