import { GUEST_LANDING_ATTR } from "@/lib/guest/landing-state";
import { designVar } from "@/lib/site/design";
import { STANDALONE_DARK as D, STANDALONE_MARKETING } from "@/lib/theme/standalone-page";

/**
 * The light colours the site's design can set (lib/site/design.ts): each a
 * `var(--ae-…, built-in)`, so the page looks as before until the owner saves
 * a colour in /admin → Design and the root route prints its variables. The
 * dark code panels (D) are not part of the design.
 */
const L = {
	page: designVar("page"),
	surface: designVar("surface"),
	surfaceRaised: designVar("surfaceRaised"),
	border: designVar("border"),
	borderStrong: designVar("borderStrong"),
	text: designVar("text"),
	muted: designVar("muted"),
	onAccent: designVar("onAccent"),
};
const M = {
	solid: designVar("accent"),
	solidHover: designVar("accentHover"),
	text: designVar("link"),
	textOnDark: STANDALONE_MARKETING.textOnDark,
	tint: designVar("tint"),
	bullet: designVar("bullet"),
	brand: designVar("brand"),
};

/** The site's fonts, else Geist as before. */
const BODY_FONT = `var(--ae-font,var(--font-geist-sans,ui-sans-serif)),ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`;
const HEADING_FONT = `var(--ae-heading-font,var(--ae-font,var(--font-geist-sans,ui-sans-serif))),ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`;

/**
 * The landing page's stylesheet, printed with it (guest-landing.tsx) so the
 * HTML alone styles the page: it does not wait for the app stylesheet, and the
 * unit test renders the same markup and rules the server sends. Its colours
 * are the theme's, copied for pages like this one in
 * lib/theme/standalone-page.ts (L light, D dark, M the marketing accent).
 *
 * The editor is inside this page (in `.ael-stage`), so no rule here may
 * restyle it: `.ael`, `.ael-stage` and `.ael-rest` only say where they are and
 * how big, and every other rule sits under `.ael-c`, the class on the blocks
 * of copy above and below the editor. None is in a cascade layer, so the app's
 * layered styles never override one.
 *
 * Open, the page scrolls and the editor has a frame in the hero: the window
 * less a margin, so everything the editor sizes by the window still fits.
 * `contain:layout` makes the frame what the editor's `position:fixed` parts
 * (the account and help buttons, the work bar, toasts, its own dialogs) are
 * placed in, so they sit in the frame's corners and scroll with it rather
 * than floating over the copy. Closed (the attribute on <html> is "closed"),
 * the copy is gone and the frame is the whole window, which is the guest
 * editor as it was before this page.
 *
 * On a narrow screen, and on a touch screen of any width, the frame is the
 * whole window from the start, out of sight until the page is closed
 * (visibility and pointer-events are the two properties here that do reach
 * the editor, for that): an editor inside a page scrolled by touch takes the
 * touches, so those get a screenshot there instead.
 */
