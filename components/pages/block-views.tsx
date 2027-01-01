/**
 * Each block type's view (lib/pages/blocks/): the markup the homepage had
 * when it was written by hand, now drawn from a block's props. Rendered on the
 * server, so the text is in the HTML crawlers and link previews read, and in
 * the /admin → Pages preview. Styled by the landing page's stylesheet
 * (components/guest-editor/guest-landing-css.ts), under `.ael-c`.
 *
 * Every text prop is printed as text: React escapes it, and links and picture
 * addresses were checked when the page was saved (lib/pages/fields.ts). A text
 * block's links and bold are read when it is drawn (lib/pages/links.ts).
 *
 * `ael-flow` marks the blocks that read as one piece: a block without a title
 * of its own directly under one continues it, without a line between them
 * (the stylesheet's `.ael-flow+…` rules). A block with a title starts anew.
 */

import type { ReactNode } from "react";
import { GuestLandingClose } from "@/components/guest-editor/guest-landing-controls";
import { GuestLandingPlans } from "@/components/guest-editor/guest-landing-plans";
import { isShotName, Shot } from "@/components/guest-editor/landing-shot";
import { usualViews } from "@/lib/business/client-plan";
import { embedFor, videoFor } from "@/lib/pages/embeds";
import { downloadFiles } from "@/lib/pages/downloads";
import { linkFromPlan } from "@/lib/access/types";
import { blockLinked, ids, items, lines, num, phoneHref, safeEmail, str } from "@/lib/pages/fields";
import { linkedBlocks, linkRel, type TextPart, textParts, textSegments } from "@/lib/pages/links";
import type { PlanPipeline } from "@/lib/pages/plan-items";
import { firstWays, plannedViews, postsNow, USUAL_BUY } from "@/lib/pages/estimate";
import type { AppBlockData, BlockViewContext, PageBlock, PlanOnPage } from "@/lib/pages/types";
import { UPGRADE_TIERS } from "@/lib/plan/tiers";
import { ClientPlanPart, planHas } from "./client-plan-parts";
import { Downloads } from "./downloads";
import { Estimator } from "./estimator";
import { Embedded } from "./frame";
import { packageCards, Packages } from "./packages";
import { PageMedia } from "./page-media";
import { PlanNumbers } from "./plan-numbers";
import { PlanAccounts, PlanCalendar, PlanClips, PlanLinks, PlanSources, PlanWaits } from "./plan-pipeline-parts";
import { HeaderLogo } from "./site-look";

type View = (input: { id: string; props: Record<string, unknown>; context: BlockViewContext }) => ReactNode;

/** "Open the editor" and "Sign up", as in the hero and at the end. */
function CtaRow({ openLabel, signUpLabel, context }: { openLabel: string; signUpLabel: string; context: BlockViewContext }) {
	if (!openLabel && !signUpLabel) return null;
	return (
		<div className="ael-cta-row">
			{openLabel ? (
				<GuestLandingClose className="ael-btn ael-btn-primary ael-btn-lg" href={context.openHref}>
					{openLabel}
				</GuestLandingClose>
			) : null}
			{signUpLabel ? (
				<a className="ael-btn ael-btn-ghost ael-btn-lg" href={context.signUpHref} rel="nofollow">
					{signUpLabel}
				</a>
			) : null}
		</div>
	);
}

/** A feature that shows the address an AI client is given instead of a screenshot. */
function ConnectCard({ label, steps, mcpUrl }: { label: string; steps: string; mcpUrl: string }) {
	return (
		<div className="ael-connect">
			{label ? <span className="ael-connect-label">{label}</span> : null}
			<code className="ael-code">{mcpUrl}</code>
			<div className="ael-chips">
				<span className="ael-chip">Claude</span>
				<span className="ael-chip">ChatGPT</span>
				<span className="ael-chip">Gemini</span>
			</div>
			{steps ? <p>{steps}</p> : null}
		</div>
	);
}

