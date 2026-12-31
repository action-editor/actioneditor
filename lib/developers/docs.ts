/**
 * The developer documentation at /developers (src/routes/developers/{-$slug}.tsx):
 * one entry per page, in the order the sidebar shows them. The text of a page
 * is docs/developers/<slug>.md, read through lib/build/repo-files.ts (the
 * folder is listed in `RUNTIME_FILES`, vite.config.mts).
 *
 * A reference page lists the pluggable seams it documents. A seam is a
 * registry, contract or descriptor table whose defining file starts with a
 * `PLUGGABLE SEAM: <name>` header; `name` here is exactly that text, and
 * `file` is that file. test/pluggable-seams.test.ts holds the two together:
 * every header is listed here once and every entry here has its header, each
 * page's Markdown names its seams' files, and docs/PLUGGABLE-SEAMS.md (the
 * index the headers point to) lists the same rows.
 *
 * To add a seam: its header in the defining file, then a `seams` entry on the
 * page it belongs to (or a new page: an entry here and its Markdown file), a
 * section in that page, and a row in docs/PLUGGABLE-SEAMS.md.
 *
 * Pure and browser-safe: no imports.
 */

export type DeveloperDocGroup = "overview" | "guides" | "reference";

export interface DeveloperDocSeam {
	/** Exactly the text after `PLUGGABLE SEAM:` in the defining file's header. */
	name: string;
	/** The defining file, from the repository root. */
	file: string;
}

export interface DeveloperDoc {
	/** The page's address is /developers/<slug>; the overview's slug is "index" and its address /developers. */
	slug: string;
	title: string;
	description: string;
	group: DeveloperDocGroup;
	/** Reference pages only: the seams the page documents. */
	seams?: readonly DeveloperDocSeam[];
}

export const DEVELOPER_DOCS_PATH = "/developers";
export const DEVELOPER_DOCS_DIR = "docs/developers";
/** The slug of the page at /developers itself. */
export const DEVELOPER_DOCS_INDEX = "index";

export const DEVELOPER_DOC_GROUPS: readonly DeveloperDocGroup[] = ["overview", "guides", "reference"];

