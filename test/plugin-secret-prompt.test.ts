/**
 * The app's own window for typing a plugin's key in: its words in the app's
 * language (lib/desktop/plugin-prompt.ts, `secretPromptText`) and its page
 * (lib/desktop/secret-prompt-page.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { secretPromptText } from "../lib/desktop/plugin-prompt";
import { escapeHtml, SECRET_PROMPT_MAX_LENGTH, SECRET_PROMPT_SCRIPT, secretPromptHtml } from "../lib/desktop/secret-prompt-page";
import { LOCALES } from "../lib/i18n/locales";

const INPUT = { name: "Send to my webhook", label: "Webhook token", sendTo: ["local:8787"], replaces: false };

test("the window says who asks, labels the field as the manifest does, and says where the key may go", () => {
	const text = secretPromptText("en", INPUT);
	assert.equal(text.label, "Webhook token");
	assert.ok(text.asks.includes("Send to my webhook"));
	assert.match(text.note, /8787/);
	assert.equal(text.replaces, null);
	assert.ok(text.save && text.cancel && text.windowTitle);
	assert.ok(secretPromptText("en", { ...INPUT, replaces: true }).replaces);
	const many = secretPromptText("en", { ...INPUT, sendTo: ["hooks.example.com", "lan:192.168.1.20:8188"] });
	assert.ok(many.note.includes("hooks.example.com") && many.note.includes("192.168.1.20"));
});

test("every language has the window's words, with the plugin's name and the places filled in", () => {
	const english = secretPromptText("en", { ...INPUT, replaces: true });
	for (const locale of LOCALES) {
		const text = secretPromptText(locale, { ...INPUT, replaces: true });
		for (const [key, value] of Object.entries(text)) {
			assert.ok(typeof value === "string" && value.trim(), `${locale}.${key}`);
			assert.ok(!/[{}]/.test(value as string), `${locale}.${key} has a placeholder left in it: ${value}`);
		}
		// The label is the plugin's own, in every language.
		assert.equal(text.label, "Webhook token");
		assert.ok(text.asks.includes("Send to my webhook"), locale);
		assert.ok(text.note.includes("8787"), locale);
		if (locale !== "en") assert.notEqual(text.asks, english.asks, `${locale} is translated`);
	}
});

test("the page writes a plugin's words as text, never as markup", () => {
	const hostile = secretPromptText("en", { name: '<img src=x onerror="alert(1)">', label: '"><script>alert(1)</script>', sendTo: ["local:8787"], replaces: true });
	const html = secretPromptHtml(hostile, { dark: false, lang: 'en"><script>' });
	assert.ok(!html.includes("<script"), "no script element, the plugin's or anyone's");
	assert.ok(!html.includes("<img"));
	assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
	assert.ok(html.includes("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
	assert.equal(escapeHtml(`<a href='x'>&"`), "&lt;a href=&#39;x&#39;&gt;&amp;&quot;");
});

test("the page loads nothing, sends nothing, and its field hides what is typed", () => {
	const html = secretPromptHtml(secretPromptText("en", INPUT), { dark: true, lang: "en" });
	assert.match(html, /^<!doctype html>/);
	assert.ok(html.includes(`http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"`));
	assert.equal((html.match(/<input /g) ?? []).length, 1);
	assert.match(html, /<input id="value" name="value" type="password" autocomplete="off"/);
	assert.ok(html.includes(`maxlength="${SECRET_PROMPT_MAX_LENGTH}"`));
	assert.ok(!/https?:\/\//.test(html), "no address in the page");
	assert.ok(!/\bsrc=|\bhref=|\baction=|\bon[a-z]+=/.test(html), "nothing loaded, nowhere to submit, no inline handlers");
	assert.ok(html.includes('<label for="value">Webhook token</label>'));
	// Light and dark differ only in colour.
	const light = secretPromptHtml(secretPromptText("en", INPUT), { dark: false, lang: "en" });
	assert.notEqual(light, html);
	assert.equal(light.replace(/#[0-9a-f]{6}/g, "#"), html.replace(/#[0-9a-f]{6}/g, "#"));
});

test("the script the app runs in the window answers with what was typed, or null, and an empty field is not an answer", async () => {
	const handlers: Record<string, (event: { preventDefault(): void; key?: string }) => void> = {};
	const run = () => {
		const input = { value: "", focused: 0, focus: () => void input.focused++ };
		const element = (id: string) =>
			id === "value"
				? input
				: {
						addEventListener: (type: string, fn: (event: { preventDefault(): void }) => void) => {
							handlers[`${id}:${type}`] = fn;
						},
					};
		const document = {
			getElementById: element,
			addEventListener: (type: string, fn: (event: { preventDefault(): void; key?: string }) => void) => {
				handlers[`document:${type}`] = fn;
			},
		};
		const answer = new Function("document", `return ${SECRET_PROMPT_SCRIPT}`)(document) as Promise<string | null>;
		return { input, answer };
	};
	const event = { preventDefault: () => undefined };

	const typed = run();
	assert.equal(typed.input.focused, 1);
	handlers["form:submit"](event);
	assert.equal(typed.input.focused, 2, "Save with nothing typed puts the cursor back");
	typed.input.value = "sk-live-123";
	handlers["form:submit"](event);
	assert.equal(await typed.answer, "sk-live-123");

	const cancelled = run();
	cancelled.input.value = "half typed";
	handlers["cancel:click"](event);
	assert.equal(await cancelled.answer, null);

	const escaped = run();
	handlers["document:keydown"]({ ...event, key: "a" });
	handlers["document:keydown"]({ ...event, key: "Escape" });
	assert.equal(await escaped.answer, null);
});