const hero: View = ({ props, context }) => (
	<div className="ael-hero">
		{str(props, "eyebrow") ? <span className="ael-eyebrow">{str(props, "eyebrow")}</span> : null}
		<h1>{str(props, "headline")}</h1>
		{str(props, "lead") ? <p className="ael-lead">{str(props, "lead")}</p> : null}
		<CtaRow openLabel={str(props, "openLabel")} signUpLabel={str(props, "signUpLabel")} context={context} />
		{str(props, "note") ? <p className="ael-note">{str(props, "note")}</p> : null}
		{/* Narrow and touch screens only: there the editor waits out of sight until the page is closed.
		    An own picture takes the screenshot's place, and on a page without the editor
		    (`.ael-site`) it shows on every screen (components/pages/site-page.tsx). */}
		{str(props, "picture") ? (
			<div className="ael-hero-shot ael-hero-own">
				{/* biome-ignore lint/performance/noImgElement: any picture the owner gives, at its own size */}
				<img className="ael-shot" src={str(props, "picture")} alt={str(props, "shotAlt")} loading="lazy" decoding="async" />
			</div>
		) : str(props, "shotAlt") ? (
			<div className="ael-hero-shot">
				<Shot name="editor" alt={str(props, "shotAlt")} wide />
			</div>
		) : null}
	</div>
);

const features: View = ({ props, context }) => (
	<div className="ael-sec">
		<h2>{str(props, "title")}</h2>
		{str(props, "sub") ? <p className="ael-sub">{str(props, "sub")}</p> : null}
		{items(props, "items").map((feature, index) => {
			const picture = str(feature, "picture");
			const own = str(feature, "image");
			return (
				// biome-ignore lint/suspicious/noArrayIndexKey: features have no id of their own, and the list is only ever drawn whole
				<div className={index % 2 ? "ael-feat ael-feat-flip" : "ael-feat"} key={index}>
					<div className="ael-feat-text">
						<h3>{str(feature, "title")}</h3>
						<ul className="ael-points">
							{lines(feature, "points").map((point, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: points are plain lines with no id
								<li key={i}>{point}</li>
							))}
						</ul>
					</div>
					{own ? (
						// biome-ignore lint/performance/noImgElement: any picture the owner gives, at its own size
						<img className="ael-shot" src={own} alt={str(feature, "alt")} loading="lazy" decoding="async" />
					) : picture === "connect" ? (
						<ConnectCard label={str(feature, "connectLabel")} steps={str(feature, "connectSteps")} mcpUrl={context.mcpUrl} />
					) : isShotName(picture) ? (
						<Shot name={picture} alt={str(feature, "alt")} />
					) : null}
				</div>
			);
		})}
	</div>
);

const cards: View = ({ props }) => (
	<div className="ael-sec">
		<h2>{str(props, "title")}</h2>
		<div className="ael-aud">
			{items(props, "items").map((card, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: cards have no id of their own
				<div className="ael-card" key={index}>
					<h3>{str(card, "name")}</h3>
					<p>{str(card, "line")}</p>
				</div>
			))}
		</div>
	</div>
);

/** Someone's words; nothing at all until there are some. */
const quote: View = ({ props }) => {
	const words = str(props, "quote");
	if (!words) return null;
	const name = str(props, "name");
	const role = str(props, "role");
	return (
		<div className="ael-sec ael-flow">
			<figure className="ael-quote">
				<blockquote>{words}</blockquote>
				{name || role ? (
					<figcaption>
						{name ? <strong>{name}</strong> : null}
						{role ? <span>{role}</span> : null}
					</figcaption>
				) : null}
			</figure>
		</div>
	);
};

const facts: View = ({ props }) => (
	<div className="ael-sec">
		{str(props, "title") ? <h2>{str(props, "title")}</h2> : null}
		<dl className="ael-facts">
			{items(props, "items").map((item, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: facts have no id of their own
				<div key={index}>
					<dt>{str(item, "label")}</dt>
					<dd>{str(item, "value")}</dd>
				</div>
			))}
		</dl>
	</div>
);

