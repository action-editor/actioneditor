/**
 * Plugins in cloud renders: the owner's rule, and every decision made from it.
 *
 * A clip a plugin draws exists only where that plugin's page runs
 * (lib/template/requires.ts). The one place in the cloud where it can run is
 * a cloud editor: our own editor in Chrome on one of the site's render
 * machines (lib/fleet/browser-editor-replica.ts, the page at /worker).
 * ShotStack is someone else's renderer and never runs plugin code.
 *
 * The owner decides (lib/site/settings.ts):
 * - `pluginCloudRender`, off by default: whether plugins run on the site's
 *   cloud render machines at all;
 * - `pluginCloudRenderPlugins`: the plugins that may, each one version of one
 *   plugin from the site's own directory, fixed by the sha256 of its file.
 *   A new version is a new approval.
 * Both are told to the editor in the site manifest (`plugins.cloudRender`,
 * lib/site/manifest.ts) and read back by {@link cloudRenderRuleFromManifest}.
 *
 * What is decided here, each a pure function:
 * - {@link cloudPluginDecision}: whether every plugin a template's clips
 *   need is approved, and if not, which is missing and why;
 * - {@link renderRoute}: where a render request goes (ShotStack, a cloud
 *   editor, or a 422 that says what is missing). A template that needs a
 *   plugin never goes to ShotStack;
 * - {@link renderAnywhereCheck}: the server's half of "every clip must render
 *   anywhere" (`pluginRenderAnywhere`): a plugin approved for cloud render
 *   counts as rendering anywhere on this site; any other plugin's clip does
 *   not;
 * - {@link pluginDrawsUnderRenderAnywhere}: the editor's half, per plugin.
 *
 * What a plugin may do in a cloud render is not here: the one allow-list is
 * CLOUD_RENDER_PLUGIN_PERMISSIONS (lib/desktop/plugin-permission-sets.ts).
 * The page side, which fetches and starts the approved plugins, is
 * `installForCloudRender` (lib/desktop/browser-plugins.ts) and
 * packages/actioneditor-editor/services/plugins/cloud-render.ts.
 *
 * Pure and browser-safe. Tests: test/plugin-cloud-render.test.ts.
 */
import { isPluginId, isPluginVersion } from "../desktop/plugin-manifest";
import { pluginSha256 } from "../desktop/plugin-link";
import { shortPluginIdOfKind, TEMPLATE_NEEDS_PLUGIN, type TemplateRequirements } from "../template/requires";

/** One approval: this version of this plugin, with this file. */
export interface CloudRenderPlugin {
	id: string;
	version: string;
	/** The sha256 of the approved `.aeplugin` file, as the site's directory names it. */
	sha256: string;
}

export interface CloudRenderRule {
	on: boolean;
	plugins: readonly CloudRenderPlugin[];
}

export const CLOUD_RENDER_OFF: CloudRenderRule = Object.freeze({ on: false, plugins: Object.freeze([]) as readonly CloudRenderPlugin[] });
export const CLOUD_RENDER_PLUGINS_MAX = 50;
/** As the directory's download route accepts (app/api/site/plugins/[id]/download/route.ts). */
const VERSION_MAX = 40;

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The approved list as saved, or undefined when it is not one. Strict, like
 * the other settings: one bad entry refuses the save, so the owner sees it.
 * One version per plugin: an approval is for one version.
 */
export function parseCloudRenderPlugins(raw: unknown): CloudRenderPlugin[] | undefined {
	if (!Array.isArray(raw) || raw.length > CLOUD_RENDER_PLUGINS_MAX) return undefined;
	const out: CloudRenderPlugin[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!isRecord(item)) return undefined;
		// Lower case only, as the directory writes it: the list is compared by text.
		const sha256 = typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256) ? pluginSha256(item.sha256) : null;
		if (!isPluginId(item.id) || item.id.length > 100 || !isPluginVersion(item.version) || item.version.length > VERSION_MAX || !sha256) return undefined;
		if (seen.has(item.id)) return undefined;
		seen.add(item.id);
		out.push({ id: item.id, version: item.version, sha256 });
	}
	return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The rule in a site manifest's text (`plugins.cloudRender`), or null when the manifest does not say. */
export function cloudRenderRuleFromManifest(text: string): CloudRenderRule | null {
	try {
		const data = JSON.parse(text) as { plugins?: { cloudRender?: unknown } } | null;
		const rule = data?.plugins?.cloudRender;
		if (!isRecord(rule) || typeof rule.on !== "boolean") return null;
		const plugins = parseCloudRenderPlugins(rule.plugins);
		// A list that cannot be read approves nothing.
		return { on: rule.on && plugins !== undefined, plugins: plugins ?? [] };
	} catch {
		return null;
	}
}

