/**
 * A page a test can type in, press and read the focus of: React in jsdom, which fabric brings along.
 * `window` is there for the page only: not for the tests beside it, which render as the server does, and
 * not for what answers its requests, which would take itself for a browser.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import type { TestContext } from "node:test";
import { act, type ReactElement } from "react";

const { JSDOM } = createRequire(createRequire(import.meta.url).resolve("fabric"))("jsdom");

const server = new AsyncLocalStorage<true>();

type Field = HTMLInputElement | HTMLSelectElement;

export interface Page {
	root: HTMLElement;
	/** The button with this name, in the whole page or in a part of it. */
	button(name: string, within?: Element): HTMLButtonElement;
	/** The field whose label starts with these words. */
	field(label: string, within?: Element): Field;
	/** Both as a person does them, and waited for until every request they led to is answered. */
	type(field: Field, value: string): Promise<void>;
	press(button: HTMLElement): Promise<void>;
	/** Turns a checkbox on or off. */
	tick(field: Field): Promise<void>;
	/** What has the focus. Null: nothing has, as when the focused button went away. */
	focused(): Element | null;
	/** What a screen reader is told, in the order of the page. */
	said(within?: Element): string[];
}

/** Mount this for the rest of the test. The requests go to the `fetch` that is there now. */
export async function mount(t: TestContext, element: ReactElement): Promise<Page> {
	const { window } = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://app.test/", pretendToBeVisual: true });
	const { fetch } = globalThis;
	let running = 0;
	const counted = async (...asked: Parameters<typeof fetch>) => {
		running++;
		try {
			return await server.run(true, () => fetch(...asked));
		} finally {
			running--;
		}
	};
	const here: PropertyDescriptorMap = {
		window: { configurable: true, get: () => (server.getStore() ? undefined : window) },
		document: { configurable: true, get: () => (server.getStore() ? undefined : window.document) },
		fetch: { configurable: true, writable: true, value: counted },
		IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
	};
	const were = Object.keys(here).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
	Object.defineProperties(globalThis, here);

	// React looks for a window once, when it is loaded.
	const { createRoot } = await import("react-dom/client");
	const root: HTMLElement = window.document.getElementById("root");
	const app = createRoot(root);
	t.after(async () => {
		await act(async () => app.unmount());
		window.close();
		for (const [name, was] of were) {
			if (was) Object.defineProperty(globalThis, name, was);
			else Reflect.deleteProperty(globalThis, name);
		}
	});

	const settle = async () => {
		for (let quiet = 0; quiet < 3; quiet = running ? 0 : quiet + 1) await act(async () => void (await new Promise((done) => setTimeout(done, 5))));
	};
	const all = <E extends Element>(selector: string, within: Element = root) => [...within.querySelectorAll<E>(selector)];
	await act(async () => app.render(element));
	await settle();
	return {
		root,
		button(name, within) {
			const found = all<HTMLButtonElement>("button", within).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
			return found ?? assert.fail(`no button "${name}"`);
		},
		field(label, within) {
			const found = all<HTMLLabelElement>("label", within).find((l) => l.textContent?.startsWith(label))?.control;
			return (found as Field | null | undefined) ?? assert.fail(`no field "${label}"`);
		},
		async type(field, value) {
			// Past React, which keeps the value it wrote on the element itself.
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
			await act(async () => void field.dispatchEvent(new window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true })));
			await settle();
		},
		async press(button) {
			button.focus();
			await act(async () => button.click());
			await settle();
		},
		async tick(field) {
			await act(async () => field.click());
			await settle();
		},
		focused: () => (window.document.activeElement === window.document.body ? null : window.document.activeElement),
		said: (within) => all('[role="status"], [role="alert"]', within).map((m) => m.textContent ?? ""),
	};
}
