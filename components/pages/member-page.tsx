/**
 * A member's page at /u/<handle>:
 * their blocks between a small header and a footer with "Report this page".
 * Rendered on the server by both route trees (app/(shared)/u/[handle] and
 * src/routes/u.$handle.tsx), styled by the homepage's stylesheet.
 */

import { useTranslations } from "use-intl";
import type { ReactNode } from "react";
import { GUEST_LANDING_CSS } from "@/components/guest-editor/guest-landing-css";
import { guestSignInHref } from "@/lib/editor/session";
import type { MemberVisitorView } from "@/lib/pages/member";
import type { AppBlockData, AppViewLabels, BlockViewContext, PageBlock } from "@/lib/pages/types";
import { BlockView, linkedOn } from "./block-views";
import { PageViewBeacon } from "./page-view-beacon";
import { ReportPage } from "./report-page";
import { VisitorBlocks } from "./visitor-blocks";

/** Rules only member pages use, under the same `.ael-c` as the homepage's. */
const MEMBER_CSS = `
.ael-member .ael-c .ael-member-name{font-weight:600;font-size:18px}
.ael-member .ael-c .ael-draft{margin:0 24px;padding:10px 14px;border-radius:10px;background:rgb(255 200 0 / 0.16);font-size:14px}
.ael-member .ael-c .ael-sec:first-child{border-top:0}
.ael-member .ael-c .ael-linkish{background:none;border:0;padding:0;font:inherit;color:inherit;text-decoration:underline;cursor:pointer}
.ael-member .ael-c .ael-report{display:flex;flex-direction:column;gap:8px;width:min(100%,420px);text-align:left}
.ael-member .ael-c .ael-report textarea{font:inherit;padding:8px;border-radius:8px;border:1px solid currentColor;background:transparent;color:inherit}
.ael-member .ael-c .ael-report-row{display:flex;gap:8px}
.ael-member .ael-c .ael-gone{padding:96px 24px;text-align:center}
.ael-member .ael-c .ael-gone p{margin-top:10px}
.ael-member .ael-c .ael-media-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px;margin-top:16px}
.ael-member .ael-c .ael-media{margin:0;display:flex;flex-direction:column;gap:6px}
.ael-member .ael-c .ael-media video,.ael-member .ael-c .ael-media img{width:100%;border-radius:12px;background:rgb(0 0 0 / 0.06)}
.ael-member .ael-c .ael-media audio{width:100%}
.ael-member .ael-c .ael-media figcaption{font-size:14px;opacity:.75}
.ael-member .ael-c .ael-media-gone{padding:28px 16px;border-radius:12px;border:1px dashed currentColor;opacity:.7;text-align:center;font-size:14px}
.ael-member .ael-c .ael-template form{margin-top:16px}
.ael-member .ael-visitors{max-width:1080px;margin:48px auto 0;padding:0 24px;text-align:left}
.ael-member .ael-c .ael-storyline .ael-media{margin-top:16px}
.ael-member .ael-c .ael-scenes{list-style:none;padding:0;margin:20px 0 0;display:flex;flex-direction:column;gap:16px}
.ael-member .ael-c .ael-scenes li{display:flex;gap:16px;align-items:flex-start;text-align:left}
.ael-member .ael-c .ael-scenes img{width:160px;flex:none;border-radius:10px}
.ael-member .ael-c .ael-scenes p{margin-top:4px}
`;

function Frame({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
	const t = useTranslations("publicPages.memberPage");
	return (
		<>
			{/* biome-ignore lint/security/noDangerouslySetInnerHtml: constant stylesheets; as text React would escape their quotes */}
			<style dangerouslySetInnerHTML={{ __html: GUEST_LANDING_CSS + MEMBER_CSS }} />
			<div className="ael ael-member">
				{children}
				<div className="ael-c">
					<footer className="ael-foot">
						{footer}
						<a href="/">{t("home")}</a>
						<a href="/privacy">{t("privacy")}</a>
					</footer>
				</div>
			</div>
		</>
	);
}

export function MemberPage({
	handle,
	name,
	blocks,
	draft,
	paused = false,
	app = {},
	signedIn = false,
	visitors,
}: {
	handle: string;
	name: string;
	blocks: PageBlock[];
	draft: boolean;
	paused?: boolean;
	/** What each app block shows (lib/pages/app-blocks.ts loadAppData). */
	app?: Record<string, AppBlockData>;
	signedIn?: boolean;
	/** Blocks visitors added below the page, and what a signed-in visitor may add. */
	visitors?: MemberVisitorView;
}) {
	const t = useTranslations("publicPages.memberPage");
	const labels: AppViewLabels = {
		unavailable: t("app.unavailable"),
		openCopy: t("app.openCopy"),
		signInToCopy: t("app.signInToCopy"),
		templateGone: t("app.templateGone"),
		storylineGone: t("app.storylineGone"),
		scene: (n) => t("app.scene", { n }),
	};
	const context: BlockViewContext = { signUpHref: guestSignInHref(), mcpUrl: "", app: { data: app, labels, handle, signedIn }, linked: linkedOn(blocks) };
	return (
		<Frame footer={draft || paused ? null : <ReportPage handle={handle} />}>
			{draft || paused ? null : <PageViewBeacon handle={handle} />}
			<div className="ael-c">
				<header className="ael-bar">
					<span className="ael-member-name">{name}</span>
				</header>
				{draft ? <p className="ael-draft">{t("draft")}</p> : null}
				{paused ? <p className="ael-draft">{t("paused")}</p> : null}
			</div>
			<main>
				<div className="ael-c ael-rest">
					{blocks.map((block) => (
						<BlockView key={block.id} block={block} context={context} />
					))}
				</div>
				{visitors && (visitors.entries.length > 0 || visitors.allowed.length > 0) ? (
					<div className="ael-c ael-visitors">
						<VisitorBlocks
							kind="member"
							page={handle}
							allowed={visitors.allowed}
							initial={visitors.entries}
							review={visitors.review}
							owner={visitors.owner}
							signedIn={signedIn}
							signInHref={guestSignInHref()}
						/>
					</div>
				) : null}
			</main>
		</Frame>
	);
}

/** A page that was hidden by the site's owner, or every member page while they are switched off. */
export function MemberPageUnavailable() {
	const t = useTranslations("publicPages.memberPage");
	return (
		<Frame>
			<main>
				<div className="ael-c">
					<div className="ael-gone">
						<h1>{t("unavailableTitle")}</h1>
						<p>{t("unavailableBody")}</p>
					</div>
				</div>
			</main>
		</Frame>
	);
}