/** A plugin's id as a clip kind carries it: dots as dashes (`pluginClipKindId`, lib/desktop/plugin-manifest.ts). */
export function kindOwnerOfPlugin(id: string): string {
	return id.replace(/\./g, "-");
}

/** The approvals for the plugin a clip kind names. Two ids can share a kind owner (a dash is saved as a dot is); both are then the owner's choice. */
export function approvedForKindOwner(rule: CloudRenderRule, owner: string): CloudRenderPlugin[] {
	if (!rule.on) return [];
	return rule.plugins.filter((plugin) => kindOwnerOfPlugin(plugin.id) === owner);
}

/** Whether this exact version of this plugin is approved for cloud render. */
export function isApprovedForCloudRender(rule: CloudRenderRule, plugin: { id: string; version: string; sha256?: string | null }): boolean {
	if (!rule.on) return false;
	return rule.plugins.some((p) => p.id === plugin.id && p.version === plugin.version && (plugin.sha256 == null || p.sha256 === plugin.sha256));
}

export type CloudPluginReason =
	/** The owner has not switched cloud plugin render on. */
	| "off"
	/** A plugin the template needs is not on the approved list. */
	| "not-approved"
	/** A clip names a kind no plugin could own (not `plugin-<id>/<kind>`), so nothing can be approved for it. */
	| "unknown-kind";

export type CloudPluginDecision =
	/** `plugins`: the approved plugins to load, and only those. Empty when the template needs none. */
	| { ok: true; plugins: CloudRenderPlugin[] }
	| { ok: false; reason: CloudPluginReason; /** Kind owners (plugin ids, dots as dashes) that are not approved. */ missing: string[]; /** Kinds no plugin owns. */ unknownKinds: string[]; message: string };

function listed(items: readonly string[]): string {
	return items.slice(0, 5).join(", ") + (items.length > 5 ? ` and ${items.length - 5} more` : "");
}

/**
 * Whether a cloud editor may render this template: every plugin its clips
 * need must be approved. Names what is missing when not.
 */
export function cloudPluginDecision(requires: Pick<TemplateRequirements, "clipKinds">, rule: CloudRenderRule): CloudPluginDecision {
	if (requires.clipKinds.length === 0) return { ok: true, plugins: [] };
	const owners = new Set<string>();
	const unknownKinds: string[] = [];
	for (const kind of requires.clipKinds) {
		const owner = shortPluginIdOfKind(kind);
		if (owner) owners.add(owner);
		else unknownKinds.push(kind);
	}
	if (!rule.on) {
		return {
			ok: false,
			reason: "off",
			missing: [...owners].sort(),
			unknownKinds,
			message: `This template has clips a plugin draws (${listed(requires.clipKinds)}). Cloud plugin render is off on this site, so it cannot be rendered in the cloud: export it in the editor with the plugin installed, or remove the clips. The site's owner can switch cloud plugin render on in Site settings.`,
		};
	}
	if (unknownKinds.length > 0) {
		return {
			ok: false,
			reason: "unknown-kind",
			missing: [],
			unknownKinds,
			message: `This template has clips of a kind no plugin can be approved for (${listed(unknownKinds)}). It cannot be rendered in the cloud: remove the clips.`,
		};
	}
	const plugins: CloudRenderPlugin[] = [];
	const missing: string[] = [];
	for (const owner of [...owners].sort()) {
		const approved = approvedForKindOwner(rule, owner);
		if (approved.length === 0) missing.push(owner);
		else plugins.push(...approved);
	}
	if (missing.length > 0) {
		return {
			ok: false,
			reason: "not-approved",
			missing,
			unknownKinds: [],
			message: `This template has clips drawn by ${missing.length === 1 ? "a plugin that is" : "plugins that are"} not approved for cloud render on this site (${listed(missing)}). Export it in the editor with the plugin installed, remove the clips, or ask the site's owner to approve the plugin in Site settings.`,
		};
	}
	return { ok: true, plugins };
}

/** What kind of renderer a request is for. */
export type RenderTarget =
	/** ShotStack's API: never runs plugin code. */
	| "shotstack"
	/** Our editor on a cloud render machine: runs approved plugins. */
	| "cloud-editor";

