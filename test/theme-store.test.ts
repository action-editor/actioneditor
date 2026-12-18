/**
 * The light/dark store: the old "openreel-theme" key moves to
 * "actioneditor-theme", the account is the default place to save, a change is
 * saved to the account only when signed in and set to the account, and the
 * account's choice wins on load.
 */
import assert from "node:assert/strict";
import test from "node:test";

const store = new Map<string, string>();
const localStorage = {
	getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
	setItem: (k: string, v: string) => void store.set(k, String(v)),
	removeItem: (k: string) => void store.delete(k),
	clear: () => store.clear(),
	key: () => null,
	length: 0,
};
const classes = new Set<string>();
const g = globalThis as Record<string, unknown>;
g.window = { localStorage };
g.localStorage = localStorage;
g.document = {
	cookie: "",
	documentElement: {
		classList: {
			add: (c: string) => classes.add(c),
			remove: (...c: string[]) => {
				for (const x of c) classes.delete(x);
			},
		},
		style: {
			props: {} as Record<string, string>,
			setProperty(k: string, v: string) {
				this.props[k] = v;
			},
			removeProperty(k: string) {
				delete this.props[k];
			},
		},
	},
};
const rootStyle = (g.document as { documentElement: { style: { props: Record<string, string> } } }).documentElement.style;

type Call = { method: string; body?: unknown };
const calls: Call[] = [];
let accountAnswer: { signedIn: boolean; mode: string | null; textSize?: string | null } = { signedIn: true, mode: null };
g.fetch = async (_url: string, init?: { method?: string; body?: string }) => {
	const method = init?.method ?? "GET";
	calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
	return new Response(JSON.stringify(method === "GET" ? accountAnswer : { ok: true }), { status: 200 });
};

// A browser that had chosen dark under the old key.
localStorage.setItem("openreel-theme", JSON.stringify({ state: { mode: "dark", isDark: true }, version: 0 }));

type StoreModule = typeof import("../packages/actioneditor-editor/stores/theme-store");
// Loaded after the fake browser above exists (the module moves the old key when it loads).
const loaded: Promise<StoreModule> = import("../packages/actioneditor-editor/stores/theme-store");
let useThemeStore: StoreModule["useThemeStore"];
let THEME_STORAGE_KEY: string;
test.before(async () => {
	({ useThemeStore, THEME_STORAGE_KEY } = await loaded);
});
const flush = () => new Promise((r) => setTimeout(r, 0));

test("the old key moves to actioneditor-theme and keeps the choice", () => {
	assert.equal(THEME_STORAGE_KEY, "actioneditor-theme");
	assert.equal(localStorage.getItem("openreel-theme"), null);
	assert.equal(useThemeStore.getState().mode, "dark");
	assert.ok(classes.has("dark"));
});

test("the account is the default", () => {
	assert.equal(useThemeStore.getState().scope, "account");
});

test("an account with no choice yet takes this browser's", async () => {
	calls.length = 0;
	accountAnswer = { signedIn: true, mode: null };
	await useThemeStore.getState().syncWithAccount();
	await flush();
	assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
	assert.deepEqual(calls[1]?.body, { mode: "dark", textSize: "normal" });
});

test("the account's choice wins on load", async () => {
	calls.length = 0;
	accountAnswer = { signedIn: true, mode: "light", textSize: "normal" };
	await useThemeStore.getState().syncWithAccount();
	assert.equal(useThemeStore.getState().mode, "light");
	assert.ok(classes.has("light"));
	assert.deepEqual(calls.map((c) => c.method), ["GET"]);
});

test("a change is saved to the account when set to the account", async () => {
	calls.length = 0;
	useThemeStore.getState().toggleTheme();
	await flush();
	assert.deepEqual(calls, [{ method: "PUT", body: { mode: "dark" } }]);
});

test("this browser only: changes stay here and the account is not read", async () => {
	useThemeStore.getState().setScope("browser");
	calls.length = 0;
	useThemeStore.getState().toggleTheme();
	await flush();
	assert.deepEqual(calls, []);
	accountAnswer = { signedIn: true, mode: "dark" };
	await useThemeStore.getState().syncWithAccount();
	assert.equal(useThemeStore.getState().mode, "light");
	assert.deepEqual(JSON.parse(localStorage.getItem("actioneditor-theme") ?? "{}").state, {
		mode: "light",
		followDevice: false,
		scope: "browser",
		textSize: "normal",
	});
});

test("back on the account: the theme on screen becomes the account's", async () => {
	calls.length = 0;
	useThemeStore.getState().setScope("account");
	await flush();
	assert.deepEqual(calls, [{ method: "PUT", body: { mode: "light", textSize: "normal" } }]);
});

test("text size: sets --text-scale, the cookie, and saves to the account", async () => {
	calls.length = 0;
	useThemeStore.getState().setTextSize("larger");
	await flush();
	assert.equal(rootStyle.props["--text-scale"], "1.25");
	assert.match(String((g.document as { cookie: string }).cookie), /app-text-size=larger/);
	assert.deepEqual(calls, [{ method: "PUT", body: { textSize: "larger" } }]);
	useThemeStore.getState().setTextSize("normal");
	assert.equal(rootStyle.props["--text-scale"], undefined);
});

test("text size: the account's choice wins on load", async () => {
	calls.length = 0;
	accountAnswer = { signedIn: true, mode: "light", textSize: "large" };
	await useThemeStore.getState().syncWithAccount();
	assert.equal(useThemeStore.getState().textSize, "large");
	assert.equal(rootStyle.props["--text-scale"], "1.125");
	assert.deepEqual(calls.map((c) => c.method), ["GET"]);
});

test("a guest never saves to an account", async () => {
	accountAnswer = { signedIn: false, mode: null };
	await useThemeStore.getState().syncWithAccount();
	calls.length = 0;
	useThemeStore.getState().toggleTheme();
	useThemeStore.getState().setScope("account");
	await flush();
	assert.deepEqual(calls, []);
});
