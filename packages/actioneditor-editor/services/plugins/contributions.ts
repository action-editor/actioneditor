/**
 * What a plugin adds to the editor's menus from its plugin.json alone: caption
 * looks, text animations, caption animations, transitions, fonts, presets and
 * livestream destinations (`PLUGIN_DATA_CONTRIBUTIONS` in
 * lib/desktop/plugin-manifest.ts, whose header is the manifest seam's).
 *
 * All of it is data. Nothing here runs a plugin's code and nothing waits for
 * its page: the broker (./broker.ts) hands this file the app's list of
 * plugins each time it reads it, and this file makes the registries match.
 *
 * - A plugin's data is registered while the plugin is switched on, is not
 *   blocked and holds the `editor.presets` grant (`pluginAddsData`). Switched
 *   off, removed, blocked, or the grant taken back: all of it is taken out
 *   again, with the functions kept here per plugin.
 * - Every id is `plugin-<plugin id, dots as dashes>/<name>`
 *   (`pluginContributionId`), so no plugin can take a built-in's id or
 *   another plugin's. The preset pack is `plugin-<…>.presets`, which makes
 *   that same prefix the owner of its presets.
 * - The manifest checked shape, count and size. What is inside a `style`, a
 *   `spec` or `presets` is checked here, by the registry's own parser and by
 *   nothing else. One entry that is refused is left out, with a line in the
 *   plugin's log saying why (as for a clip kind that could not draw); the
 *   others are still added.
 * - A manifest that changed (an update, a reload) is registered afresh: the
 *   old entries are taken out first, so an id is never "already registered".
 *
 * In a livestream player (`player: true`, from `clipKindsOnly` in the broker)
 * only what a saved template can name is registered: caption looks, the
 * three kinds of animation and transition, and fonts. Presets and stream
 * destinations are menus of the editor, which a player does not have.
 *
 * To add a family: a key in PLUGIN_DATA_CONTRIBUTIONS and its reader in the
 * manifest (its header lists the rest), then one block in `register` below
 * that calls the family's own registry, and a row in FAMILY_WORDS.
 *
 * Tests: test/plugin-contributions.test.ts.
 */
import {
	type CaptionStyle,
	parseCaptionAnimationSpec,
	parseTextAnimationSpec,
	parseTransitionSpec,
	registerCaptionAnimationSpec,
	registerCaptionStyle,
	registerTextAnimationSpec,
	registerTransitionSpec,
	unregisterCaptionStyle,
} from "@actioneditor/core";
import {
	type PluginContributes,
	type PluginDataContribution,
	type PluginDeclaredSpec,
	PLUGIN_DATA_CONTRIBUTIONS,
	pluginAddsData,
	pluginContributionId,
	pluginContributionOwner,
} from "@/lib/desktop/plugin-manifest";
import { allFonts, isFetchableFontUrl, isSafeFontFamilyName, registerFontPack, unregisterFontPack } from "@/lib/fonts/font-packs";
import { registerStreamDestination, type StreamProtocol } from "@/lib/livestream/destinations";

/** What the app lists for each plugin: only the parts read here. */
export interface PluginContributionSource {
	id: string;
	name: string;
	version?: string;
	author?: string;
	enabled: boolean;
	grants: readonly string[];
	blocked?: unknown;
	contributes?: PluginContributes | null;
}

export interface PluginContributionOptions {
	/** A livestream player: only what a saved template can name is registered. */
	player?: boolean;
	/** Where a refusal is written: the plugin's log in the Plugins tab. */
	log?: (pluginId: string, level: "warn" | "error", text: string) => void;
}

/** The families a player registers: the ones a saved template can name. */
export const PLAYER_DATA_CONTRIBUTIONS: readonly PluginDataContribution[] = ["captionStyles", "fonts", "textAnimations", "captionAnimations", "transitions"];

/** How a family is named in a log line. English, like the rest of a plugin's log. */
const FAMILY_WORDS: Record<PluginDataContribution, string> = {
	captionStyles: "caption look",
	presets: "presets",
	fonts: "font",
	streamDestinations: "stream destination",
	textAnimations: "text animation",
	captionAnimations: "caption animation",
	transitions: "transition",
};

