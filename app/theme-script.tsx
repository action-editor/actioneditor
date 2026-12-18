/**
 * Sets `.light` / `.dark` and `color-scheme` on <html> before first paint.
 *
 * Reads the `app-theme` cookie the theme store writes
 * (packages/actioneditor-editor/stores/theme-store.ts), then the system
 * preference. Also sets --text-scale from the `app-text-size` cookie, so the
 * Text size setting applies before first paint.
 */
const SCRIPT = `(function(){var c=document.cookie;var m=c.match(/(?:^|;\\s*)app-theme=(light|dark)(?:;|$)/);var t=m?m[1]:window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";var el=document.documentElement;el.classList.remove("light","dark");el.classList.add(t);el.style.colorScheme=t;var s=c.match(/(?:^|;\\s*)app-text-size=(large|larger)(?:;|$)/);if(s)el.style.setProperty("--text-scale",s[1]==="large"?"1.125":"1.25");})()`;

/** `nonce`: this request's, from the root layout (lib/site/security-headers.ts). */
export function ThemeScript({ nonce }: { nonce?: string }) {
	return (
		<script
			nonce={nonce}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: static inline script
			dangerouslySetInnerHTML={{ __html: SCRIPT }}
		/>
	);
}
