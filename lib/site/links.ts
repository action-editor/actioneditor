/**
 * The site's download and "other places to run it" links, set in /admin →
 * Links and shown as icons in the account panel (bottom-right corner of the
 * editor, packages/actioneditor-editor/editor/AccountHub.tsx).
 *
 * Saved as the `links` site setting (lib/site/settings.ts) and published in
 * the site's manifest (`links`, lib/site/manifest.ts), which is how the
 * editor, guests included, reads them. A link left empty is not shown.
 *
 * The desktop entries follow what .github/workflows/build-desktop.yml builds:
 * Mac Apple silicon (arm64), Mac Intel (x64), Windows x64, Linux x64 as an
 * AppImage and a .deb.
 */

export const SITE_LINK_IDS = [
	"wordpress",
	"claudeArtifact",
	"macArm64",
	"macIntel",
	"windows",
	"linuxAppImage",
	"linuxDeb",
	"hfGpuSpace",
	"hfCpuSpace",
] as const;

export type SiteLinkId = (typeof SITE_LINK_IDS)[number];

/** The ones that download the desktop app. */
export const DESKTOP_LINK_IDS: readonly SiteLinkId[] = ["macArm64", "macIntel", "windows", "linuxAppImage", "linuxDeb"];

/** Only the links that are set, each an https address. */
export type SiteLinks = Partial<Record<SiteLinkId, string>>;

/**
 * The links the Claude artifact shows. It has no internet, so it cannot read
 * them from a site's manifest: they are written here and come with each
 * publish. Each one names the latest release, not a version, so it stays good
 * when the desktop app or the WordPress plugin ships again. The desktop
 * entries share the desktop release page (its installers carry the version in
 * their names), which works while the project's repository publishes only
 * desktop releases.
 */
const DESKTOP_RELEASE = "https://github.com/action-editor/actioneditor/releases/latest";
export const ARTIFACT_SITE_LINKS: SiteLinks = {
	wordpress: "https://github.com/action-editor/action-editor-wp/releases/latest",
	macArm64: DESKTOP_RELEASE,
	windows: DESKTOP_RELEASE,
	linuxAppImage: DESKTOP_RELEASE,
	hfGpuSpace: "https://huggingface.co/spaces/actioneditor/action-editor-studio",
	hfCpuSpace: "https://huggingface.co/spaces/actioneditor/action-editor-worker",
};

/** In the artifact a desktop link opens the release page, so it is named by system alone. */
export const ARTIFACT_LINK_LABELS: Partial<Record<SiteLinkId, "macApp" | "linuxApp">> = {
	macArm64: "macApp",
	linuxAppImage: "linuxApp",
};

/** The owner page's labels (English, like the other owner tabs). */
export const SITE_LINK_LABELS: Readonly<Record<SiteLinkId, { label: string; hint: string }>> = {
	wordpress: { label: "WordPress plugin", hint: "The plugin's page on WordPress.org, or its download." },
	claudeArtifact: { label: "Claude Artifact", hint: "The shared claude.ai/artifact/… link people install from." },
	macArm64: { label: "Mac app (Apple silicon)", hint: "The arm64 .dmg, for M1 and later Macs." },
	macIntel: { label: "Mac app (Intel)", hint: "The x64 .dmg, for Intel Macs." },
	windows: { label: "Windows app", hint: "The x64 installer (.exe)." },
	linuxAppImage: { label: "Linux app (AppImage)", hint: "The x64 .AppImage, runs on most distributions." },
	linuxDeb: { label: "Linux app (.deb)", hint: "The x64 .deb, for Debian and Ubuntu." },
	hfGpuSpace: { label: "Hugging Face GPU Space", hint: "huggingface.co/spaces/… for the GPU Space." },
	hfCpuSpace: { label: "Hugging Face CPU Space", hint: "huggingface.co/spaces/… for the free CPU Space." },
};

const MAX_URL = 500;

/** Pure: an https address, trimmed, or null when it is not one. */
export function cleanSiteLink(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const v = raw.trim();
	if (!v || v.length > MAX_URL) return null;
	try {
		const url = new URL(v);
		return url.protocol === "https:" ? url.toString() : null;
	} catch {
		return null;
	}
}

/**
 * Pure: the links in `raw`, or undefined when one that is set is not an https
 * address (the save is refused so the owner sees it). Empty strings and nulls
 * clear a link; unknown keys are dropped.
 */
export function sanitizeSiteLinks(raw: unknown): SiteLinks | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: SiteLinks = {};
	for (const id of SITE_LINK_IDS) {
		const v = (raw as Record<string, unknown>)[id];
		if (v === undefined || v === null || (typeof v === "string" && !v.trim())) continue;
		const url = cleanSiteLink(v);
		if (!url) return undefined;
		out[id] = url;
	}
	return out;
}

/** Pure: the links a manifest gives, bad entries dropped (a reader never refuses). */
export function siteLinksFromManifest(raw: unknown): SiteLinks {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: SiteLinks = {};
	for (const id of SITE_LINK_IDS) {
		const url = cleanSiteLink((raw as Record<string, unknown>)[id]);
		if (url) out[id] = url;
	}
	return out;
}