export const GUEST_LANDING_CSS = `
.ael{min-height:100dvh;background:${L.surface}}
html[${GUEST_LANDING_ATTR}="closed"] .ael{min-height:0;background:none}
html[${GUEST_LANDING_ATTR}="closed"] .ael-c{display:none}
.ael-stage{position:relative;height:max(520px,calc(100dvh - 48px));margin:0 24px;border-radius:14px;overflow:hidden;contain:layout;background:${D.page};box-shadow:0 24px 60px rgb(0 0 0 / 0.28),0 0 0 1px rgb(0 0 0 / 0.14)}
html[${GUEST_LANDING_ATTR}="closed"] .ael-stage{position:fixed;top:0;left:0;width:100%;height:100dvh;margin:0;border-radius:0;box-shadow:none;contain:none;visibility:visible;pointer-events:auto}
.ael-c{color:${L.text};font-family:${BODY_FONT};font-size:16px;font-weight:400;line-height:1.55;letter-spacing:normal;text-align:left;-webkit-font-smoothing:antialiased}
.ael-c *,.ael-c *::before,.ael-c *::after{box-sizing:border-box}
.ael-c h1,.ael-c h2,.ael-c h3,.ael-c p,.ael-c ul,.ael-c dl,.ael-c dt,.ael-c dd{margin:0;padding:0}
.ael-c ul{list-style:none}
.ael-c a{color:${M.text};text-decoration:none}
.ael-c a:hover{text-decoration:underline}
.ael-c button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
.ael-c :focus-visible{outline:2px solid ${M.solid};outline-offset:2px}
.ael-c img{display:block;max-width:100%;height:auto}
.ael-c .ael-bar{display:flex;align-items:center;gap:12px;padding:12px 24px}
.ael-c .ael-logo{width:164px;height:30px;object-fit:contain;object-position:left center}
.ael-c .ael-name{font-size:20px;font-weight:800;letter-spacing:-.01em}
.ael-c .ael-bar a:has(.ael-name){color:inherit;text-decoration:none}
.ael-c .ael-bar-link{color:inherit;font-size:15px;text-decoration:none;padding:6px 8px}
.ael-c .ael-bar-link:hover{text-decoration:underline}
.ael-c .ael-bar-actions{margin-left:auto;display:flex;align-items:center;gap:8px}
.ael-c .ael-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 20px;border:1px solid transparent;border-radius:12px;font-size:15px;font-weight:600;line-height:1.2;white-space:nowrap;text-decoration:none}
.ael-c .ael-btn-primary{background:${M.solid};color:${L.onAccent};box-shadow:0 6px 16px color-mix(in srgb,${M.solid} 30%,transparent)}
.ael-c .ael-btn-primary:hover{background:${M.solidHover}}
.ael-c .ael-btn-ghost{background:${L.page};color:${L.text};border-color:${L.borderStrong}}
.ael-c .ael-btn-ghost:hover{background:${L.surfaceRaised}}
.ael-c .ael-btn-lg{min-height:52px;padding:14px 26px;border-radius:14px;font-size:16px}
.ael-c .ael-btn-sm{min-height:36px;padding:6px 14px;border-radius:10px;font-size:14px}
.ael-c .ael-hero{padding:20px 24px 24px;text-align:center}
.ael-c .ael-eyebrow{display:inline-block;margin-bottom:14px;padding:6px 12px;border-radius:999px;background:${M.tint};color:${M.text};font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
.ael-c h1{color:${L.text};font-family:${HEADING_FONT};font-size:clamp(32px,4.4vw,48px);font-weight:800;line-height:1.08;letter-spacing:-.02em;text-wrap:balance}
.ael-c .ael-lead{max-width:880px;margin:14px auto 0;color:${L.muted};font-size:18px;text-wrap:pretty}
.ael-c .ael-cta-row{display:flex;flex-wrap:wrap;justify-content:center;gap:12px;margin-top:22px}
.ael-c .ael-note{margin-top:10px;color:${L.muted};font-size:14px}
.ael-c .ael-hero-shot{display:none}
.ael-c .ael-shot{width:100%;border:1px solid ${L.border};border-radius:14px;background:${L.page};box-shadow:0 18px 40px rgb(0 0 0 / 0.14)}
.ael-c .ael-frame{position:relative;width:100%;overflow:hidden;border:1px solid ${L.border};border-radius:14px;background:${L.page}}
.ael-c .ael-frame iframe,.ael-c .ael-frame video{position:absolute;inset:0;width:100%;height:100%;border:0;display:block;object-fit:contain;background:#000}
.ael-c .ael-frame-fixed{border:0;border-radius:12px;background:none}
.ael-c .ael-frame-fixed iframe{position:static;height:100%;background:none}
.ael-c .ael-frame-tall{max-width:420px;margin-inline:auto}
.ael-c .ael-sec.ael-template .ael-shot,.ael-c .ael-sec.ael-template .ael-media video,.ael-c .ael-sec.ael-template .ael-media img{display:block;width:auto;max-width:100%;max-height:min(70vh,640px);margin-inline:auto;align-self:center;object-fit:contain}
.ael-c .ael-post{margin-inline:auto}
.ael-c .ael-post-link{margin:0;text-align:center}
.ael-c .ael-caption{margin-top:10px;color:${L.muted};font-size:14px;text-align:center}
.ael-c .ael-stage-bar{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0 24px;padding:0 2px 12px;color:${L.muted};font-size:14px}
.ael-c .ael-live{display:inline-flex;align-items:center;gap:10px}
.ael-c .ael-live::before{content:"";width:8px;height:8px;border-radius:50%;background:${M.brand};box-shadow:0 0 0 4px color-mix(in srgb,${M.brand} 18%,transparent)}
.ael-rest{margin-top:64px}
.ael-c .ael-anchor{position:absolute}
.ael-c .ael-sec{padding:56px max(24px,calc((100% - 1032px) / 2));border-top:1px solid ${L.border}}
.ael-c h2{color:${L.text};font-family:${HEADING_FONT};font-size:clamp(26px,3.2vw,34px);font-weight:700;line-height:1.15;letter-spacing:-.01em}
.ael-c .ael-sub{max-width:64ch;margin-top:10px;color:${L.muted}}
.ael-c .ael-feat{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);align-items:center;gap:44px;margin-top:48px}
.ael-c .ael-feat-flip{grid-template-columns:minmax(0,6fr) minmax(0,5fr)}
.ael-c .ael-feat-flip .ael-feat-text{order:2}
.ael-c h3{color:${L.text};font-size:22px;font-weight:700;line-height:1.25}
.ael-c .ael-points{display:grid;gap:10px;margin-top:14px}
.ael-c .ael-points li{position:relative;padding-left:26px;color:${L.text}}
.ael-c .ael-points li::before{content:"";position:absolute;left:4px;top:.55em;width:8px;height:8px;border-radius:50%;background:${M.solid}}
.ael-c .ael-connect{padding:24px;border-radius:14px;background:${D.page};color:${D.text};box-shadow:0 18px 40px rgb(0 0 0 / 0.2)}
.ael-c .ael-connect-label{color:${D.muted};font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase}
.ael-c .ael-code{display:block;margin-top:10px;padding:12px 14px;border:1px solid ${D.border};border-radius:10px;background:${D.surface};color:${M.textOnDark};font-family:var(--font-geist-mono,ui-monospace),ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;overflow-wrap:anywhere}
.ael-c .ael-chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.ael-c .ael-chip{padding:6px 12px;border:1px solid ${D.borderStrong};border-radius:999px;background:${D.surface};color:${D.text};font-size:13px;font-weight:600}
.ael-c .ael-connect p{margin-top:14px;color:${D.muted};font-size:14px}
.ael-c .ael-aud{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:28px}
.ael-c .ael-card{padding:20px;border:1px solid ${L.border};border-radius:14px;background:${L.page}}
.ael-c .ael-card h3{font-size:17px}
.ael-c .ael-card p{margin-top:6px;color:${L.muted};font-size:15px}
.ael-c .ael-plans{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin-top:28px}
.ael-c .ael-plan{display:flex;flex-direction:column;padding:20px;border:1px solid ${L.border};border-radius:14px;background:${L.page}}
.ael-c .ael-plan-buy{width:100%;margin-top:auto}
.ael-c .ael-dev{margin-top:16px;color:${L.text}}
.ael-c .ael-plan ul{margin-bottom:20px}
.ael-c .ael-plan h3{font-size:16px}
.ael-c .ael-plan-price{margin-top:6px;color:${L.text};font-size:26px;font-weight:800;letter-spacing:-.01em;white-space:nowrap}
.ael-c .ael-plan-price span{color:${L.muted};font-size:14px;font-weight:600;letter-spacing:0}
.ael-c .ael-plan-tag{margin-top:8px;color:${L.muted};font-size:14px}
.ael-c .ael-plan ul{display:grid;gap:8px;margin-top:14px;color:${L.text};font-size:14px}
.ael-c .ael-plan li{position:relative;padding-left:18px}
.ael-c .ael-plan li::before{content:"";position:absolute;left:2px;top:.6em;width:6px;height:6px;border-radius:50%;background:${M.bullet}}
.ael-c .ael-fine{margin-top:20px;color:${L.muted};font-size:14px}
.ael-c .ael-faq{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:28px 44px;margin-top:28px}
.ael-c .ael-faq dt{color:${L.text};font-weight:700}
.ael-c .ael-faq dd{margin-top:6px;color:${L.muted};font-size:15px}
.ael-c .ael-end{padding:56px 24px;border-top:1px solid ${M.tint};background:${M.tint};text-align:center}
.ael-c .ael-end .ael-sub{margin-left:auto;margin-right:auto}
.ael-c .ael-foot{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 20px;padding:20px 24px 28px;border-top:1px solid ${L.border};color:${L.muted};font-size:14px}
@media (min-width:901px){
.ael-c .ael-plan h3{min-height:2.5em}
}
@media (max-width:900px),(hover:none) and (pointer:coarse){
.ael-stage{position:fixed;top:0;left:0;width:100%;height:100dvh;margin:0;border-radius:0;box-shadow:none;contain:none;visibility:hidden;pointer-events:none}
.ael-c .ael-stage-bar{display:none}
.ael-c .ael-hero-shot{display:block;max-width:984px;margin:32px auto 0}
}
@media (max-width:900px){
.ael-c .ael-bar{padding:10px 16px}
.ael-c .ael-bar-signup{display:none}
.ael-c .ael-hero{padding:28px 20px 8px}
.ael-rest{margin-top:40px}
.ael-c .ael-sec{padding:40px 20px}
.ael-c .ael-end{padding:40px 20px}
.ael-c .ael-feat,.ael-c .ael-feat-flip{grid-template-columns:minmax(0,1fr);gap:20px;margin-top:36px}
.ael-c .ael-feat-flip .ael-feat-text{order:0}
.ael-c .ael-aud{grid-template-columns:minmax(0,1fr)}
.ael-c .ael-plans{grid-template-columns:repeat(2,minmax(0,1fr))}
.ael-c .ael-faq{grid-template-columns:minmax(0,1fr)}
}
@media (max-width:560px){
.ael-c .ael-lead{font-size:17px}
.ael-c .ael-plans{grid-template-columns:minmax(0,1fr)}
.ael-c .ael-logo{width:142px;height:26px}
}
.ael-c .ael-plans.ael-plans-one{grid-template-columns:minmax(0,1fr);max-width:420px}
.ael-c .ael-text p{max-width:72ch;white-space:pre-line;overflow-wrap:anywhere}
.ael-c .ael-text h2+p{margin-top:14px}
.ael-c .ael-text a{text-decoration:underline;text-underline-offset:3px}
.ael-c .ael-text strong{color:${L.text};font-weight:700}
.ael-c .ael-flow+.ael-sec:not(:has(h2)){margin-top:-36px;padding-top:0;border-top:0}
.ael-c .ael-text p+p{margin-top:14px}
.ael-c .ael-text ul{max-width:72ch;list-style:disc;padding-left:1.4em;overflow-wrap:anywhere}
.ael-c .ael-text li+li{margin-top:6px}
.ael-c .ael-text li::marker{color:${M.solid}}
.ael-c .ael-text h2+ul,.ael-c .ael-text p+ul,.ael-c .ael-text ul+p,.ael-c .ael-text ul+ul{margin-top:14px}
.ael-c .ael-button{text-align:center}
.ael-c .ael-flow+.ael-button{text-align:left}
@media (max-width:900px){
.ael-c .ael-flow+.ael-sec:not(:has(h2)){margin-top:-22px;padding-top:0}
}
.ael-c .ael-quote{max-width:72ch;margin:0;padding-left:20px;border-left:4px solid ${M.solid}}
.ael-c .ael-quote blockquote{margin:0;color:${L.text};font-size:clamp(20px,2.4vw,24px);font-weight:500;line-height:1.4;white-space:pre-line}
.ael-c .ael-quote blockquote::before{content:"\\201C"}
.ael-c .ael-quote blockquote::after{content:"\\201D"}
.ael-c .ael-quote figcaption{display:flex;flex-direction:column;margin-top:14px;color:${L.muted};font-size:15px}
.ael-c .ael-quote strong,.ael-c .ael-contact strong{color:${L.text};font-weight:700}
.ael-c .ael-facts{margin-top:20px}
.ael-c .ael-facts>div{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,3fr);gap:4px 24px;padding:12px 0;border-top:1px solid ${L.border}}
.ael-c .ael-facts>div:first-child{border-top:0}
.ael-c .ael-facts dt{color:${L.text};font-weight:700}
.ael-c .ael-facts dd{color:${L.muted};white-space:pre-line;overflow-wrap:anywhere}
.ael-c .ael-contact{display:flex;flex-direction:column;align-items:flex-start;gap:4px;margin-top:16px;color:${L.muted};font-style:normal}
.ael-c .ael-files{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px;margin-top:28px}
.ael-c .ael-file{display:flex;flex-direction:column;overflow:hidden;border:1px solid ${L.border};border-radius:14px;background:${L.page}}
.ael-c .ael-file img{width:100%;height:180px;padding:12px;object-fit:contain;background:${L.surfaceRaised}}
.ael-c .ael-file-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-top:auto;padding:12px 16px;font-size:15px}
.ael-c .ael-file-row span{min-width:0;overflow-wrap:anywhere}
.ael-c .ael-file-row a{flex:none;font-weight:600}
.ael-c .ael-files-all{margin-top:24px}
.ael-c .ael-files-all button:disabled{opacity:.6;cursor:default}
.ael-c .ael-files-note{display:block;margin-top:10px;color:${L.muted};font-size:14px}
.ael-c .ael-files-note:empty{display:none}
@media (max-width:560px){
.ael-c .ael-facts>div{grid-template-columns:minmax(0,1fr)}
}
`;
