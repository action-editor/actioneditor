/**
 * The site's own answers to the questions lib/site/plugin-cloud-render.ts
 * asks, read from its settings (lib/site/settings.ts). Server code calls
 * these; the rules themselves are pure and live there.
 *
 * Who calls them:
 * - integrations/shotstack/render.ts: `siteRenderRoute` before every ShotStack
 *   render (a template that needs a plugin is never sent there);
 * - lib/editor/template-routes.ts: `withRenderAnywhereFlag` on a saved,
 *   created or opened template (a warning in the reply, never a refused save:
 *   a save that is refused loses the person's work);
 * - app/api/site/template-packs/route.ts: `siteRenderAnywhereCheck` before a
 *   template pack is taken into the site's catalog (refused).
 */
import { siteSettings, cloudRenderRule, type SiteSettings } from "@/lib/site/settings";
import { type RenderRoute, type RenderTarget, renderAnywhereCheck, renderRoute } from "@/lib/site/plugin-cloud-render";
import { type TemplateRequirements, templateRequirements } from "@/lib/template/requires";

export type RenderAnywhereFlag = NonNullable<ReturnType<typeof renderAnywhereCheck>>;

/** Where a render of this edit goes on this site: {@link renderRoute} with the owner's rule. */
export function siteRenderRoute(edit: unknown, request: { target: RenderTarget; cloudEditorPath: boolean }, settings: Readonly<SiteSettings> = siteSettings()): RenderRoute {
	return renderRoute(templateRequirements(edit), cloudRenderRule(settings), request);
}

/** What "every clip must render anywhere" says of these requirements on this site, or null when nothing. */
export function siteRenderAnywhereCheck(requires: Pick<TemplateRequirements, "clipKinds">, settings: Readonly<SiteSettings> = siteSettings()): RenderAnywhereFlag | null {
	return renderAnywhereCheck(requires, { renderAnywhere: settings.pluginRenderAnywhere === true, cloudRender: cloudRenderRule(settings) });
}

/** A template row with the warning added when the site's rule is not met. The row is not changed. */
export function withRenderAnywhereFlag<T extends { edit?: unknown }>(row: T, settings: Readonly<SiteSettings> = siteSettings()): T & { renderAnywhere?: RenderAnywhereFlag } {
	const flag = siteRenderAnywhereCheck(templateRequirements(row.edit), settings);
	return flag ? { ...row, renderAnywhere: flag } : row;
}