const downloads: View = ({ props, context }) => {
	const files = downloadFiles(props);
	if (files.length === 0) return null;
	const title = str(props, "title");
	return (
		<Downloads
			title={title}
			sub={str(props, "sub")}
			files={files}
			zipName={str(props, "zip") === "hide" ? null : str(props, "zipName") || title}
			pagePath={context.pagePath}
		/>
	);
};

const contact: View = ({ props }) => {
	const email = str(props, "email");
	const phone = str(props, "phone");
	const tel = phoneHref(phone);
	return (
		<div className="ael-sec">
			{str(props, "title") ? <h2>{str(props, "title")}</h2> : null}
			<address className="ael-contact">
				{str(props, "name") ? <strong>{str(props, "name")}</strong> : null}
				{str(props, "role") ? <span>{str(props, "role")}</span> : null}
				{safeEmail(email) ? <a href={`mailto:${email}`}>{email}</a> : null}
				{tel ? <a href={tel}>{phone}</a> : null}
			</address>
		</div>
	);
};

const plans: View = ({ props, context }) => (
	<div className="ael-sec">
		<h2>{str(props, "title")}</h2>
		<p className="ael-sub">{str(props, UPGRADE_TIERS.length > 0 ? "sub" : "subNoPlans")}</p>
		<GuestLandingPlans signUpHref={context.signUpHref} />
	</div>
);

const faq: View = ({ props }) => (
	<div className="ael-sec">
		<h2>{str(props, "title")}</h2>
		<dl className="ael-faq">
			{items(props, "items").map((item, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: questions have no id of their own
				<div key={index}>
					<dt>{str(item, "q")}</dt>
					<dd>{str(item, "a")}</dd>
				</div>
			))}
		</dl>
	</div>
);

const cta: View = ({ props, context }) => (
	<div className="ael-end">
		<h2>{str(props, "title")}</h2>
		{str(props, "sub") ? <p className="ael-sub">{str(props, "sub")}</p> : null}
		<CtaRow openLabel={str(props, "openLabel")} signUpLabel={str(props, "signUpLabel")} context={context} />
	</div>
);

const heading: View = ({ props }) => (
	<div className="ael-sec ael-flow">
		<h2>{str(props, "text")}</h2>
		{str(props, "sub") ? <p className="ael-sub">{str(props, "sub")}</p> : null}
	</div>
);

/** A few words of a paragraph: plain, bold, a link, or a bold link. */
function Words({ part, paid }: { part: TextPart; paid: boolean }) {
	const words = part.bold ? <strong>{part.text}</strong> : part.text;
	return part.href ? (
		<a href={part.href} rel={linkRel(part.href, { paid })}>
			{words}
		</a>
	) : (
		words
	);
}

/** Words with their bold and links. */
function Line({ text: words, paid }: { text: string; paid: boolean }) {
	return textParts(words).map((part, at) => (
		// biome-ignore lint/suspicious/noArrayIndexKey: parts have no id of their own
		<Words key={at} part={part} paid={paid} />
	));
}

/** Paragraphs and bulleted lists (lib/pages/links.ts textSegments). */
function Paragraphs({ text: words, paid = false }: { text: string; paid?: boolean }) {
	return words
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean)
		.flatMap(textSegments)
		.map((segment, index) =>
			segment.kind === "list" ? (
				// biome-ignore lint/suspicious/noArrayIndexKey: paragraphs have no id of their own
				<ul key={index}>
					{segment.items.map((item, n) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: items have no id of their own
						<li key={n}>
							<Line text={item} paid={paid} />
						</li>
					))}
				</ul>
			) : (
				// biome-ignore lint/suspicious/noArrayIndexKey: paragraphs have no id of their own
				<p key={index}>
					<Line text={segment.text} paid={paid} />
				</p>
			),
		);
}