export const DEVELOPER_DOCS: readonly DeveloperDoc[] = [
	{
		slug: DEVELOPER_DOCS_INDEX,
		title: "Extending Action Editor",
		description:
			"How Action Editor is extended: what a pluggable seam is, the four ways something plugs in, where a plugin-drawn clip renders, and every seam by feature.",
		group: "overview",
	},
	{
		slug: "create-a-plugin",
		title: "Create a plugin",
		description:
			"Write an editor plugin from start to finish: the folder, plugin.json, permissions, what it contributes, a clip kind that draws a text overlay, testing it in the desktop app and submitting it to a site's directory.",
		group: "guides",
	},
	{
		slug: "run-your-own-site",
		title: "Run your own site",
		description:
			"Set up your own install of Action Editor on HighLevel AI Studio: the project, its secrets, the database, the editor's files and the site's settings. Needed only for the server-side seams and to host a plugin directory.",
		group: "guides",
	},
	{
		slug: "editor-plugins",
		title: "Editor plugins",
		description: "The plugin manifest (plugin.json), its permissions and what it contributes, and the broker that checks every call a plugin makes.",
		group: "reference",
		seams: [{ name: "editor plugins, the manifest", file: "lib/desktop/plugin-manifest.ts" }],
	},
	{
		slug: "editor-interface",
		title: "Editor interface",
		description: "The editor's side panels, rail sections and Settings tabs: the lists the layout draws from, and how a plugin hides or replaces a built-in part.",
		group: "reference",
		seams: [
			{ name: "side panels of the editor", file: "packages/actioneditor-editor/editor/panel-registry.ts" },
			{ name: "built-in parts of the editor", file: "packages/actioneditor-editor/editor/builtin-parts.ts" },
			{ name: "rail sections", file: "lib/rail/sections.ts" },
		],
	},
	{
		slug: "clips-and-tracks",
		title: "Clips and tracks",
		description: "Clip kinds, the clips that draw themselves on the graphics track (built-in or from a plugin), and the closed table of track types.",
		group: "reference",
		seams: [
			{ name: "clip kinds", file: "packages/actioneditor-core/src/plugins/registry.ts" },
			{ name: "track types", file: "packages/actioneditor-core/src/types/track-types.ts" },
		],
	},
	{
		slug: "transitions",
		title: "Transitions",
		description: "The cross-clip transition registry: what blends one clip into the next over a cut.",
		group: "reference",
		seams: [{ name: "cross-clip transitions", file: "packages/actioneditor-core/src/video/transition-registry.ts" }],
	},
	{
		slug: "captions",
		title: "Captions",
		description: "Caption looks (data) and caption animations (code): the two registries a caption's style reads.",
		group: "reference",
		seams: [
			{ name: "caption looks", file: "packages/actioneditor-core/src/text/caption-style-registry.ts" },
			{ name: "caption animations", file: "packages/actioneditor-core/src/text/caption-animation-renderer.ts" },
		],
	},
	{
		slug: "text-animations",
		title: "Text animations",
		description: "The text-animation registry: the animations a text clip's preset can name.",
		group: "reference",
		seams: [{ name: "text animations", file: "packages/actioneditor-core/src/text/text-animation-registry.ts" }],
	},
	{
		slug: "presets",
		title: "Presets",
		description: "Preset packs: filter looks, motion, particles, PiP layouts, LUTs, stickers, sounds and export presets as plain data in one JSON file.",
		group: "reference",
		seams: [{ name: "preset packs", file: "packages/actioneditor-core/src/presets/preset-registry.ts" }],
	},
	{
		slug: "fonts",
		title: "Fonts",
		description: "Font packs: families added on top of the built-in catalogue, and where a registered font renders.",
		group: "reference",
		seams: [{ name: "font packs", file: "lib/fonts/font-packs.ts" }],
	},
	{
		slug: "ai",
		title: "AI",
		description: "On-device AI providers (segmentation, face and object detection) and the LLM backends the in-browser engine loads a model in.",
		group: "reference",
		seams: [
			{ name: "on-device AI providers", file: "packages/actioneditor-core/src/ai/provider-registry.ts" },
			{ name: "LLM backends", file: "lib/llm/backends/registry.ts" },
		],
	},
	{
		slug: "players-and-rendering",
		title: "Players and rendering",
		description: "Render anywhere: what a template requires, the 422 a cloud render answers with, and the livestream players that draw plugin clips.",
		group: "reference",
		seams: [
			{ name: "what a template requires, render anywhere", file: "lib/template/requires.ts" },
			{ name: "players that draw plugin clips", file: "packages/actioneditor-editor/services/plugins/player.ts" },
		],
	},
	{
		slug: "livestream",
		title: "Livestream",
		description: "Livestream destinations (RTMP presets) and the kinds of item a playlist can hold.",
		group: "reference",
		seams: [
			{ name: "livestream destinations", file: "lib/livestream/destinations.ts" },
			{ name: "livestream playlist item kinds", file: "lib/livestream/item-kinds.ts" },
		],
	},
	{
		slug: "training-and-community",
		title: "Training and community",
		description: "Where courses and boards come from: the learn sources, the remote sites an owner allows, and course content packs.",
		group: "reference",
		seams: [
			{ name: "training and community sources", file: "lib/learn/sources.ts" },
			{ name: "course content packs", file: "lib/training/pack.ts" },
		],
	},
	{
		slug: "publishing",
		title: "Publishing",
		description: "Social publishers: the contract one vendor's way of posting implements, the list core posts through, and the webhook publisher.",
		group: "reference",
		seams: [{ name: "social publishers", file: "lib/posting/publishers.ts" }],
	},
	{
		slug: "storage",
		title: "Storage",
		description: "Storage providers people connect (Google Drive, Dropbox, S3, Hugging Face) and the account stores an install keeps files in.",
		group: "reference",
		seams: [
			{ name: "storage providers", file: "lib/storage/registry.ts" },
			{ name: "account stores", file: "lib/storage/account/index.ts" },
		],
	},
	{
		slug: "templates",
		title: "Templates",
		description: "Template sources (where new templates come from) and template packs (templates as one JSON file a site's owner approves).",
		group: "reference",
		seams: [
			{ name: "template sources", file: "lib/template/sources/index.ts" },
			{ name: "template packs", file: "lib/template/packs.ts" },
		],
	},
	{
		slug: "selling-runs",
		title: "Selling runs",
		description: "The ways a site is paid for a run on its own machines and AI: steps of HighLevel workflows, and requests of AI agents paid over x402.",
		group: "reference",
		seams: [{ name: "ways to sell a run", file: "lib/site/paid-ways.ts" }],
	},
];

const BY_SLUG = new Map(DEVELOPER_DOCS.map((doc) => [doc.slug, doc]));

export function getDeveloperDoc(slug: string): DeveloperDoc | undefined {
	return BY_SLUG.get(slug);
}

/** A page's address: /developers for the overview, /developers/<slug> for the rest. */
export function developerDocPath(slug: string): string {
	return slug === DEVELOPER_DOCS_INDEX ? DEVELOPER_DOCS_PATH : `${DEVELOPER_DOCS_PATH}/${slug}`;
}

/** The Markdown file of a page, from the repository root. */
export function developerDocFile(slug: string): string {
	return `${DEVELOPER_DOCS_DIR}/${slug}.md`;
}

/** Every seam with the page that documents it, in page order. */
export function developerDocSeams(): { name: string; file: string; slug: string; title: string }[] {
	return DEVELOPER_DOCS.flatMap((doc) => (doc.seams ?? []).map((seam) => ({ ...seam, slug: doc.slug, title: doc.title })));
}
