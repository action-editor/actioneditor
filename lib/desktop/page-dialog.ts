/**
 * A question the app asks in the page itself, over everything else: the
 * permission prompt of plugins kept by a browser page
 * (lib/desktop/browser-plugins.ts), and the confirm before a plugin's account
 * call (packages/actioneditor-editor/services/plugins/handlers-account.ts), and
 * the editor's own "are you sure?" (lib/editor/web-confirm.ts).
 * A plugin's frame is on another origin and cannot reach it. Refusing is the
 * default, and Escape refuses.
 */
import type { PluginPromptText } from "./plugin-prompt";

export function askInPage(text: PluginPromptText): Promise<boolean> {
	return new Promise((resolve) => {
		const dark = document.documentElement.classList.contains("dark");
		// A native modal dialog: it sits in the browser's top layer and makes the rest of the
		// page inert, so it works over the app's own modal dialogs (Settings is one), which
		// turn off pointer events on the body and keep the focus inside themselves.
		const back = document.createElement("dialog");
		back.setAttribute("role", "alertdialog");
		back.dataset.aePluginAsk = "";
		const shade = document.createElement("style");
		shade.textContent = "dialog[data-ae-plugin-ask]::backdrop{background:rgba(0,0,0,.45)}";
		back.append(shade);
		back.style.cssText = `pointer-events:auto;margin:auto;max-width:460px;width:calc(100% - 32px);border:0;border-radius:12px;padding:20px;font:14px/1.5 system-ui,sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.35);background:${dark ? "#1c1c1e" : "#fff"};color:${dark ? "#eee" : "#111"}`;
		// Those dialogs close on a click, a focus or Escape outside them: none of the
		// prompt's own events reach them.
		for (const type of ["pointerdown", "mousedown", "focusin", "focusout"]) back.addEventListener(type, (event) => event.stopPropagation());
		back.addEventListener("cancel", (event) => {
			event.preventDefault();
			close(false);
		});
		const title = document.createElement("h2");
		title.id = `ae-plugin-ask-${Date.now()}`;
		title.style.cssText = `margin:0 0 ${text.detail ? 10 : 18}px;font-size:17px;font-weight:600;overflow-wrap:anywhere`;
		title.textContent = text.message;
		back.setAttribute("aria-labelledby", title.id);
		const detail = document.createElement("p");
		detail.style.cssText = "margin:0 0 18px;white-space:pre-wrap";
		detail.textContent = text.detail;
		const row2 = document.createElement("div");
		row2.style.cssText = "display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap";
		const button = (label: string, primary: boolean) => {
			const b = document.createElement("button");
			b.type = "button";
			b.textContent = label;
			b.style.cssText = `min-height:40px;padding:0 16px;border-radius:8px;font:inherit;cursor:pointer;border:1px solid ${primary ? "transparent" : dark ? "#555" : "#ccc"};background:${primary ? "#2f7d4f" : "transparent"};color:${primary ? "#fff" : "inherit"}`;
			return b;
		};
		const no = button(text.buttons[0], false);
		const yes = button(text.buttons[1], true);
		let done = false;
		const close = (answer: boolean) => {
			if (done) return;
			done = true;
			window.removeEventListener("keydown", onKey, true);
			back.close();
			back.remove();
			resolve(answer);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.stopPropagation();
				event.preventDefault();
				close(false);
			} else if (event.key === "Tab") {
				// Two buttons: the focus stays on them.
				event.preventDefault();
				(document.activeElement === no ? yes : no).focus();
			}
		};
		no.addEventListener("click", () => close(false));
		yes.addEventListener("click", () => close(true));
		// On the window, so it runs before the app's own Escape handlers on the document.
		window.addEventListener("keydown", onKey, true);
		row2.append(no, yes);
		back.append(title, ...(text.detail ? [detail] : []), row2);
		document.body.append(back);
		back.showModal();
		no.focus();
	});
}