const text: View = ({ props }) => {
	const title = str(props, "title");
	if (!title && !str(props, "text").trim()) return null;
	return (
		<div className="ael-sec ael-flow ael-text">
			{title ? <h2>{title}</h2> : null}
			<Paragraphs text={str(props, "text")} paid={str(props, "links") === "paid"} />
		</div>
	);
};

const image: View = ({ props }) => {
	const src = str(props, "src");
	if (!src) return null;
	return (
		<div className="ael-sec ael-flow">
			{/* biome-ignore lint/performance/noImgElement: any address the owner gives, at its own size */}
			<img className="ael-shot" src={src} alt={str(props, "alt")} loading="lazy" decoding="async" />
		</div>
	);
};

const button: View = ({ props, context }) => {
	const label = str(props, "label");
	const href = linkFromPlan(str(props, "href"), context.plan?.name);
	const word = blockLinked(href);
	// To a block that is not on this page: a plan without offers, for one.
	if (!label || !href || (word && context.linked && !context.linked.has(word))) return null;
	return (
		<div className="ael-sec ael-flow ael-button">
			<a
				className={`ael-btn ael-btn-lg ${str(props, "style") === "ghost" ? "ael-btn-ghost" : "ael-btn-primary"}`}
				href={href}
				rel={linkRel(href, { paid: str(props, "links") === "paid" })}
			>
				{label}
			</a>
		</div>
	);
};

const video: View = ({ props }) => {
	const source = videoFor(str(props, "src"));
	if (!source) return null;
	const caption = str(props, "caption");
	const loop = str(props, "play") === "loop";
	return (
		<div className="ael-sec">
			{source.kind === "player" ? (
				<Embedded embed={source.embed} title={caption || "Video"} />
			) : (
				<div className="ael-frame" style={{ aspectRatio: "16 / 9" }}>
					{/* biome-ignore lint/a11y/useMediaCaption: the owner's own video; captions are in it when they made them */}
					<video
						src={source.src}
						poster={str(props, "poster") || undefined}
						controls={!loop}
						autoPlay={loop}
						muted={loop}
						loop={loop}
						playsInline
						preload="metadata"
						aria-label={caption || undefined}
					/>
				</div>
			)}
			{caption ? <p className="ael-caption">{caption}</p> : null}
		</div>
	);
};

const embed: View = ({ props }) => {
	const found = embedFor(str(props, "url"));
	if (!found) return null;
	const caption = str(props, "caption");
	const title = str(props, "title") || caption || found.provider;
	return (
		<div className="ael-sec">
			<Embedded embed={found} title={title} />
			{caption ? <p className="ael-caption">{caption}</p> : null}
		</div>
	);
};

/**
 * A titled section around one of the blocks below. Called, not drawn as a component: the visual
 * editor swaps the words in a view's own markup for editable ones (`inlineWords`, puck-config.tsx).
 */
function titled(props: Record<string, unknown>, children: ReactNode) {
	return (
		<div className="ael-sec">
			{str(props, "title") ? <h2>{str(props, "title")}</h2> : null}
			{str(props, "sub") ? <p className="ael-sub">{str(props, "sub")}</p> : null}
			<div className="ael-cp-body">{children}</div>
			{str(props, "note") ? <p className="ael-fine">{str(props, "note")}</p> : null}
		</div>
	);
}

const cardsOf = (props: Record<string, unknown>) => items(props, "items").map((i) => ({ name: str(i, "name"), badge: str(i, "badge"), price: str(i, "price"), period: str(i, "period"), line: str(i, "line"), points: lines(i, "points"), note: str(i, "note"), button: str(i, "button"), link: str(i, "link") }));

const packages: View = ({ props, context }) => {
	const shown = packageCards(cardsOf(props), context.packages);
	if (!shown.length) return null;
	return titled(
		props,
		<Packages shown={shown} products={context.packages ?? []} plan={context.plan} />,
	);
};

