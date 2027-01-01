/**
 * One of the site owner's own pages, such as /press (lib/pages/site.ts): its
 * blocks between a header and footer, which are the homepage's unless the
 * page has its own. Rendered on the server by src/routes/$.tsx, and in the
 * /admin → Pages preview; styled by the homepage's stylesheet.
 */

import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { GUEST_LANDING_CSS } from "@/components/guest-editor/guest-landing-css";
import { guestSignInHref } from "@/lib/editor/session";
import { isPlanSection } from "@/lib/pages/sections";
import type { BlockViewContext, PageBlock } from "@/lib/pages/types";
import { BlockView, linkedOn } from "./block-views";
import { PLAN_BLOCKS_CSS } from "./plan-blocks-css";

/** Rules only site pages use, under the same `.ael-c` as the homepage's. */
export const SITE_CSS = `
.ael-site{color-scheme:light}
.ael-site .ael-c .ael-title{padding:36px max(24px,calc((100% - 1032px) / 2)) 40px}
.ael-site .ael-c .ael-draft{margin:0 24px;padding:10px 14px;border-radius:10px;background:rgb(255 200 0 / 0.16);font-size:14px}
.ael-site .ael-c .ael-hero-shot{display:none}
.ael-site .ael-c .ael-hero-shot.ael-hero-own{display:block;max-width:984px;margin:32px auto 0}
.ael-site .ael-rest{margin-top:0}
html[data-guest-landing="closed"] .ael-site .ael-c{display:block}
@media (max-width:900px){
.ael-site .ael-c .ael-title{padding:28px 20px 32px}
}
${PLAN_BLOCKS_CSS}`;

/** A hero's headline is the page's h1; without one, the page's title is. */
const hasHero = (blocks: PageBlock[]) => blocks.some((b) => b.type === "hero");

/**
 * One of the owner's pages, or the homepage when it has no live editor
 * (components/pages/homepage-page.tsx). `openHref`: where "Open the editor"
 * leads (lib/pages/site.ts SiteLinks; null: sign-up, as with guest mode off);
 * `mcpUrl`: the address a features block's MCP card shows, this site's own
 * (lib/pages/homepage-identity.ts siteMcpUrl). The logo leads home.
 */
export function SitePage({
	path,
	title,
	blocks,
	header,
	footer,
	draft = false,
	openHref = "/",
	mcpUrl = "/api/mcp",
	clientPlan,
	packages,
	plan,
	planSections,
	addIdea,
	ideaVideos,
	sums,
	keepSums,
	notices = [],
	wide = false,
}: {
	/** "/press"; missing in the editor's preview. */
	path?: string;
	title: string;
	/** The shown blocks, without the header and footer. */
	blocks: PageBlock[];
	header: PageBlock | null;
	footer: PageBlock | null;
	draft?: boolean;
	openHref?: string | null;
	mcpUrl?: string;
	/** On a plan, and in the preview of the layout clients' plans have: its research, what the site sells with it, and what it has of its pipeline. */
	clientPlan?: BlockViewContext["clientPlan"];
	packages?: BlockViewContext["packages"];
	plan?: BlockViewContext["plan"];
	/** On a plan: its working parts and, for whoever may edit it, a way to post an idea (lib/pages/types.ts). */
	planSections?: BlockViewContext["planSections"];
	addIdea?: BlockViewContext["addIdea"];
	ideaVideos?: BlockViewContext["ideaVideos"];
	sums?: BlockViewContext["sums"];
	keepSums?: BlockViewContext["keepSums"];
	/** A plan's page, laid out as a client's plan is. */
	wide?: boolean;
	/** Lines above a plan: what its reader sees that others do not, or why there is nothing yet. */
	notices?: readonly string[];
}) {
	const t = useTranslations("publicPages.sitePage");
	const signUpHref = guestSignInHref();
	const context: BlockViewContext = { signUpHref, mcpUrl, openHref: openHref ?? signUpHref, homeHref: "/", pagePath: path, clientPlan, packages, plan, planSections, addIdea, ideaVideos, sums, keepSums, linked: linkedOn(blocks, packages) };
	const runs: { own: boolean; blocks: PageBlock[] }[] = [];
	for (const block of blocks) {
		// A plan's working part has the app's own styles, which the copy's rules would undo. With nothing to show it takes no room.
		const own = isPlanSection(block.type);
		if (own && !planSections?.[block.type]?.()) continue;
		const last = runs.at(-1);
		if (last?.own === own) last.blocks.push(block);
		else runs.push({ own, blocks: [block] });
	}
	const top: ReactNode = (
		<>
			{draft ? <p className="ael-draft">{t("draft")}</p> : null}
			{notices.map((notice) => (
				<p key={notice} role="status" className="ael-draft">
					{notice}
				</p>
			))}
			{hasHero(blocks) || !title ? null : (
				<div className="ael-title">
					<h1>{title}</h1>
				</div>
			)}
		</>
	);
	return (
		<>
			{/* biome-ignore lint/security/noDangerouslySetInnerHtml: constant stylesheets; as text React would escape their quotes */}
			<style dangerouslySetInnerHTML={{ __html: GUEST_LANDING_CSS + SITE_CSS }} />
			<div className={clientPlan || wide ? "ael ael-site ael-for-client" : "ael ael-site"}>
				{header ? (
					<div className="ael-c">
						<BlockView block={header} context={context} />
					</div>
				) : null}
				<main>
					{runs[0]?.own === false ? null : <div className="ael-c ael-rest">{top}</div>}
					{runs.map((run, i) =>
						run.own ? (
							<div key={run.blocks[0].id} data-plan-root className="ael-plan-parts">
								{run.blocks.map((block) => (
									<BlockView key={block.id} block={block} context={context} />
								))}
							</div>
						) : (
							<div key={run.blocks[0].id} className="ael-c ael-rest">
								{i === 0 ? top : null}
								{run.blocks.map((block) => (
									<BlockView key={block.id} block={block} context={context} />
								))}
							</div>
						),
					)}
				</main>
				{footer ? (
					<div className="ael-c">
						<BlockView block={footer} context={context} />
					</div>
				) : null}
			</div>
		</>
	);
}
