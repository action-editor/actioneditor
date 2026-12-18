/**
 * Gets a page going again when one of its built files (/assets/…) was missing.
 *
 * For about a minute after a publish the site's address can hand out the new
 * page while its new files still answer 404, and AI Studio's file layer sends
 * that 404 with the files' year-long "immutable" header (it answers before
 * src/server.ts, so the server cannot change it). The browser then keeps the
 * 404: the page shows but never starts, on this visit and on every later one,
 * because an ordinary reload asks the browser's cache again.
 *
 * This script runs before any built file. When one fails it finds every kept
 * 404, fetches those files again past the cache (waiting for them while a
 * publish is still going out), and then:
 *   - a page that never started, or shows only the full-page error because its
 *     own code was missing, is reloaded, at most 3 times in 5 minutes;
 *   - a page that is running is left alone, so nothing unsaved is dropped.
 *     Chrome does not try a failed module again within one visit, so the part
 *     that failed needs the Reload its error message offers
 *     (PanelErrorBoundary), which now gets the file and not the kept 404.
 *     A stylesheet whose own file was missing is put on the page again. One
 *     whose file is there is left as it is: its error came from something it
 *     imports from another site (a font stylesheet the network refused), and
 *     putting it on again would fail the same way every few seconds.
 * Offline, or without sessionStorage to count reloads in, it never reloads.
 *
 * It is text, not a function, because it must run when no bundle has loaded.
 * `test/missing-asset-recovery.test.ts` and the browser test of the same name
 * run this very text.
 */

/** Set on `window` once React runs the page (components/asset-recovery.tsx). */
export const PAGE_STARTED_GLOBAL = "__AE_PAGE_STARTED__";

/**
 * When a whole-page error boundary last caught a missing file
 * (lib/util/stale-deploy-reload.ts): the page runs but holds nothing to lose.
 * A time, not a flag, so "Try again" working does not leave it set for good.
 */
export const PAGE_FAILED_GLOBAL = "__AE_PAGE_FAILED_AT__";
const FAILED_FOR_MS = 120_000;

export const MISSING_ASSET_SCRIPT = `(function(w,d){
var KEY="ae_asset_reloads",WAITS=[2000,4000,8000,15000,30000,30000],SETTLE=3000;
var busy=false,again=false,sheets=[],state={};
function ours(u){try{var x=new URL(u,w.location.href);return x.origin===w.location.origin&&x.pathname.indexOf("/assets/")===0?x.href:""}catch(e){return""}}
function started(){return !!w.${PAGE_STARTED_GLOBAL}&&!(Date.now()-w.${PAGE_FAILED_GLOBAL}<${FAILED_FOR_MS})}
function timings(){try{return w.performance.getEntriesByType("resource")}catch(e){return[]}}
function files(){var seen={};function add(u){u=u&&ours(u);if(u)seen[u]=1}
timings().forEach(function(e){add(e.name)});
d.querySelectorAll("script[src],link[href]").forEach(function(e){add(e.src||e.href)});
return Object.keys(seen)}
function kept(u){return w.fetch(u,{cache:"force-cache"}).then(function(r){return r.ok?"ok":"missing"},function(){return"offline"})}
function fresh(u){return w.fetch(u,{cache:"reload"}).then(function(r){return r.ok?"ok":"missing"},function(){return"offline"})}
function not(urls,states){return urls.filter(function(u,i){return states[i]!=="ok"})}
function refetch(urls,n){if(!urls.length)return Promise.resolve(true);
return Promise.all(urls.map(fresh)).then(function(s){var left=not(urls,s);
if(!left.length)return true;
if(n>=WAITS.length)return s.indexOf("offline")<0;
return new Promise(function(r){w.setTimeout(r,WAITS[n])}).then(function(){return refetch(left,n+1)})})}
function mayReload(){try{var now=Date.now(),a=JSON.parse(w.sessionStorage.getItem(KEY)||"[]").filter(function(t){return now-t<300000});
if(a.length>=3)return false;a.push(now);w.sessionStorage.setItem(KEY,JSON.stringify(a));return true}catch(e){return false}}
function restyle(){sheets=sheets.filter(function(l){var st=state[l.href];if(!st)return true;
if(st!=="ok"&&l.parentNode)l.parentNode.insertBefore(l.cloneNode(),l.nextSibling);return false})}
function settled(){return new Promise(function(r){function go(){w.setTimeout(r,SETTLE)}if(d.readyState==="complete")go();else w.addEventListener("load",go,{once:true})})}
function recover(){if(busy){again=true;return}busy=true;
var all=files();
Promise.all(all.map(kept)).then(function(s){all.forEach(function(u,i){state[u]=s[i]});return refetch(not(all,s),0)}).then(function(online){
return settled().then(function(){if(started())restyle();else if(online&&mayReload()){w.location.reload();return}
busy=false;if(again){again=false;recover()}})}).catch(function(){busy=false})}
w.addEventListener("error",function(e){var t=e.target;if(!t||t===w||!t.tagName)return;
if(!ours(t.src||t.href||""))return;
if(t.tagName==="LINK"&&t.rel==="stylesheet")sheets.push(t);
recover()},true);
w.addEventListener("vite:preloadError",recover);
w.addEventListener("unhandledrejection",function(e){var m=String(e.reason&&e.reason.message||e.reason||"");
if(/dynamically imported module|Importing a module script failed/i.test(m))recover()});
w.addEventListener("load",function(){if(timings().some(function(e){return e.responseStatus>=400&&ours(e.name)}))recover()});
})(window,document)`;