const estimator: View = ({ props, context }) => {
	const own = context.clientPlan ? usualViews(context.clientPlan.report.ownPosts) : null;
	const currency = str(props, "currency") || "USD";
	const order = context.clientPlan?.report.order;
	const priced = order?.currency === currency ? order.amount : null;
	const paid = { buy: num(props, "buy") || USUAL_BUY, order: priced ?? num(props, "order"), lead: num(props, "lead"), sale: num(props, "sale"), value: num(props, "value"), perLead: num(props, "perLead"), perThousand: num(props, "perThousand"), join: num(props, "join"), emails: num(props, "emails"), perEmail: num(props, "perEmail") };
	const start = {
		...postsNow(context.clientPlan, { posts: num(props, "nowPosts"), accounts: num(props, "nowAccounts") }),
		choices: items(props, "choices").map((c) => ({ name: str(c, "name"), posts: num(c, "posts"), accounts: num(c, "accounts"), pages: num(c, "pages"), ads: num(c, "ads") })),
		rates: { views: own ?? num(props, "views"), newViews: num(props, "newViews"), cpm: num(props, "cpm"), click: num(props, "click"), ...paid },
		ways: firstWays(context.plan?.goals ?? [], paid),
		currency,
		known: own !== null,
		planned: plannedViews(own),
		priced: priced !== null,
	};
	// A plan can get other numbers while its page is open: the calculator then starts again from those.
	return titled(props, <Estimator key={JSON.stringify([start, context.sums])} start={start} kept={context.sums} keep={context.keepSums} />);
};

const clientPlan: View = ({ id, props, context }) => {
	const part = str(props, "part");
	if (!context.clientPlan || !planHas(context.clientPlan, part)) return null;
	// The page's own words, left out where there is no research for them to be about.
	if (part === "note") return text({ id, props: { title: str(props, "title"), text: str(props, "sub") }, context });
	return titled(
		props,
		<ClientPlanPart plan={context.clientPlan} part={part} max={num(props, "max") || 10} embedded={str(props, "embed") !== "no"} helped={str(props, "help") !== "no"} addIdea={context.addIdea} videos={context.ideaVideos} said={(key) => str(props, key)} />,
	);
};

/** A letter to whoever opens a plan, with the pipeline's logo, one of its own, or none. */
const letter: View = ({ props, context }) => {
	const title = str(props, "title");
	const words = str(props, "text");
	const logo = { own: str(props, "image"), none: "" }[str(props, "logo")] ?? context.plan?.pipeline?.logo;
	if (!title && !words && !logo) return null;
	return (
		<div className="ael-sec ael-text">
			<div className="ael-letter-body">
				{/* biome-ignore lint/performance/noImgElement: a client's own logo, at its own shape */}
				{logo ? <img className="ael-letter-logo" src={logo} alt="" decoding="async" /> : null}
				{title ? <h2>{title}</h2> : null}
				<Paragraphs text={words} />
			</div>
		</div>
	);
};

/**
 * A part of a plan's pipeline (lib/pages/plan-items.ts). With nothing in it the block is left out for
 * visitors, and whoever edits the plan is told what it waits for.
 */
const fromPipeline =
	(what: Parameters<typeof PlanWaits>[0]["what"], part: (pipeline: PlanPipeline, props: Record<string, unknown>, plan: PlanOnPage) => ReactNode): View =>
	({ props, context: { plan } }) => {
		const drawn = plan?.pipeline ? part(plan.pipeline, props, plan) : null;
		return drawn || plan?.waits ? titled(props, drawn || <PlanWaits what={plan?.pipeline ? what : "pipeline"} />) : null;
	};

const planVideos = fromPipeline("clips", ({ items: all }, props, plan) => {
	const show = str(props, "show");
	const shown = all.filter((i) => show !== (i.kind === "clip" ? "videos" : "ideas"));
	return shown.length > 0 && <PlanClips items={shown} plan={plan} max={num(props, "max") || 24} />;
});

