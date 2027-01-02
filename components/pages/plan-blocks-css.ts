import { designVar } from "@/lib/site/design";

const page = designVar("page");
const raised = designVar("surfaceRaised");
const border = designVar("border");
const strong = designVar("borderStrong");
const text = designVar("text");
const muted = designVar("muted");
const accent = designVar("accent");
const onAccent = designVar("onAccent");
const link = designVar("link");
const tint = designVar("tint");

/** The packages, estimator, research and pipeline blocks of plans, printed with the other rules of site pages (site-page.tsx SITE_CSS). */
export const PLAN_BLOCKS_CSS = `
.ael-c .ael-cp-small{color:${muted};font-size:14px;line-height:1.45;overflow-wrap:anywhere}
.ael-c .ael-cp-muted{color:${muted};font-size:15px;overflow-wrap:anywhere}
.ael-c .ael-cp-body{margin-top:28px}
.ael-c .ael-cp-body:first-child{margin-top:0}
.ael-c .ael-cp-summary{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:32px 56px;align-items:start}
.ael-c .ael-cp-lead{font-size:clamp(19px,2.2vw,24px);line-height:1.45;font-weight:500;text-wrap:pretty;overflow-wrap:anywhere}
.ael-c .ael-cp-for{margin-top:14px;color:${muted}}
.ael-c .ael-cp-links{display:flex;flex-wrap:wrap;gap:8px;margin-top:20px}
.ael-c .ael-cp-in{text-decoration:underline}
.ael-c .ael-cp-links a{display:block;padding:6px 12px;border:1px solid ${border};border-radius:999px;background:${page};font-size:14px;overflow-wrap:anywhere}
.ael-c .ael-cp-facts{display:grid;gap:14px;padding-left:24px;border-left:1px solid ${border};color:${muted};font-size:14px}
.ael-c .ael-cp-facts strong{display:block;color:${text};font-size:32px;font-weight:800;line-height:1.1;letter-spacing:-.02em}
.ael-c .ael-cp-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:24px;border:1px solid ${border};border-radius:16px;background:${page};overflow-wrap:anywhere}
.ael-c .ael-cp-card h3{font-size:18px;line-height:1.35}
.ael-c .ael-cp-pages{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:16px}
.ael-c .ael-cp-pages>:only-child{grid-column:1/-1}
.ael-c .ael-cp-pages h3{font-size:16px}
.ael-c .ael-cp-pages dl{display:grid;gap:12px;margin-top:4px}
.ael-c .ael-cp-pages dt{color:${muted};font-size:13px;font-weight:600}
.ael-c .ael-cp-pages dd{margin-top:2px;font-size:15px}
.ael-c .ael-cp-pages [data-part="fix"]{padding:12px 14px;border-radius:10px;background:${tint}}
.ael-c .ael-cp-pages [data-part="fix"] dt{color:${link}}
.ael-c .ael-cp-pages [data-state]{font-size:15px;font-weight:600}
.ael-c .ael-cp-missing{margin-top:16px;padding:14px 18px;border:1px dashed ${strong};border-radius:12px;font-size:15px}
.ael-c .ael-cp-posts{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,310px),1fr));gap:20px;align-items:start;margin:0;padding:0;list-style:none}
.ael-c .ael-cp-post{display:flex;flex-direction:column;gap:12px;min-width:0;padding:16px;border:1px solid ${border};border-radius:16px;background:${page}}
.ael-c .ael-cp-times{margin:2px 0;font-size:18px;font-weight:800;letter-spacing:-.01em}
.ael-c .ael-cp-words{padding:20px;border-radius:12px;background:${raised};font-size:17px;font-weight:600;line-height:1.4;overflow-wrap:anywhere}
.ael-c .ael-cp-post .ael-frame{width:100%}
.ael-c .ael-cp-watch{border-top:1px solid ${border}}
.ael-c .ael-cp-watch>li{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,5fr);gap:4px 32px;padding:18px 0;border-bottom:1px solid ${border};overflow-wrap:anywhere}
.ael-c .ael-cp-watch h3{font-size:17px}
.ael-c .ael-cp-ways{display:grid;gap:56px;margin:0;padding:0;list-style:none}
.ael-c .ael-cp-ways>li{display:grid;gap:10px;min-width:0;overflow-wrap:anywhere}
.ael-c .ael-cp-ways h3{font-size:clamp(20px,2.4vw,26px);line-height:1.25}
.ael-c .ael-cp-ways>li>p{max-width:760px}
.ael-c .ael-cp-ways>li>ul{margin-top:12px}
.ael-c .ael-cp-recs{border-top:1px solid ${border}}
.ael-c .ael-cp-recs>li{display:grid;gap:4px;padding:16px 0;border-bottom:1px solid ${border}}
.ael-c .ael-cp-camps{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,280px),1fr));gap:16px}
.ael-c .ael-cp-camps>li{gap:6px;padding:16px;font-size:15px}
.ael-c .ael-cp-camps img{width:100%;aspect-ratio:16/9;margin-bottom:6px;border-radius:10px;background:${raised};object-fit:cover}
.ael-c .ael-cp-camps h4{font-size:17px;line-height:1.35}
.ael-c .ael-cp-pay{font-weight:700}
.ael-c .ael-cp-ideas{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin:0;padding:0;list-style:none}
.ael-c .ael-cp-ideas h3{font-size:20px}
.ael-c .ael-cp-script summary{min-height:28px;color:${link};font-size:15px;font-weight:600;cursor:pointer}
.ael-c .ael-cp-script ol{display:grid;gap:6px;margin:8px 0 0;padding-left:20px;font-size:15px;overflow-wrap:anywhere;list-style:decimal}
.ael-c .ael-cp-script dl{display:grid;gap:10px;margin:8px 0 0;font-size:15px;overflow-wrap:anywhere}
.ael-c .ael-cp-script dt{color:${muted};font-size:13px;font-weight:600}
.ael-c .ael-cp-script dd{margin:2px 0 0}
.ael-c .ael-cp-next{color:${link};font-size:14px;font-weight:600}
.ael-c .ael-cp-todo{display:grid;gap:12px;margin:0;padding-left:24px;font-size:17px;overflow-wrap:anywhere;list-style:decimal}
.ael-c .ael-cp-help{margin-top:auto;padding-top:12px;border-top:1px solid ${border};color:${link};font-size:14px;font-weight:600}
.ael-c .ael-cp-count{font-weight:600}
.ael-c .ael-cp-count+*{margin-top:20px}
.ael-c .ael-cp-count+.ael-cp-only{margin-top:6px}
.ael-c .ael-cp-only+*{margin-top:20px}
.ael-c .ael-cp-name{max-width:320px}
.ael-c .ael-cp-name+.ael-cp-posts{margin-top:24px}
.ael-c .ael-cp-more{margin-top:24px}
.ael-c .ael-cp-clip h3{font-size:17px;line-height:1.35;overflow-wrap:anywhere}
.ael-c .ael-cp-clip:target{border-color:${accent};box-shadow:0 0 0 3px color-mix(in srgb,${accent} 28%,transparent)}
.ael-c .ael-cp-clip .ael-media{margin:0}
.ael-c .ael-cp-clip .ael-media video,.ael-c .ael-cp-clip .ael-media img{display:block;width:100%;max-height:min(70vh,560px);border-radius:12px;background:#000;object-fit:contain}
.ael-c .ael-cp-clip .ael-media-gone{padding:28px 16px;border:1px dashed ${strong};border-radius:12px;color:${muted};font-size:14px;text-align:center}
.ael-c .ael-cp-clip summary{min-height:28px;color:${link};font-size:15px;font-weight:600;cursor:pointer}
.ael-c .ael-cp-clip details>*+*{margin-top:10px}
.ael-c .ael-cp-lines{font-size:15px;white-space:pre-line;overflow-wrap:anywhere}
.ael-c .ael-cp-answers{display:flex;flex-wrap:wrap;gap:8px;min-width:0;margin:0;padding:12px 0 0;border:0;border-top:1px solid ${border}}
.ael-c .ael-cp-answers legend{float:left;width:100%;padding:0;color:${muted};font-size:14px}
.ael-c .ael-cp-answers [aria-pressed="true"]::before{content:"";flex:none;width:6px;height:11px;margin:-3px 9px 0 2px;border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(42deg)}
.ael-c .ael-cp-answers .ael-btn-ghost[aria-pressed="true"]{background:${text};border-color:${text};color:${page}}
.ael-c .ael-cp-comments{display:grid;gap:12px;font-size:15px;overflow-wrap:anywhere}
.ael-c .ael-cp-comments li{padding-left:12px;border-left:2px solid ${border}}
.ael-c .ael-cp-comments li>p:last-child{white-space:pre-line}
.ael-c .ael-cp-field{display:grid;gap:6px;justify-items:start;font-size:14px;font-weight:600}
.ael-c .ael-cp-field input,.ael-c .ael-cp-field textarea{width:100%;min-height:44px;padding:9px 12px;border:1px solid ${strong};border-radius:10px;background:${page};color:${text};font:inherit;font-size:16px;font-weight:400}
.ael-c .ael-cp-field textarea{resize:vertical}
.ael-c .ael-cp-calendar{display:grid;gap:40px}
.ael-c .ael-cp-calendar h3{font-size:20px}
.ael-c .ael-cp-days{margin:12px 0 0;padding:0;list-style:none}
.ael-c .ael-cp-days>li{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,5fr);gap:8px 32px;padding:18px 0;border-top:1px solid ${border}}
.ael-c .ael-cp-days>li>p{font-weight:600}
.ael-c .ael-cp-days>li>ul{display:grid;gap:16px}
.ael-c .ael-cp-days>li>ul>li{display:grid;grid-template-columns:88px minmax(0,1fr);gap:4px 12px;overflow-wrap:anywhere}
.ael-c .ael-cp-days time{color:${muted};font-variant-numeric:tabular-nums}
.ael-c .ael-cp-figure strong{font-size:32px;font-weight:800;line-height:1.1;letter-spacing:-.02em}
.ael-c .ael-cp-weeks{margin-top:8px}
.ael-c .ael-cp-weeks ol{position:relative;display:flex;gap:6px;height:80px;margin:0 0 8px;padding:0;border-bottom:1px solid ${border};list-style:none}
.ael-c .ael-cp-weeks li{display:flex;flex:1 1 0;align-items:flex-end;max-width:24px;height:100%}
.ael-c .ael-cp-weeks li>span{width:100%;min-height:2px;border-radius:4px 4px 0 0;background:${strong}}
.ael-c .ael-cp-weeks li[data-last]>span{background:${accent}}
.ael-c .ael-cp-weeks li:hover>span{background:${text}}
.ael-c .ael-cp-weeks li>p{position:absolute;bottom:calc(100% + 6px);left:0;display:none;padding:6px 12px;border-radius:8px;background:${text};color:${page};font-size:14px}
.ael-c .ael-cp-weeks li:hover>p{display:block}
.ael-c .ael-cp-best{display:grid;gap:4px;margin-top:auto;padding-top:12px;border-top:1px solid ${border};font-size:15px}
.ael-c .ael-cp-best a{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.ael-c .ael-cp-table{margin-top:20px}
.ael-c .ael-cp-table summary{min-height:28px;color:${link};font-weight:600;cursor:pointer}
.ael-c .ael-cp-table>div{overflow-x:auto;margin-top:12px}
.ael-c .ael-cp-table table{width:100%;border-collapse:collapse;font-size:15px;font-variant-numeric:tabular-nums}
.ael-c .ael-cp-table :is(th,td){padding:10px 16px 10px 0;border-top:1px solid ${border};font-weight:400;text-align:left;white-space:nowrap}
.ael-c .ael-cp-table :is(th,td):nth-child(n+3){text-align:right}
.ael-c .ael-cp-table thead th{border-top:0;color:${muted};font-size:14px}
.ael-c .ael-cp-accounts{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr));gap:16px 24px}
.ael-c .ael-cp-accounts li{display:flex;gap:12px;align-items:center;min-width:0;overflow-wrap:anywhere}
.ael-c .ael-cp-avatar{display:grid;flex:none;place-items:center;width:44px;height:44px;overflow:hidden;border-radius:999px;background:${tint};color:${link};font-weight:700}
.ael-c .ael-cp-avatar img{width:100%;height:100%;object-fit:cover}
.ael-c .ael-cp-list{border-top:1px solid ${border}}
.ael-c .ael-cp-list li{display:flex;gap:4px 24px;align-items:flex-start;justify-content:space-between;padding:14px 0;border-bottom:1px solid ${border};overflow-wrap:anywhere}
.ael-c .ael-cp-list li>:first-child{min-width:0}
.ael-c .ael-cp-send{max-width:560px;gap:16px}
.ael-c .ael-cp-list+.ael-cp-send{margin-top:24px}
.ael-c .ael-cp-send .ael-btn{align-self:flex-start}
.ael-c .ael-letter-body{max-width:720px;margin:0 auto}
.ael-c .ael-letter-body>*+*{margin-top:16px}
.ael-c .ael-letter-logo{display:block;width:auto;max-width:220px;max-height:88px;object-fit:contain}
.ael-c .ael-pk{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:20px;align-items:stretch}
.ael-c .ael-pk[data-count="1"]{max-width:560px}
.ael-c .ael-pk-card{position:relative;display:flex;flex-direction:column;gap:14px;min-width:0;padding:32px 28px;border:1px solid ${border};border-radius:20px;background:${page};overflow-wrap:anywhere}
.ael-c .ael-pk-best{border:2px solid ${accent};padding:31px 27px;box-shadow:0 18px 44px color-mix(in srgb,${accent} 16%,transparent)}
.ael-c .ael-pk-badge{position:absolute;top:-14px;left:26px;padding:4px 12px;border-radius:999px;background:${accent};color:${onAccent};font-size:13px;font-weight:700}
.ael-c .ael-pk-card h3{font-size:20px}
.ael-c .ael-pk-price{font-size:44px;font-weight:800;line-height:1;letter-spacing:-.03em}
.ael-plan-parts{max-width:1032px;margin:0 auto;padding:24px;display:flex;flex-direction:column;gap:24px;background:transparent}
.ael-c .ael-cp-add{margin-top:auto;align-self:flex-start}
.ael-c .ael-cp-help~.ael-cp-add,.ael-c .ael-cp-add~.ael-cp-add{margin-top:0}
.ael-c .ael-pk-fee{margin:0;font-size:15px;line-height:1.5}
.ael-c .ael-pk-price span{color:${muted};font-size:15px;font-weight:500;letter-spacing:0}
.ael-c .ael-pk-line{color:${muted}}
.ael-c .ael-pk-points{display:grid;gap:10px;padding-top:18px;border-top:1px solid ${border};font-size:15px}
.ael-c .ael-pk-points li{position:relative;padding-left:28px}
.ael-c .ael-pk-points li::before{content:"";position:absolute;left:4px;top:.3em;width:6px;height:11px;border:solid ${accent};border-width:0 2px 2px 0;transform:rotate(42deg)}
.ael-c .ael-pk-card .ael-btn{margin-top:auto;white-space:normal;text-align:center}
.ael-c .ael-pk-card .ael-btn-ghost{border-color:${strong}}
.ael-c .ael-es{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);overflow:hidden;border:1px solid ${border};border-radius:20px;background:${page}}
.ael-c .ael-es fieldset{min-width:0;margin:0;padding:0;border:0}
.ael-c .ael-es legend{padding:0;margin-bottom:12px;font-size:15px;font-weight:700}
.ael-c .ael-es-side{display:grid;gap:28px;align-content:start;padding:28px;background:${raised}}
.ael-c .ael-es-result{display:grid;gap:20px;align-content:start;min-width:0;padding:28px}
.ael-c .ael-es-choices label{position:relative;display:block;margin-top:8px;cursor:pointer}
.ael-c .ael-es-choices input{position:absolute;opacity:0;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
.ael-c .ael-es-choices span{display:block;padding:11px 14px;border:1px solid ${strong};border-radius:10px;background:${page};font-size:15px;font-weight:600}
.ael-c .ael-es-choices input:checked+span{border-color:${accent};box-shadow:inset 0 0 0 1px ${accent};color:${link}}
.ael-c .ael-es-choices input:focus-visible+span{outline:2px solid ${accent};outline-offset:2px}
.ael-c .ael-es-slide{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;margin-top:14px;font-size:15px}
.ael-c .ael-es-slide output{font-weight:700;font-variant-numeric:tabular-nums}
.ael-c .ael-es-slide input{grid-column:1/-1;width:100%;height:28px;margin:0;accent-color:${accent}}
.ael-c .ael-es-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.ael-c .ael-es-wide{grid-column:1/-1}
.ael-c .ael-es-ways{display:flex;flex-wrap:wrap;gap:2px 20px;margin-bottom:12px}
.ael-c .ael-es-ways label{display:flex;align-items:center;gap:8px;min-height:32px;font-size:15px;cursor:pointer}
.ael-c .ael-es-ways input{width:18px;height:18px;margin:0;accent-color:${accent}}
.ael-c .ael-es-entry{display:flex;flex-direction:column;justify-content:space-between;gap:6px;font-size:14px}
.ael-c .ael-es-entry input{width:100%;min-height:44px;padding:8px 12px;border:1px solid ${strong};border-radius:10px;background:${page};color:${text};font:inherit;font-size:16px}
.ael-c .ael-es-sum{display:grid;gap:8px}
.ael-c .ael-es-posts{font-size:18px;line-height:1.4}
.ael-c .ael-es table{width:100%;border-collapse:collapse;table-layout:fixed;font-variant-numeric:tabular-nums}
.ael-c .ael-es th,.ael-c .ael-es td{padding:14px 12px 14px 0;border-top:1px solid ${border};text-align:left;vertical-align:top;font-size:15px;font-weight:400}
.ael-c .ael-es thead th{padding-top:0;border-top:0;color:${muted};font-size:14px}
.ael-c .ael-es td strong{font-size:20px;font-weight:700;overflow-wrap:anywhere}
.ael-c .ael-es td:last-child strong{font-size:24px;font-weight:800;color:${link}}
.ael-c .ael-es-all th{font-weight:700}
.ael-c .ael-es-bar{display:block;height:6px;margin-top:8px;border-radius:3px;background:${raised}}
.ael-c .ael-es-bar span{display:block;height:100%;border-radius:3px;background:${strong};transition:width .2s}
.ael-c .ael-es td:last-child .ael-es-bar span{background:${accent}}
.ael-c .ael-es summary{min-height:28px;color:${link};font-weight:600;cursor:pointer}
.ael-c .ael-es details p{margin-top:8px}
.ael-c .ael-es-keep{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.ael-c .ael-es-keep p{flex-basis:100%}
.ael-c .ael-es-rates{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin-top:14px}
.ael-for-client .ael-c .ael-hero{padding:72px 24px 64px;background:linear-gradient(${tint},${page})}
.ael-for-client .ael-c .ael-sec{padding-top:72px;padding-bottom:72px;border-top:0}
.ael-for-client .ael-c .ael-sec:nth-child(odd of .ael-sec){background:${page}}
.ael-for-client .ael-c .ael-hero:has(+.ael-button){padding-bottom:32px}
.ael-for-client .ael-c .ael-hero+.ael-button{padding-top:0;padding-bottom:64px}
@media (prefers-reduced-motion:reduce){.ael-c .ael-es-bar span{transition:none}}
@media (max-width:900px){
.ael-for-client .ael-c .ael-hero{padding:44px 20px 36px}
.ael-for-client .ael-c .ael-sec{padding-top:48px;padding-bottom:48px}
.ael-c .ael-cp-summary,.ael-c .ael-es,.ael-c .ael-cp-ideas{grid-template-columns:minmax(0,1fr)}
.ael-c .ael-cp-facts{display:flex;flex-wrap:wrap;gap:14px 28px;padding:16px 0 0;border-left:0;border-top:1px solid ${border}}
.ael-c .ael-es-side,.ael-c .ael-es-result{padding:22px 18px}
}
@media (max-width:560px){
.ael-c .ael-cp-watch>li,.ael-c .ael-cp-days>li{grid-template-columns:minmax(0,1fr)}
.ael-c .ael-es thead th:first-child{width:27%}
.ael-c .ael-es th,.ael-c .ael-es td{padding-right:8px}
.ael-c .ael-es tbody th{font-size:14px}
.ael-c .ael-es td strong{font-size:16px}
.ael-c .ael-es td:last-child{padding-right:0}
.ael-c .ael-es td:last-child strong{font-size:16px}
.ael-c .ael-es td strong.ael-es-long{font-size:13px}
}
`;