export type RenderRoute =
	| { to: "shotstack" }
	/** `plugins`: what the cloud editor loads before it renders. */
	| { to: "cloud-editor"; plugins: CloudRenderPlugin[] }
	| { to: "refuse"; status: 422; code: typeof TEMPLATE_NEEDS_PLUGIN; reason: CloudPluginReason | "shotstack-cannot"; message: string };

/**
 * Where a render request goes.
 * - A template that needs no plugin goes where it was asked to go.
 * - One that needs a plugin never goes to ShotStack. With cloud plugin
 *   render on and every needed plugin approved it goes to a cloud editor,
 *   when this kind of request has such a path (`cloudEditorPath`); when it
 *   has none, it is refused with where it can be rendered.
 * - Otherwise it is refused, saying which plugin is not approved or that
 *   cloud plugin render is off.
 */
export function renderRoute(requires: Pick<TemplateRequirements, "clipKinds">, rule: CloudRenderRule, request: { target: RenderTarget; cloudEditorPath: boolean }): RenderRoute {
	if (requires.clipKinds.length === 0) return request.target === "shotstack" ? { to: "shotstack" } : { to: "cloud-editor", plugins: [] };
	const decision = cloudPluginDecision(requires, rule);
	if (!decision.ok) return { to: "refuse", status: 422, code: TEMPLATE_NEEDS_PLUGIN, reason: decision.reason, message: decision.message };
	if (request.target === "cloud-editor" || request.cloudEditorPath) return { to: "cloud-editor", plugins: decision.plugins };
	return {
		to: "refuse",
		status: 422,
		code: TEMPLATE_NEEDS_PLUGIN,
		reason: "shotstack-cannot",
		message: `This template has clips a plugin draws (${listed(requires.clipKinds)}). ShotStack cannot run plugins, so it is not sent there. The plugin is approved for cloud render on this site: render it with the editor's own render (template_render_video, or Export in the editor) instead.`,
	};
}

/** Thrown where a render path refuses on {@link renderRoute}'s answer. Carries the same `code` and `status` as `TemplateNeedsPluginError`. */
export class RenderRouteRefused extends Error {
	readonly code = TEMPLATE_NEEDS_PLUGIN;
	readonly status = 422;
	constructor(
		message: string,
		readonly reason: CloudPluginReason | "shotstack-cannot",
	) {
		super(message);
		this.name = "RenderRouteRefused";
	}
}

export const RENDER_ANYWHERE_REQUIRED = "RENDER_ANYWHERE_REQUIRED";

/**
 * The server's half of "every clip must render anywhere"
 * (`pluginRenderAnywhere`): what a template that is being saved, published
 * or sent to render is told. Null when the owner does not ask, or when every
 * plugin its clips need is approved for cloud render (such a plugin renders
 * anywhere on this site: in the editor and on its cloud machines).
 */
export function renderAnywhereCheck(
	requires: Pick<TemplateRequirements, "clipKinds">,
	site: { renderAnywhere: boolean; cloudRender: CloudRenderRule },
): { code: typeof RENDER_ANYWHERE_REQUIRED; missing: string[]; clipKinds: string[]; message: string } | null {
	if (!site.renderAnywhere || requires.clipKinds.length === 0) return null;
	const decision = cloudPluginDecision(requires, site.cloudRender);
	if (decision.ok) return null;
	const why =
		decision.reason === "off"
			? "no plugin is approved for cloud render here"
			: decision.reason === "unknown-kind"
				? `no plugin can be approved for ${listed(decision.unknownKinds)}`
				: `${listed(decision.missing)} ${decision.missing.length === 1 ? "is" : "are"} not approved for cloud render here`;
	return {
		code: RENDER_ANYWHERE_REQUIRED,
		missing: decision.missing,
		clipKinds: [...requires.clipKinds],
		message: `This site requires every clip to render anywhere, and this template has clips a plugin draws (${listed(requires.clipKinds)}): ${why}. Remove the clips, or ask the site's owner to approve the plugin for cloud render.`,
	};
}

/**
 * The editor's half, per plugin: whether this plugin may draw clips while the
 * open site asks that every clip render anywhere. Only one approved for
 * cloud render, at the version that is running.
 */
export function pluginDrawsUnderRenderAnywhere(site: { required: boolean; cloudRender?: CloudRenderRule | null }, plugin: { id: string; version?: string | null }): boolean {
	if (!site.required) return true;
	if (!site.cloudRender || typeof plugin.version !== "string") return false;
	return isApprovedForCloudRender(site.cloudRender, { id: plugin.id, version: plugin.version });
}