const planCalendar = fromPipeline("calendar", ({ dates }, props) => {
	const shown = str(props, "show") === "next" ? dates.filter((d) => !d.posted) : dates;
	return shown.length > 0 && <PlanCalendar dates={shown} max={num(props, "max") || 20} />;
});

const planNumbers: View = ({ props, context: { plan } }) => {
	if (!plan?.weeks.length) return plan?.waits ? titled(props, <PlanWaits what="numbers" />) : null;
	// That nothing was posted is no news to a visitor; whoever works on the plan sees that it was read.
	if (!plan.waits && !plan.weeks.some((w) => w.posts)) return null;
	return titled(props, <PlanNumbers weeks={plan.weeks} max={num(props, "max") || 8} />);
};

const planLinks: View = ({ props, context: { plan } }) => (plan && (plan.adding || plan.links.length) ? titled(props, <PlanLinks plan={plan} />) : null);

/** A plan's working part, drawn by the plan (app/(shared)/plan/[planId]/plan-client.tsx). */
const planSection =
	(type: string): View =>
	({ context }) => <>{context.planSections?.[type]?.()}</>;

// ── App blocks (stage 4): a member's own things, loaded for the page (context.app) ──

/** In the editor's preview there is nothing loaded: say how many were chosen. */
function Chosen({ title, count }: { title: string; count: number }) {
	return (
		<div className="ael-sec">
			{title ? <h2>{title}</h2> : null}
			<p className="ael-sub">{count === 1 ? "1 chosen" : `${count} chosen`}</p>
		</div>
	);
}

function appData<T extends AppBlockData["type"]>(context: BlockViewContext, id: string, type: T): Extract<AppBlockData, { type: T }> | null {
	const data = context.app?.data[id];
	return data && data.type === type ? (data as Extract<AppBlockData, { type: T }>) : null;
}

const mediaGrid: View = ({ id, props, context }) => {
	const title = str(props, "title");
	const data = appData(context, id, "media");
	if (!context.app || !data) return <Chosen title={title} count={ids(props, "items").length} />;
	if (data.items.length === 0) return null;
	return (
		<div className="ael-sec">
			{title ? <h2>{title}</h2> : null}
			<div className="ael-media-grid">
				{data.items.map((media) => (
					<PageMedia key={media.id} media={media} unavailable={context.app?.labels.unavailable ?? ""} />
				))}
			</div>
		</div>
	);
};

const template: View = ({ id, props, context }) => {
	const data = appData(context, id, "template");
	const app = context.app;
	const title = str(props, "title") || data?.name || "";
	const text = str(props, "text");
	if (app && data && !data.available) {
		return (
			<div className="ael-sec">
				<p className="ael-media ael-media-gone">{app.labels.templateGone}</p>
			</div>
		);
	}
	return (
		<div className="ael-sec ael-template">
			{data?.video && app ? (
				<PageMedia media={data.video} unavailable={app.labels.unavailable} />
			) : data?.thumb ? (
				// biome-ignore lint/performance/noImgElement: the template's own picture through a short-lived link
				<img className="ael-shot" src={data.thumb} alt="" loading="lazy" decoding="async" />
			) : null}
			{title ? <h2>{title}</h2> : null}
			{text ? <p className="ael-sub">{text}</p> : null}
			{app ? (
				<form method="post" action="/api/pages/copy">
					<input type="hidden" name="handle" value={app.handle} />
					<input type="hidden" name="block" value={id} />
					<button type="submit" className="ael-btn ael-btn-primary ael-btn-lg">
						{app.signedIn ? app.labels.openCopy : app.labels.signInToCopy}
					</button>
				</form>
			) : (
				<span className="ael-btn ael-btn-primary ael-btn-lg">Open a copy in the editor</span>
			)}
		</div>
	);
};

