/**
 * The page of the app's own window for typing a key in
 * (desktop/src/secret-prompt.ts; `secrets.ask`).
 *
 * The window belongs to the main process: it is not the editor's page and not
 * a plugin's frame, so neither can draw over it or read what is typed. The
 * page is one self-contained document with no script of its own and a policy
 * that loads nothing; the main process attaches the two buttons itself
 * (`SECRET_PROMPT_SCRIPT`) and gets the value back as that script's answer.
 *
 * Every word that comes from a plugin (its name, the key's label) is written
 * as text, never as markup. Pure; tested in test/plugin-secret-prompt.test.ts.
 */
import type { SecretPromptText } from "./plugin-prompt";

/** As `MAX_VALUE_BYTES` in desktop/src/secrets.ts, in characters: the field takes no more. */
export const SECRET_PROMPT_MAX_LENGTH = 16 * 1024;

export const SECRET_PROMPT_SIZE = { width: 460, height: 300 } as const;

/** Text as it may stand inside an element or a quoted attribute. */
export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function secretPromptHtml(text: SecretPromptText, options: { dark: boolean; lang: string }): string {
	const colors = options.dark
		? { page: "#1c1c1f", text: "#f2f2f3", muted: "#a5a5ad", field: "#27272b", line: "#44444c", primary: "#4c8dff", primaryText: "#ffffff" }
		: { page: "#f6f6f7", text: "#1a1a1e", muted: "#5d5d66", field: "#ffffff", line: "#c9c9d1", primary: "#1f6feb", primaryText: "#ffffff" };
	const css = [
		`html,body{margin:0;height:100%;background:${colors.page};color:${colors.text};font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}`,
		"form{box-sizing:border-box;height:100%;padding:20px 22px 18px;display:flex;flex-direction:column;gap:10px}",
		"label{font-size:15px;font-weight:600;overflow-wrap:anywhere}",
		`p{margin:0;color:${colors.muted};overflow-wrap:anywhere}`,
		`input{box-sizing:border-box;width:100%;height:32px;padding:0 9px;border:1px solid ${colors.line};border-radius:6px;background:${colors.field};color:${colors.text};font:inherit}`,
		`input:focus-visible,button:focus-visible{outline:2px solid ${colors.primary};outline-offset:1px}`,
		".buttons{margin-top:auto;display:flex;justify-content:flex-end;gap:8px}",
		`button{min-width:84px;height:30px;padding:0 14px;border:1px solid ${colors.line};border-radius:6px;background:${colors.field};color:${colors.text};font:inherit}`,
		`button[type=submit]{border-color:${colors.primary};background:${colors.primary};color:${colors.primaryText};font-weight:600}`,
	].join("");
	return [
		"<!doctype html>",
		`<html lang="${escapeHtml(options.lang)}">`,
		"<head>",
		'<meta charset="utf-8">',
		// Nothing is loaded and nothing is sent: the page has no script, image, frame or form target.
		`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">`,
		`<title>${escapeHtml(text.windowTitle)}</title>`,
		`<style>${css}</style>`,
		"</head>",
		"<body>",
		'<form id="form" autocomplete="off">',
		`<label for="value">${escapeHtml(text.label)}</label>`,
		`<p>${escapeHtml(text.asks)}</p>`,
		`<input id="value" name="value" type="password" autocomplete="off" spellcheck="false" maxlength="${SECRET_PROMPT_MAX_LENGTH}" aria-describedby="note" autofocus>`,
		`<p id="note">${escapeHtml(text.note)}${text.replaces ? ` ${escapeHtml(text.replaces)}` : ""}</p>`,
		'<div class="buttons">',
		`<button type="button" id="cancel">${escapeHtml(text.cancel)}</button>`,
		`<button type="submit" id="save">${escapeHtml(text.save)}</button>`,
		"</div>",
		"</form>",
		"</body>",
		"</html>",
	].join("");
}

/**
 * Run by the main process in the window's page. Its answer is what was
 * typed, or null when the person cancelled. An empty field is not an answer:
 * Save does nothing until something is typed.
 */
export const SECRET_PROMPT_SCRIPT = `new Promise((resolve) => {
	const input = document.getElementById("value");
	document.getElementById("form").addEventListener("submit", (event) => {
		event.preventDefault();
		if (input.value) resolve(input.value);
		else input.focus();
	});
	document.getElementById("cancel").addEventListener("click", () => resolve(null));
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") resolve(null);
	});
	input.focus();
})`;
