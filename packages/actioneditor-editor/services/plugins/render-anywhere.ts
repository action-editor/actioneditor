/**
 * "Every clip must render anywhere" (the site owner's `pluginRenderAnywhere`,
 * stated in the site manifest as `plugins.renderAnywhere`).
 *
 * A clip a plugin draws exists only where that plugin runs: not on our render
 * machines, not on ShotStack, not for someone who opens the template without
 * the plugin. An owner who cannot have that switches the setting on, and from
 * then on no plugin draws clips while that site holds the open work:
 * `clips.onRender` is refused with a sentence that says so, so the kind is
 * never offered, and clips made before are the same labelled boxes as for any
 * missing kind. Clip kinds built into the editor are not plugins and stay.
 *
 * One exception: a plugin the owner approved for cloud render
 * (`plugins.cloudRender` in the manifest, lib/site/plugin-cloud-render.ts).
 * Its clips render in the editor and on the site's cloud render machines, so
 * on that site it counts as rendering anywhere and keeps drawing, at the
 * approved version only (`pluginDrawsHere`).
 *
 * The site is the one the desktop app signs in to, or this page's own in a
 * site's web editor. The editor published as an artifact has no site and is
 * never held. A manifest that cannot be read leaves what was read last;
 * before anything was read, nothing is held (as for the plugin policy).
 *
 * The rule passes through these files, which change together
 * (docs/PLUGGABLE-SEAMS.md, "what a template requires"):
 * - the owner's setting `pluginRenderAnywhere` (lib/site/settings.ts: the
 *   type, the default and the parser; the owner's page is
 *   app/(workspace)/workspace/settings/site/site-client.tsx);
 * - the site manifest's `plugins.renderAnywhere` (lib/site/manifest.ts);
 * - `pluginRenderAnywhereFromManifest` and `renderAnywhereSentence`
 *   (lib/desktop/plugin-allow.ts), which read it back and word the refusal;
 * - the readers: this file for the editor (`clips.onRender` in ./handlers.ts,
 *   the player in ./player.ts, the font pickers through
 *   lib/fonts/use-font-categories.ts), and lib/desktop/browser-plugins.ts for
 *   what a browser page installs by itself (`installForClipKinds`).
 * A new thing that exists only where a plugin or a pack is installed asks
 * `renderAnywhere()` before it is offered, as fonts do below; it does not
 * read the manifest again on its own. The server's half of the rule, for an
 * edit already saved with such a clip, is `renderAnywhereCheck`
 * (lib/site/plugin-cloud-render.ts, called through
 * lib/site/plugin-cloud-render-server.ts); a ShotStack render refuses such a
 * clip whatever the setting says (lib/template/requires.ts).
 * Tests: test/site-render-anywhere.test.ts, test/font-packs-template.test.ts,
 * test/plugin-cloud-render.test.ts.
 */
import { desktopBridge } from "@/lib/desktop/bridge";
import { browserPluginsOnSite } from "@/lib/desktop/browser-plugins-switch";
import { pluginRenderAnywhereFromManifest } from "@/lib/desktop/plugin-allow";
import { CLOUD_RENDER_OFF, type CloudRenderRule, cloudRenderRuleFromManifest, pluginDrawsUnderRenderAnywhere } from "@/lib/site/plugin-cloud-render";

const EVERY_MS = 10 * 60 * 1000;

export interface RenderAnywhere {
	required: boolean;
	/** The site's host, for the sentence. */
	site: string;
	/** The plugins the owner approved for cloud render: these keep drawing while `required` is on. Absent: none. */
	cloudRender?: CloudRenderRule;
}

/** Whether this plugin may draw clips under the rule as read: always when it is off, else only one approved for cloud render at this version. */
export function pluginDrawsHere(rule: RenderAnywhere | null, plugin: { id: string; version?: string | null }): boolean {
	return !rule || pluginDrawsUnderRenderAnywhere(rule, plugin);
}

let read: { at: number; origin: string; value: RenderAnywhere } | null = null;
let reading: Promise<RenderAnywhere> | null = null;

/** The site whose rule applies here, or null where there is none. */
function workSite(): string | null {
	if (typeof window === "undefined") return null;
	const desktop = desktopBridge()?.site?.current;
	if (typeof desktop === "string" && /^https?:\/\//.test(desktop)) return desktop.replace(/\/+$/, "");
	return browserPluginsOnSite() ? location.origin : null;
}

function hostOf(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
}

/** What the open site asks, read at most every ten minutes. Never rejects. */
export function renderAnywhere(): Promise<RenderAnywhere> {
	const origin = workSite();
	if (!origin) return Promise.resolve({ required: false, site: "" });
	if (read && read.origin === origin && Date.now() - read.at < EVERY_MS) return Promise.resolve(read.value);
	reading ??= (async () => {
		const before = read?.origin === origin ? read.value : null;
		let required = before?.required ?? false;
		let cloudRender = before?.cloudRender ?? CLOUD_RENDER_OFF;
		try {
			const res = await fetch(`${origin}/.well-known/action-editor`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000) });
			if (res.ok) {
				const text = await res.text();
				required = pluginRenderAnywhereFromManifest(text) ?? required;
				cloudRender = cloudRenderRuleFromManifest(text) ?? cloudRender;
			}
		} catch {
			/* the last answer stands */
		}
		const value = { required, site: hostOf(origin), cloudRender };
		read = { at: Date.now(), origin, value };
		return value;
	})().finally(() => {
		reading = null;
	});
	return reading;
}

/** What was read last, without asking: for a check that cannot wait. */
export function renderAnywhereNow(): RenderAnywhere | null {
	return read?.value ?? null;
}

/** For tests. */
export function forgetRenderAnywhere(): void {
	read = null;
	reading = null;
}

/**
 * The same rule for fonts: a font pack's family that no other renderer could
 * fetch is not offered while the rule is on (lib/fonts/font-packs.ts, used by
 * the pickers through lib/fonts/use-font-categories.ts).
 */
export { fontBlockedByRenderAnywhere } from "@/lib/fonts/font-packs";