const storyline: View = ({ id, props, context }) => {
	const data = appData(context, id, "storyline");
	const app = context.app;
	const title = str(props, "title") || data?.name || "";
	if (!app || !data) return <Chosen title={title || "Storyline"} count={ids(props, "storyline").length} />;
	if (!data.available) {
		return (
			<div className="ael-sec">
				<p className="ael-media ael-media-gone">{app.labels.storylineGone}</p>
			</div>
		);
	}
	return (
		<div className="ael-sec ael-storyline">
			{title ? <h2>{title}</h2> : null}
			{data.video ? <PageMedia media={data.video} unavailable={app.labels.unavailable} /> : null}
			{data.scenes.length ? (
				<ol className="ael-scenes">
					{data.scenes.map((scene, index) => (
						<li key={scene.id}>
							{scene.frame ? (
								// biome-ignore lint/performance/noImgElement: the scene's own picture through a short-lived link
								<img src={scene.frame} alt={app.labels.scene(index + 1)} loading="lazy" decoding="async" />
							) : null}
							<div>
								<strong>{app.labels.scene(index + 1)}</strong>
								{scene.script ? <p>{scene.script}</p> : null}
							</div>
						</li>
					))}
				</ol>
			) : null}
		</div>
	);
};

/** The top bar of the homepage and the owner's own pages (drawn at the top by GuestLanding and SitePage, never in the flow). */
const header: View = ({ props, context }) => {
	// Without a logo of its own: the site's logo (/admin → Design), else the name as text.
	return (
		<header className="ael-bar">
			<HeaderLogo logo={str(props, "logo")} alt={str(props, "logoAlt")} homeHref={context.homeHref} />
			<div className="ael-bar-actions">
				{items(props, "links").map((link, index) =>
					str(link, "label") && str(link, "href") ? (
						// biome-ignore lint/suspicious/noArrayIndexKey: links have no id of their own
						<a key={index} className="ael-bar-link" href={str(link, "href")} rel={linkRel(str(link, "href"), { follow: true })}>
							{str(link, "label")}
						</a>
					) : null,
				)}
				{str(props, "signUpLabel") ? (
					<a className="ael-btn ael-btn-ghost ael-bar-signup" href={context.signUpHref} rel="nofollow">
						{str(props, "signUpLabel")}
					</a>
				) : null}
				{str(props, "openLabel") ? (
					<GuestLandingClose className="ael-btn ael-btn-primary" href={context.openHref}>
						{str(props, "openLabel")}
					</GuestLandingClose>
				) : null}
			</div>
		</header>
	);
};

/** The bottom links of the same pages, drawn at the bottom. */
const footer: View = ({ props }) => (
	<footer className="ael-foot">
		{items(props, "links").map((link, index) =>
			str(link, "label") && str(link, "href") ? (
				// biome-ignore lint/suspicious/noArrayIndexKey: links have no id of their own
				<a key={index} href={str(link, "href")} rel={linkRel(str(link, "href"), { follow: true })}>
					{str(link, "label")}
				</a>
			) : null,
		)}
		{str(props, "note") ? <span>{str(props, "note")}</span> : null}
	</footer>
);

/** The live editor's own block is drawn by HomepageBlocks (it holds the editor), never on its own. */
const editor: View = () => null;

/** Every block type's view, by type. test/pages.test.ts checks each type in lib/pages/blocks has one. */
export const BLOCK_VIEWS: Record<string, View> = {
	header,
	footer,
	hero,
	editor,
	features,
	cards,
	quote,
	facts,
	downloads,
	contact,
	plans,
	packages,
	estimator,
	"client-plan": clientPlan,
	"plan-letter": letter,
	"plan-videos": planVideos,
	"plan-calendar": planCalendar,
	"plan-accounts": fromPipeline("accounts", ({ accounts }) => accounts.length > 0 && <PlanAccounts accounts={accounts} />),
	"plan-sources": fromPipeline("sources", ({ sources }) => sources.length > 0 && <PlanSources sources={sources} />),
	"plan-numbers": planNumbers,
	"plan-links": planLinks,
	"plan-summary": planSection("plan-summary"),
	"plan-objective": planSection("plan-objective"),
	"plan-comparison": planSection("plan-comparison"),
	"plan-insights": planSection("plan-insights"),
	"plan-platforms": planSection("plan-platforms"),
	"plan-comments": planSection("plan-comments"),
	faq,
	cta,
	heading,
	text,
	image,
	video,
	embed,
	button,
	clips: mediaGrid,
	renders: mediaGrid,
	template,
	storyline,
};

