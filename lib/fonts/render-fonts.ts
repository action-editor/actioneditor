/**
 * Fonts for a render in this page: what the open project really draws with,
 * loaded and waited for before a still or a video is drawn.
 *
 * The families come from the live TitleEngine. The project store's
 * `textClips` is a copy taken when the template loaded, so a font set during
 * the session (createTextClip and style edits touch only the engine) was never
 * requested, and the hidden editor session an MCP client drives, which mounts
 * no preview to fetch stylesheets as a side effect, drew every still in the
 * fallback face.
 *
 * A font that will not load does not stop the render: a video in a fallback
 * face is still wanted. The families that failed are returned so the caller
 * can say so (`fontsMissing` in tool results).
 *
 * Text inside an SVG or HTML graphic is drawn as an image of the markup, and
 * an SVG image cannot use the page's fonts, only ones installed on the
 * computer. Its families are loaded here like a title's, so a template's own
 * file is matched to them and an unknown name is told apart, and then inlined
 * into the markup (markup-fonts.ts), which the engine's SVG draw puts in.
 */

import { bakedMarkupFontsMissing, htmlClipMarkup, markupFontUse, prepareMarkupFonts } from "@/lib/fonts/markup-fonts";
import {
	type CustomFont,
	ensureRenderFonts,
	type RenderFontSource,
} from "@/lib/fonts/web-fonts";

interface ProjectLike {
	timeline?: { subtitles?: RenderFontSource["subtitles"] };
	_shotstack?: {
		fonts?: ReadonlyArray<CustomFont> | null;
		textClipData?: Record<string, Record<string, unknown> | null | undefined> | null;
		merge?: ReadonlyArray<{ find?: string; replace?: string }> | null;
		htmlClipData?: Record<string, Record<string, unknown> | null | undefined> | null;
	} | null;
}

/** The project's HTML clips as the markup they are baked from (the editor host's HTML → PNG step). */
function htmlClipMarkups(project: ProjectLike | null | undefined): string[] {
	const text = (v: unknown) => (typeof v === "string" ? v : "");
	return Object.values(project?._shotstack?.htmlClipData ?? {}).map((record) =>
		htmlClipMarkup(text(record?.html), text(record?.css)),
	);
}

/** A graphic's families, weights and text in the shape ensureRenderFonts reads a title in. */
function graphicTextClips(markups: readonly string[]): NonNullable<RenderFontSource["textClips"]> {
	return markups.flatMap((markup) => {
		const use = markupFontUse(markup);
		return use.families.flatMap((fontFamily) =>
			use.weights.map((fontWeight) => ({ text: use.text, style: { fontFamily, fontWeight } })),
		);
	});
}

/** Load the open project's fonts; returns the families that did not load. Never throws. */
export async function ensureLiveProjectFonts(
	project?: ProjectLike | null,
	opts?: { timeoutMs?: number },
): Promise<string[]> {
	try {
		const open =
			project ??
			((await import("@/packages/actioneditor-editor/stores/project-store")).useProjectStore.getState()
				.project as ProjectLike | null);
		// The export engine draws text from this singleton (video-engine.ts
		// getActiveTextClips), so these are exactly the clips the frame will show,
		// and its SVG graphics from the graphics engine's.
		const { graphicsEngine, titleEngine } = await import("@actioneditor/core");
		const markups = [
			...new Set(
				graphicsEngine
					.getAllSVGClips()
					.map((clip) => clip.svgContent)
					.filter((markup): markup is string => typeof markup === "string" && markup.length > 0),
			),
		];
		const { missing: unloaded } = await ensureRenderFonts(
			{
				textClips: [...titleEngine.getAllTextClips(), ...graphicTextClips(markups)],
				subtitles: open?.timeline?.subtitles ?? [],
				customFonts: open?._shotstack?.fonts ?? [],
			},
			opts,
		);
		// Inlined before the first frame, so no frame changes face part way.
		const unfit = (await Promise.all(markups.map((markup) => prepareMarkupFonts(markup, opts)))).flat();
		// An HTML clip became a PNG when the template opened; what it lacked then, it still lacks.
		const missing = [...new Set([...unloaded, ...unfit, ...bakedMarkupFontsMissing(htmlClipMarkups(open))])];
		if (missing.length > 0) {
			console.warn("[fonts] not loaded, rendering with fallbacks:", missing.join(", "));
		}
		return missing;
	} catch (err) {
		console.warn("[fonts] could not load fonts; rendering with fallbacks:", err);
		return [];
	}
}

/**
 * Load the fonts a template's saved titles and captions name, before anything
 * measures them. Opening a template reflows the titles that share the screen,
 * wrapping each one on a canvas to see how tall it is; on a fresh page no face
 * had arrived yet, so it measured the fallback's wrapping, moved the titles by
 * that, and the next save kept the positions. Never throws.
 */
export async function ensureTemplateFonts(
	project: ProjectLike | null | undefined,
	opts?: { timeoutMs?: number },
): Promise<string[]> {
	try {
		const text = (v: unknown) => (typeof v === "string" ? v : undefined);
		const records = Object.entries(project?._shotstack?.textClipData ?? {});
		// Words in a family or weight of their own are kept in the extension blob, by clip id.
		const { OPENREEL_EXT_MERGE_KEY, parseExtensions } = await import("@/lib/editor/extensions");
		const extEntry = project?._shotstack?.merge?.find((m) => m?.find === OPENREEL_EXT_MERGE_KEY);
		const ext = extEntry?.replace ? parseExtensions(extEntry.replace) : null;
		// HTML clips are drawn into PNGs as the template opens (the editor host),
		// with their fonts inlined from the files loaded here.
		const html = htmlClipMarkups(project);
		const { missing } = await ensureRenderFonts(
			{
				textClips: [
					...records.map(([id, record]) => ({
						text: text(record?.text),
						...(ext?.clips?.[id]?.styledRuns ? { styledRuns: ext.clips[id]!.styledRuns } : {}),
						style: {
							fontFamily: text(record?.fontFamily),
							fontWeight:
								typeof record?.fontWeight === "number" ? record.fontWeight : text(record?.fontWeight),
						},
					})),
					...graphicTextClips(html),
				],
				subtitles: project?.timeline?.subtitles ?? [],
				customFonts: project?._shotstack?.fonts ?? [],
			},
			opts,
		);
		return missing;
	} catch {
		return [];
	}
}