interface Registered {
	/** What was registered, as text: the same text means nothing to do. */
	signature: string;
	undo: Array<() => void>;
	/** The ids in the registries now, by family. For the Plugins tab and tests. */
	ids: Partial<Record<PluginDataContribution, string[]>>;
}

const registered = new Map<string, Registered>();

/** The id of the preset pack a plugin's `contributes.presets` is installed as. */
export function pluginPresetPackId(pluginId: string): string {
	return `${pluginContributionOwner(pluginId)}.presets`;
}

/** The id of the font pack a plugin's `contributes.fonts` is registered as. */
export function pluginFontPackId(pluginId: string): string {
	return pluginContributionId(pluginId, "fonts");
}

/** A pack's version is three numbers; a plugin's may end in `-beta.1`. */
function packVersion(version: string | undefined): string {
	return /^\d{1,5}\.\d{1,5}\.\d{1,5}/.exec(version ?? "")?.[0] ?? "1.0.0";
}

function words(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function unregister(pluginId: string): void {
	const entry = registered.get(pluginId);
	if (!entry) return;
	registered.delete(pluginId);
	for (const fn of entry.undo.reverse()) {
		try {
			fn();
		} catch {
			/* nothing to do about an entry that will not go */
		}
	}
}

async function register(info: PluginContributionSource, families: readonly PluginDataContribution[], signature: string, options: PluginContributionOptions): Promise<Registered> {
	const entry: Registered = { signature, undo: [], ids: {} };
	const contributes = info.contributes ?? {};
	const wants = (family: PluginDataContribution) => families.includes(family);
	const added = (family: PluginDataContribution, id: string, undo: () => void) => {
		entry.undo.push(undo);
		(entry.ids[family] ??= []).push(id);
	};
	const skipped = (family: PluginDataContribution, name: string, error: unknown) => {
		options.log?.(info.id, "warn", `The ${FAMILY_WORDS[family]} "${name}" was not added: ${words(error)}`);
	};

	if (wants("captionStyles")) {
		for (const look of contributes.captionStyles ?? []) {
			const id = pluginContributionId(info.id, look.name);
			try {
				// The registry checks the id, the label, that the style is plain data and its size.
				registerCaptionStyle({ id, label: look.label, style: look.style as unknown as CaptionStyle });
				added("captionStyles", id, () => unregisterCaptionStyle(id));
			} catch (error) {
				skipped("captionStyles", look.name, error);
			}
		}
	}

	// The three families whose entries are a `spec`: read by the family's own parser, then compiled by the host.
	const declared = <T>(
		family: "textAnimations" | "captionAnimations" | "transitions",
		parse: (raw: unknown) => { ok: true; spec: T } | { ok: false; error: string },
		add: (id: string, label: string, spec: T) => () => void,
	) => {
		if (!wants(family)) return;
		for (const item of (contributes[family] ?? []) as PluginDeclaredSpec[]) {
			const id = pluginContributionId(info.id, item.name);
			try {
				const parsed = parse(item.spec);
				if (!parsed.ok) throw new Error(parsed.error);
				added(family, id, add(id, item.label, parsed.spec));
			} catch (error) {
				skipped(family, item.name, error);
			}
		}
	};
	declared("textAnimations", parseTextAnimationSpec, registerTextAnimationSpec);
	declared("captionAnimations", parseCaptionAnimationSpec, registerCaptionAnimationSpec);
	declared("transitions", parseTransitionSpec, registerTransitionSpec);

	if (wants("fonts") && (contributes.fonts?.length ?? 0) > 0) {
		// The font registry takes a pack whole or not at all, so each font is weighed first by its own
		// tests: a safe name, an https file, a family nothing else has.
		const taken = new Set(allFonts().map((family) => family.toLowerCase()));
		const fonts: Array<{ family: string; src: string }> = [];
		for (const font of contributes.fonts ?? []) {
			if (!isSafeFontFamilyName(font.family)) skipped("fonts", font.family, "a font's family is letters and digits with single spaces, dots, hyphens or underscores between them.");
			else if (!isFetchableFontUrl(font.src)) skipped("fonts", font.family, "a font's file must be an https address.");
			else if (taken.has(font.family.toLowerCase())) skipped("fonts", font.family, "the editor already has a font of that name.");
			else {
				taken.add(font.family.toLowerCase());
				fonts.push({ family: font.family, src: font.src });
			}
		}
		if (fonts.length > 0) {
			const id = pluginFontPackId(info.id);
			try {
				registerFontPack({ id, name: info.name, fonts });
				entry.undo.push(() => unregisterFontPack(id));
				entry.ids.fonts = fonts.map((font) => font.family);
			} catch (error) {
				skipped("fonts", info.name, error);
			}
		}
	}

	if (wants("streamDestinations")) {
		for (const item of contributes.streamDestinations ?? []) {
			const id = pluginContributionId(info.id, item.name);
			try {
				// Data only: a plugin's destination has no `validateKey`, which is code.
				const undo = registerStreamDestination({
					id,
					label: item.label,
					ingest: { url: item.ingest.url, protocol: item.ingest.protocol as StreamProtocol, requiresTls: item.ingest.requiresTls },
					keyHelp: { ...item.keyHelp },
					...(item.limits ? { limits: { ...item.limits } } : {}),
				});
				added("streamDestinations", id, undo);
			} catch (error) {
				skipped("streamDestinations", item.name, error);
			}
		}
	}

	if (wants("presets") && contributes.presets && Object.values(contributes.presets).some((list) => list.length > 0)) {
		try {
			// Fetched when a plugin brings presets: the pack's parser reaches every preset family's engine.
			const { installPresetPack, parsePresetPack, PRESET_PACK_VERSION, uninstallPresetPack } = await import("@/lib/presets/pack");
			const id = pluginPresetPackId(info.id);
			// The plugin is the pack: its id is the owner, its name, author and version are the plugin's.
			const parsed = parsePresetPack({
				...contributes.presets,
				packVersion: PRESET_PACK_VERSION,
				id,
				name: info.name,
				author: info.author?.trim() || info.name,
				version: packVersion(info.version),
			});
			if (!parsed.ok) throw new Error(parsed.error);
			// A pack left from a page that did not stop cleanly would refuse this one as "already installed".
			uninstallPresetPack(id);
			const done = installPresetPack(parsed.pack);
			if (!done.ok) throw new Error(done.error);
			entry.undo.push(() => uninstallPresetPack(id));
			entry.ids.presets = Object.values(done.pack)
				.filter((value): value is Array<{ id: string }> => Array.isArray(value))
				.flatMap((list) => list.map((preset) => preset.id));
		} catch (error) {
			options.log?.(info.id, "warn", `The presets were not added: ${words(error)}`);
		}
	}
	return entry;
}

let working: Promise<void> = Promise.resolve();

/**
 * Make the registries match the app's list of plugins. Called by the broker
 * each time it reads the list; one call finishes before the next starts.
 * Never rejects.
 */
export function syncPluginContributions(list: readonly PluginContributionSource[], options: PluginContributionOptions = {}): Promise<void> {
	const run = working.then(() => syncNow(list, options));
	working = run.catch(() => undefined);
	return working;
}

async function syncNow(list: readonly PluginContributionSource[], options: PluginContributionOptions): Promise<void> {
	const families = options.player ? PLAYER_DATA_CONTRIBUTIONS : PLUGIN_DATA_CONTRIBUTIONS;
	const wanted = new Map<string, { info: PluginContributionSource; signature: string }>();
	for (const info of list) {
		if (!pluginAddsData(info)) continue;
		const data = Object.fromEntries(families.map((family) => [family, info.contributes?.[family]]));
		wanted.set(info.id, { info, signature: JSON.stringify([info.name, info.author ?? "", info.version ?? "", data]) });
	}
	// Off, removed, blocked, the grant taken back, or a manifest that changed: out first.
	for (const [id, entry] of [...registered]) {
		if (wanted.get(id)?.signature !== entry.signature) unregister(id);
	}
	for (const [id, { info, signature }] of wanted) {
		if (registered.has(id)) continue;
		try {
			registered.set(id, await register(info, families, signature, options));
		} catch (error) {
			options.log?.(id, "error", `What this plugin adds to the editor's menus could not be added: ${words(error)}`);
		}
	}
}

/** Take every plugin's data out: the broker stopped. */
export function clearPluginContributions(): Promise<void> {
	return syncPluginContributions([]);
}

/** The ids a plugin has in the registries now, by family (fonts by family name). Empty when it has none. */
export function pluginContributionsOf(pluginId: string): Partial<Record<PluginDataContribution, string[]>> {
	return registered.get(pluginId)?.ids ?? {};
}