/** One block, or nothing for a hidden block or an unknown type. */
export function BlockView({ block, context }: { block: PageBlock; context: BlockViewContext }) {
	const View = BLOCK_VIEWS[block.type];
	if (!View || block.hidden) return null;
	const words = [...(context.linked ?? [])].filter(([, id]) => id === block.id).map(([word]) => word);
	return (
		<>
			{words.map((word) => (
				<span key={word} id={word} className="ael-anchor" />
			))}
			<View id={block.id} props={block.props} context={context} />
		</>
	);
}

/** The blocks of a page its buttons lead to; a block of offers with none left to show is not one of them. */
export const linkedOn = (blocks: PageBlock[], products?: BlockViewContext["packages"]): BlockViewContext["linked"] =>
	linkedBlocks(blocks.filter((b) => !b.hidden && (b.type !== "packages" || packageCards(cardsOf(b.props), products).length > 0)));

/**
 * The homepage's blocks around the live editor: the blocks above it and the
 * editor's bar in the page's top column, the editor's frame (`editor`, outside
 * every `.ael-c`, so none of the page's rules reach it), then the blocks below.
 * `blocks` holds one shown editor block: a homepage without one is drawn by
 * components/pages/homepage-page.tsx instead.
 */
export function HomepageBlocks({ blocks: all, context: given, editor }: { blocks: PageBlock[]; context: BlockViewContext; editor: ReactNode }) {
	// The header and footer are drawn around <main> (HomepageChrome), not in the flow.
	const blocks = all.filter((b) => b.type !== "header" && b.type !== "footer");
	const at = blocks.findIndex((b) => b.type === "editor");
	const frame = blocks[at];
	const context = { ...given, linked: linkedOn(blocks) };
	return (
		<>
			<div className="ael-c">
				{blocks.slice(0, at).map((block) => (
					<BlockView key={block.id} block={block} context={context} />
				))}
				<div className="ael-stage-bar">
					{str(frame.props, "liveNote") ? <span className="ael-live">{str(frame.props, "liveNote")}</span> : null}
					{str(frame.props, "fullScreenLabel") ? (
						<GuestLandingClose className="ael-btn ael-btn-ghost ael-btn-sm">{str(frame.props, "fullScreenLabel")}</GuestLandingClose>
					) : null}
				</div>
			</div>

			{/* The editor. Outside `.ael-c`: none of the rules for the copy reach it. */}
			<section className="ael-stage" data-guest-landing-stage="" aria-label={str(frame.props, "stageLabel") || undefined}>
				{editor}
			</section>

			<div className="ael-c ael-rest">
				{blocks.slice(at + 1).map((block) => (
					<BlockView key={block.id} block={block} context={context} />
				))}
			</div>
		</>
	);
}

/**
 * The homepage's header or footer: the page's own block when it has one
 * (hidden: none at all), else `fallback` (the built-in one), in its column.
 */
export function HomepageChrome({ type, blocks, fallback, context }: { type: "header" | "footer"; blocks: PageBlock[]; fallback?: PageBlock[]; context: BlockViewContext }) {
	const block = blocks.find((b) => b.type === type) ?? fallback?.find((b) => b.type === type);
	if (!block || block.hidden) return null;
	return (
		<div className="ael-c">
			<BlockView block={block} context={context} />
		</div>
	);
}
