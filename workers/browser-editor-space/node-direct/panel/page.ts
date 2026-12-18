import { PAGE_LOCALE_NAMES, PAGE_TEXT } from "./page-text";
import { themeCss } from "./theme";

/**
 * The control page: one HTML document, plain script, no build step. Colours and type are the editor's
 * (theme.ts); words are in the editor's languages (page-text.ts). Everything
 * it shows comes from /ui/me and /ui/state and is set with textContent, so
 * nothing a job returns can inject markup.
 */

const CSS = `
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:var(--text-2)/1.5 var(--font-ui);-webkit-font-smoothing:antialiased}
main{max-width:1080px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:20px;font-weight:600;margin:0}
h2{font-size:var(--text-3);font-weight:600;margin:0 0 12px}
a{color:var(--link)}
:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.skip{position:absolute;left:-9999px;top:8px;background:var(--card);color:var(--ink);padding:8px 12px;border-radius:var(--radius-4);z-index:10}
.skip:focus{left:8px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:18px;flex-wrap:wrap}
.top{display:flex;align-items:center;gap:8px}
.top select{width:auto;padding:4px 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-5);padding:16px;box-shadow:0 1px 2px rgb(0 0 0 / .04)}
.grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:16px}
@media (max-width:820px){.grid{grid-template-columns:1fr}}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin:0;padding:0;list-style:none}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card-2);border-radius:999px;padding:3px 10px;font-size:var(--text-1);color:var(--muted)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--gray-8);flex:none}
.dot.on{background:var(--ok-dot)}.dot.off{background:var(--bad-dot)}.dot.wait{background:var(--warn-dot)}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.tabs button{border:1px solid var(--line);background:transparent;color:var(--ink);border-radius:var(--radius-4);padding:6px 10px;font:inherit;cursor:pointer}
.tabs button:hover{background:var(--hover)}
.tabs button[aria-selected=true]{background:var(--brand);border-color:var(--brand);color:var(--brand-contrast)}
form label{display:block;font-size:var(--text-1);font-weight:500;color:var(--muted);margin:12px 0 4px}
form label.check{display:flex;gap:8px;align-items:center;color:var(--ink);font-size:var(--text-2);font-weight:400}
input,select,textarea{width:100%;font:inherit;color:var(--ink);background:var(--page);border:1px solid var(--field-line);border-radius:var(--radius-4);padding:8px}
input:hover,select:hover,textarea:hover{border-color:var(--gray-8)}
input[type=checkbox]{width:auto;accent-color:var(--brand)}
textarea{min-height:110px;resize:vertical}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid transparent;border-radius:var(--radius-4);min-height:36px;padding:7px 14px;font:inherit;font-weight:500;cursor:pointer;background:var(--brand);color:var(--brand-contrast);text-decoration:none}
.btn:hover{filter:brightness(1.08)}
.btn.ghost{background:transparent;color:var(--ink);border-color:var(--field-line)}
.btn.ghost:hover{background:var(--hover);filter:none}
.btn.sm{min-height:28px;padding:3px 10px;font-size:var(--text-1)}
.btn:disabled{opacity:.5;cursor:default}
.muted{color:var(--muted)}.small{font-size:var(--text-1)}.err{color:var(--bad)}
.run{border-top:1px solid var(--line);padding:10px 0}
.run:first-child{border-top:0}
.row{display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.bar{height:6px;border-radius:3px;background:var(--gray-4);overflow:hidden;margin:6px 0}
.bar>i{display:block;height:100%;background:var(--brand);transition:width .3s}
.files a{display:inline-block;margin:4px 10px 0 0}
.file{margin-top:4px}
.saved{color:var(--ok)}
code{font-size:12.5px;background:var(--card-2);border:1px solid var(--line);border-radius:var(--radius-2);padding:0 4px}
pre{white-space:pre-wrap;background:var(--card-2);border:1px solid var(--line);border-radius:var(--radius-4);padding:8px;max-height:200px;overflow:auto;font-size:13px}
.live{aspect-ratio:16/9;background:#000;color:#b4b4b4;border-radius:var(--radius-4);display:flex;align-items:center;justify-content:center;overflow:hidden}
.live img{width:100%;height:100%;object-fit:contain}
.newkey{border:1px solid var(--brand);border-radius:var(--radius-4);padding:10px;margin:8px 0}
.center{max-width:30rem;margin:12vh auto;text-align:center}
.stack>*+*{margin-top:16px}
.line{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

const SCRIPT = `
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (k === "class") e.className = v; else if (k === "text") e.textContent = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v); } for (const k of kids) if (k) e.append(k); return e; };
const framed = window.top !== window;
const app = $("#app");
let state = null, recipe = null, liveOn = false, liveTimer = null, pollTimer = null;

// ── language: the picker's choice, else the browser's first one we have, else English
const LOCALES = Object.keys(window.LOCALE_NAMES);
function pickLang() {
  const saved = (() => { try { return localStorage.getItem("ae-space-lang"); } catch { return null; } })();
  if (saved && LOCALES.includes(saved)) return saved;
  for (const l of navigator.languages || [navigator.language || "en"]) { const c = String(l).toLowerCase().split("-")[0]; if (LOCALES.includes(c)) return c; }
  return "en";
}
const LANG = pickLang();
document.documentElement.lang = LANG;
const TABLE = (window.PAGE_TEXT || {})[LANG] || {};
/** The page's words in the visitor's language; {name} parts filled from vars. */
function t(key, vars) { let s = TABLE[key] || key; if (vars) for (const [k, v] of Object.entries(vars)) s = s.split("{" + k + "}").join(String(v)); return s; }
/** The same, with {name} parts that are elements (links, buttons): returns a list of nodes. */
function tn(key, parts) { const s = TABLE[key] || key; return s.split(/(\\{[a-zA-Z]+\\})/).filter(Boolean).map((bit) => { const m = /^\\{([a-zA-Z]+)\\}$/.exec(bit); return m && parts[m[1]] ? parts[m[1]] : bit; }); }
const langName = (() => { try { const d = new Intl.DisplayNames([LANG], { type: "language" }); return (code) => d.of(code); } catch { return null; } })();
/** A form's own words (recipes.ts): language names in the visitor's language, voice descriptions part by part. */
function tr(text, value) {
  if (TABLE[text]) return TABLE[text];
  if (value && LOCALES.includes(value) && langName && !/\\s/.test(text)) return langName(value) || text;
  const voice = /^(.+) \\((.+), (female|male)\\)$/.exec(text);
  if (voice) {
    const names = { "Spanish": "es", "French": "fr", "Italian": "it", "Portuguese": "pt", "Hindi": "hi", "Japanese": "ja", "Chinese": "zh" };
    const lang = names[voice[2]] && langName ? langName(names[voice[2]]) : t(voice[2]);
    return voice[1] + " (" + lang + ", " + t(voice[3]) + ")";
  }
  return text;
}
/** A job's progress line: known steps translated, with any detail after ": " kept. */
function trLabel(label) { if (!label) return ""; if (TABLE[label]) return TABLE[label]; const i = label.indexOf(": "); return i > 0 && TABLE[label.slice(0, i)] ? TABLE[label.slice(0, i)] + label.slice(i) : label; }

// ── a polite announcer for things that change on their own (a job finishing), for screen readers
function announce(text) { const a = $("#announce"); if (!a) return; a.textContent = ""; setTimeout(() => { a.textContent = text; }, 50); }

function fmtSize(n) { return n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : n > 1e3 ? Math.round(n / 1e3) + " KB" : n + " B"; }
function fmtTime(ms) { const s = Math.round(ms / 1000); return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + (s % 60) + " s"; }

function langPicker() {
  const sel = el("select", { "aria-label": t("Language"), onchange: (e) => { try { localStorage.setItem("ae-space-lang", e.target.value); } catch {} location.reload(); } },
    ...LOCALES.map((c) => el("option", { value: c, text: window.LOCALE_NAMES[c], selected: c === LANG, lang: c })));
  return sel;
}

async function boot() {
  const me = await (await fetch("/ui/me", { cache: "no-store" })).json();
  if (me.allowed) return owner();
  app.replaceChildren(el("div", { class: "center card stack" },
    el("div", { class: "top", style: "justify-content:flex-end" }, langPicker()),
    el("h1", { text: t("This is an Action Editor worker") }),
    el("p", { class: "muted", text: t("It runs video jobs for the person who set it up.") }),
    me.signedIn ? el("p", { class: "small muted", text: t("You are signed in as {name}. Only this Space's owner can use its page.", { name: me.name }) }) : null,
    me.signInReady
      ? (me.signedIn
          ? el("form", { method: "post", action: "/logout" }, el("button", { class: "btn ghost", text: t("Sign out") }))
          : el("a", { class: "btn", href: framed ? location.origin + "/login" : "/login", target: framed ? "_blank" : null, rel: "noopener", text: framed ? t("Owner? Sign in (opens a new tab)") : t("Owner? Sign in with Hugging Face") }))
      : el("p", { class: "small muted", text: t("Owner: turn on Hugging Face sign-in (hf_oauth: true in this Space's README) to use this page.") })
  ));
}

async function load() {
  const r = await fetch("/ui/state", { cache: "no-store" });
  if (r.status === 403) return boot();
  state = await r.json();
  return state;
}

async function owner() {
  await load();
  app.replaceChildren(
    el("header", {},
      el("div", {}, el("h1", { text: t("Your Action Editor worker") }), el("div", { class: "small muted", id: "who" })),
      el("div", { class: "top" }, el("ul", { class: "chips", id: "chips", "aria-label": t("Space status") }), langPicker()),
    ),
    el("div", { class: "grid" },
      el("div", { class: "stack" },
        el("section", { class: "card", "aria-labelledby": "h-run" }, el("h2", { id: "h-run", text: t("Run something") }), el("div", { class: "tabs", role: "tablist", "aria-label": t("Job types"), id: "tabs" }), el("div", { id: "form", role: "tabpanel" })),
        el("section", { class: "card", "aria-labelledby": "h-live" }, el("div", { class: "row" }, el("h2", { id: "h-live", text: t("Live view") }), el("button", { class: "btn ghost sm", id: "liveBtn", "aria-expanded": "false", "aria-controls": "live", onclick: toggleLive, text: t("Show") })),
          el("div", { class: "live", id: "live" }, el("span", { class: "small", text: t("Shows this Space's editor tab while it works.") }))),
      ),
      el("div", { class: "stack" },
        el("section", { class: "card", id: "jobs", "aria-labelledby": "h-runs", tabindex: "-1" }, el("h2", { id: "h-runs", text: t("Recent jobs") }), el("div", { id: "runs" })),
        el("section", { class: "card", id: "bucket", "aria-labelledby": "h-bucket" }),
        el("section", { class: "card", id: "mcp", "aria-labelledby": "h-mcp" }),
      ),
    ),
    el("div", { id: "announce", class: "sr", role: "status", "aria-live": "polite" }),
  );
  renderTabs();
  pick(state.recipes[0].id);
  paint();
  void paintMcp();
  pollTimer = setInterval(async () => { if (await load()) paint(); }, 1500);
}

let headShown = "", runsShown = "", runStates = {};
function paint() {
  const head = JSON.stringify([state.user, state.mode, state.worker, state.trusted, state.editor, state.bucket]);
  if (head !== headShown) {
    headShown = head;
    $("#who").replaceChildren(t("Signed in as {name}", { name: state.user }) + " · ", el("form", { method: "post", action: "/logout", style: "display:inline" }, el("button", { class: "btn ghost sm", text: t("Sign out") })));
    const chips = [];
    const chip = (cls, text) => chips.push(el("li", { class: "chip" }, el("span", { class: "dot " + cls, "aria-hidden": "true" }), text));
    chip("on", t("Running"));
    chip("", state.mode === "direct" ? t("Direct mode: jobs from your own machines") : t("Linked to your Action Editor account"));
    if (state.mode === "linked") chip(state.worker === "up" ? "on" : "wait", state.worker === "up" ? t("Account jobs: ready") : t("Account jobs: starting"));
    if (state.mode === "direct") chip(state.trusted ? "on" : "wait", t("Trusted machines: {n}", { n: state.trusted || 0 }));
    const ed = state.editor;
    chip(ed.paired ? "on" : ed.open ? "wait" : "", ed.paired ? t("Editor tab ready") : ed.open ? t("Editor tab starting") : t("Editor tab closed (opens for a job)"));
    const b = state.bucket || { state: "off" };
    chip({ ready: "on", checking: "wait", error: "off", off: "" }[b.state], { ready: t("Saving to {bucket}", { bucket: b.label }), checking: t("Checking your bucket"), error: t("Bucket not saving"), off: t("Files kept until restart") }[b.state]);
    $("#chips").replaceChildren(...chips);
  }
  paintBucket(state.bucket || { state: "off" });
  const runs = state.runs;
  for (const r of runs) {
    const was = runStates[r.id];
    if (was && was !== r.state && (r.state === "done" || r.state === "failed")) announce(trTitle(r.title) + ": " + t(r.state === "done" ? "Done" : "Failed"));
    runStates[r.id] = r.state;
  }
  // Repaint only on a change, so a focused button (Cancel, a download) keeps its focus between polls.
  const sig = JSON.stringify(runs) + (state.bucket && state.bucket.state);
  if (sig === runsShown) return;
  runsShown = sig;
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.focusKey : null;
  $("#runs").replaceChildren(...(runs.length ? runs.map(runView) : [el("p", { class: "muted small", text: t("Nothing yet. Jobs you run here show up with their files.") })]));
  if (focused) { const again = document.querySelector('[data-focus-key="' + focused + '"]'); if (again) again.focus(); }
}

function trTitle(title) { return TABLE[title] || title; }

function runView(r) {
  const live = r.state === "queued" || r.state === "running";
  const took = r.startedAt ? fmtTime((r.finishedAt || Date.now()) - r.startedAt) : "";
  const stateText = t({ queued: "Waiting", running: "Running", done: "Done", failed: "Failed", cancelled: "Cancelled" }[r.state]);
  const title = trTitle(r.title);
  const pct = Math.round(r.progress * 100);
  return el("article", { class: "run", "aria-label": title + ", " + stateText },
    el("div", { class: "row" }, el("strong", { text: title }), el("span", { class: "small muted", text: stateText + (took ? " · " + took : "") })),
    live ? el("div", { class: "bar", role: "progressbar", "aria-label": title, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }, el("i", { style: "width:" + pct + "%" })) : null,
    live ? el("div", { class: "row small muted" }, el("span", { text: trLabel(r.label) }), el("button", { class: "btn ghost sm", "data-focus-key": "cancel-" + r.id, "aria-label": t("Cancel {name}", { name: title }), text: t("Cancel"), onclick: () => post("/ui/cancel/" + r.id) })) : null,
    r.error ? el("div", { class: "small err", role: "alert", text: t(r.error) }) : null,
    r.text ? el("pre", { text: r.text }) : null,
    r.files.length ? el("ul", { class: "files small", style: "list-style:none;margin:0;padding:0" }, ...r.files.map((f) => el("li", { class: "file" },
      el("a", { href: "/ui/file/" + f.sha + "?name=" + encodeURIComponent(f.name), download: f.name, "data-focus-key": "file-" + r.id + "-" + f.sha, text: "⬇ " + f.name + " (" + fmtSize(f.size) + ")" }),
      f.bucketKey ? el("span", { class: "saved", title: f.bucketKey }, el("span", { "aria-hidden": "true", text: "✓ " }), t("Saved in your bucket")) : null,
      f.bucketError ? el("span", { class: "err", text: " " + t("Not saved to your bucket: {error}", { error: f.bucketError }) }) : null,
    ))) : null,
    !live && state.bucket && state.bucket.state === "ready" && r.files.some((f) => f.bucketError)
      ? el("button", { class: "btn ghost sm", style: "margin-top:6px", text: t("Save again"), onclick: async (e) => { e.target.disabled = true; await post("/ui/save/" + r.id); await load(); paint(); } })
      : null,
  );
}

let bucketShown = "", bucketList = null, bucketListAsked = false;
async function loadBuckets() {
  bucketListAsked = true;
  try { bucketList = await (await fetch("/ui/buckets", { cache: "no-store" })).json(); } catch (e) { bucketList = { error: String(e) }; }
  bucketShown = "";
  paintBucket(state.bucket || { state: "off" });
}
function paintBucket(b) {
  const box = $("#bucket");
  const signin = state.bucketMode !== "secrets";
  if (signin && !bucketListAsked) void loadBuckets();
  const sig = JSON.stringify([b, bucketList]);
  if (sig === bucketShown) return;
  bucketShown = sig;
  const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener", text });
  const kids = [el("h2", { id: "h-bucket", text: t("Your Hugging Face bucket") })];
  if (b.state === "ready") kids.push(
    el("p", { class: "small" }, ...tn("Every file made here is saved to {bucket}, in a folder per day, and so is the job list. They stay after the Space restarts.", { bucket: link("https://huggingface.co/buckets/" + b.label.split("/").slice(0, 2).join("/"), b.label) })),
  );
  else if (b.state === "checking") kids.push(el("p", { class: "small muted", text: t("Checking that {bucket} can be written…", { bucket: b.label }) }));
  else if (b.state === "error") kids.push(
    el("p", { class: "small err", role: "alert", text: (b.label ? b.label + ": " : "") + b.error }),
    el("button", { class: "btn ghost sm", text: t("Check again"), onclick: async () => { await post("/ui/bucket/check"); await load(); paint(); } }),
  );
  else kids.push(el("p", { class: "small muted", text: t("Files made here stay on the Space only until it restarts. Pick a private bucket in your Hugging Face account to keep them.") }));
  if (!signin) { box.replaceChildren(...kids); return; }
  const L = bucketList;
  const refresh = el("button", { class: "btn ghost sm", title: t("Look again for your buckets"), "aria-label": t("Look again for your buckets"), text: "↻", onclick: () => loadBuckets() });
  if (!L) kids.push(el("p", { class: "small muted", text: t("Looking for your buckets…") }));
  else if (L.needSignIn) kids.push(el("p", { class: "small" }, ...tn("To save to your buckets, {signIn} and allow this Space to write to your repositories (it can write to a bucket of yours, not make or delete one).", { signIn: el("a", { href: "/login", text: t("sign in again") }) })));
  else if (L.error) kids.push(el("p", { class: "small err", role: "alert", text: L.error }), refresh);
  else if (!L.buckets.length) kids.push(el("p", { class: "small" }, ...tn("You have no bucket yet: {create} (choose Private; my-videos is a good name), then press {refresh}.", { create: link(L.newUrl, t("create your first one")), refresh })));
  else {
    const sel = el("select", { "aria-label": t("Bucket to save to"), style: "flex:1;min-width:12rem;width:auto" }, ...L.buckets.map((id) => el("option", { value: id, text: id, selected: id === (L.current || (b.state === "ready" ? b.label : "")) })));
    const msg = el("span", { class: "small", role: "status" });
    const use = el("button", { class: "btn sm", text: L.current ? t("Save here instead") : t("Save to this bucket"), onclick: async () => {
      use.disabled = true; msg.textContent = t("Checking…");
      const r = await post("/ui/bucket/use", { bucket: sel.value });
      msg.textContent = r && r.error ? r.error : "";
      msg.className = r && r.error ? "small err" : "small";
      use.disabled = false; await load(); await loadBuckets(); void paintMcp();
    } });
    kids.push(
      el("div", { class: "line" }, sel, use, refresh),
      el("p", { class: "small muted" }, ...tn("Or {create} (Private) and press ↻ to pick it.", { create: link(L.newUrl, t("create a new bucket")) })),
      msg,
    );
  }
  box.replaceChildren(...kids);
}

let newKey = null;
async function paintMcp() {
  const box = $("#mcp");
  let L;
  try { L = await (await fetch("/ui/mcp/keys", { cache: "no-store" })).json(); } catch (e) { L = { error: String(e), keys: [] }; }
  const copyRow = (value, label) => {
    const input = el("input", { value, readonly: true, "aria-label": label, style: "flex:1;min-width:10rem;font-family:ui-monospace,monospace;font-size:12.5px", onfocus: (e) => e.target.select() });
    return el("div", { class: "line", style: "margin:6px 0" }, input, el("button", { class: "btn ghost sm", text: t("Copy"), onclick: async (e) => { await navigator.clipboard.writeText(value).catch(() => input.select()); e.target.textContent = t("Copied"); announce(t("Copied")); } }));
  };
  const label = el("input", { placeholder: t("What it is for, such as Claude on my laptop"), "aria-label": t("Name of the new key"), maxlength: "80", style: "flex:1;min-width:10rem;width:auto" });
  const msg = el("span", { class: "small", role: "status" });
  const make = el("button", { class: "btn sm", text: t("Make a key"), onclick: async () => {
    make.disabled = true;
    const r = await post("/ui/mcp/keys", { label: label.value });
    make.disabled = false;
    if (r.error) { msg.textContent = r.error; msg.className = "small err"; return; }
    newKey = { url: r.url, key: r.key, endpoint: r.endpoint };
    await paintMcp();
    const first = $("#mcp .newkey input"); if (first) first.focus();
  } });
  const kids = [
    el("h2", { id: "h-mcp", text: t("Connect an AI assistant (MCP)") }),
    el("p", { class: "small", text: t("Claude and other assistants can run these jobs on your Space directly, over MCP: they talk to this Space only, never to Action Editor. Make a key, then add the address it gives you to your assistant.") }),
  ];
  if (L.error) kids.push(el("p", { class: "small err", role: "alert", text: L.error }));
  if (!L.known) kids.push(el("p", { class: "small", text: t("The Space restarted: your keys come back from your bucket once it is ready above. Until then assistants are turned away.") }));
  else if (!L.kept) kids.push(el("p", { class: "small muted", text: t("Keys are kept in your bucket. Without one, a restart of the Space ends every key.") }));
  if (newKey) kids.push(
    el("div", { class: "newkey" },
      el("strong", { class: "small", text: t("Your new key's address (shown only now):") }),
      copyRow(newKey.url, t("Key address")),
      el("ul", { class: "small", style: "margin:6px 0 0;padding-left:18px" },
        el("li", {}, el("strong", { text: t("Claude (claude.ai, Desktop):") + " " }), t("Settings → Connectors → Add custom connector, and paste the address.")),
        el("li", {}, el("strong", { text: t("Claude Code:") + " " }), copyRow("claude mcp add --transport http my-space " + newKey.url, "Claude Code")),
        el("li", {}, el("strong", { text: t("Other assistants:") + " " }), t("the address above, or {endpoint} with the header Authorization: Bearer {key}.", { endpoint: newKey.endpoint, key: newKey.key })),
      ),
      el("p", { class: "small muted", text: t("Anyone with this address can run jobs on your Space: keep it like a password, and revoke it below if it gets out. Your Space must stay public for assistants to reach it (its page and this address are locked).") }),
      el("button", { class: "btn ghost sm", text: t("Done, hide it"), onclick: () => { newKey = null; void paintMcp(); } }),
    ),
  );
  kids.push(el("div", { class: "line" }, label, make), msg);
  if (L.keys && L.keys.length) kids.push(el("ul", { style: "margin:10px 0 0;padding:0;list-style:none" }, ...L.keys.map((k) => el("li", { class: "row small", style: "border-top:1px solid var(--line);padding:6px 0" },
    el("span", {}, el("strong", { text: k.label }), el("span", { class: "muted", text: " · " + t("made {date}", { date: new Date(k.createdAt).toLocaleDateString(LANG) }) + " · " + (k.lastUsedAt ? t("last used {date}", { date: new Date(k.lastUsedAt).toLocaleString(LANG) }) : t("not used yet")) })),
    el("button", { class: "btn ghost sm", "aria-label": t("Revoke {name}", { name: k.label }), text: t("Revoke"), onclick: async (e) => { e.target.disabled = true; await post("/ui/mcp/keys/" + k.id + "/revoke"); await paintMcp(); } }),
  ))));
  box.replaceChildren(...kids);
}

function renderTabs() {
  const tabs = $("#tabs");
  tabs.replaceChildren(...state.recipes.map((r) => el("button", { type: "button", role: "tab", id: "tab-" + r.id, "aria-controls": "form", "data-id": r.id, text: trTitle(r.title), onclick: () => pick(r.id) })));
  // Arrow keys move between the tabs (the WAI-ARIA tabs pattern); Tab goes on into the form.
  tabs.addEventListener("keydown", (e) => {
    const all = [...tabs.querySelectorAll("[role=tab]")];
    const i = all.indexOf(document.activeElement);
    if (i < 0) return;
    const next = e.key === "ArrowRight" ? (i + 1) % all.length : e.key === "ArrowLeft" ? (i - 1 + all.length) % all.length : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault(); all[next].focus(); pick(all[next].dataset.id);
  });
}

function pick(id) {
  recipe = state.recipes.find((r) => r.id === id);
  for (const b of document.querySelectorAll("#tabs [role=tab]")) { const on = b.dataset.id === id; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }
  $("#form").setAttribute("aria-labelledby", "tab-" + id);
  const form = el("form", { onsubmit: submit, onchange: showIfs, oninput: showIfs }, el("p", { class: "small muted", text: tr(recipe.blurb) }));
  for (const f of recipe.fields) {
    const id = "f_" + f.name;
    let input;
    if (f.kind === "textarea") input = el("textarea", { id, name: f.name, required: f.required });
    else if (f.kind === "select") input = el("select", { id, name: f.name }, ...f.options.map((o) => el("option", { value: o.value, text: tr(o.label, o.value), selected: o.value === f.value })));
    else if (f.kind === "checkbox") input = el("input", { id, name: f.name, type: "checkbox", checked: f.value === true });
    else if (f.kind === "file") input = el("input", { id, name: f.name, type: "file", accept: f.accept, required: f.required });
    else input = el("input", { id, name: f.name, type: f.kind === "number" ? "number" : "text", value: f.value ?? "", min: f.min, max: f.max, step: f.step, required: f.required });
    const wrap = f.kind === "checkbox" ? el("label", { class: "check", "data-field": f.name }, input, tr(f.label)) : el("div", { "data-field": f.name }, el("label", { for: id, text: tr(f.label) }), input);
    form.append(wrap);
  }
  form.append(el("div", { class: "line", style: "margin-top:14px" }, el("button", { class: "btn", id: "go", text: t("Run") }), el("span", { class: "small muted", id: "formMsg", role: "status" })));
  $("#form").replaceChildren(form);
  showIfs();
}

function showIfs() {
  const form = $("#form form");
  if (!form) return;
  for (const f of recipe.fields) {
    if (!f.showIf) continue;
    const other = form.elements[f.showIf.field];
    const v = other.type === "checkbox" ? other.checked : other.value;
    form.querySelector('[data-field="' + f.name + '"]').hidden = !f.showIf.is.includes(v);
  }
}

function uploadFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", "/ui/upload");
    x.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    if (file.type) x.setRequestHeader("content-type", file.type);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => { const r = JSON.parse(x.responseText || "{}"); x.status === 200 ? resolve(r) : reject(new Error(r.error || t("Upload failed."))); };
    x.onerror = () => reject(new Error(t("Upload failed.")));
    x.send(file);
  });
}

async function submit(e) {
  e.preventDefault();
  const form = e.target, msg = $("#formMsg"), go = $("#go");
  go.disabled = true; msg.className = "small muted";
  try {
    const values = {}, files = {};
    for (const f of recipe.fields) {
      const input = form.elements[f.name];
      if (f.kind === "file") {
        const file = input.files[0];
        if (!file) continue;
        const up = await uploadFile(file, (p) => { msg.textContent = t("Uploading {name}: {pct}%", { name: file.name, pct: Math.round(p * 100) }); });
        files[f.name] = up.sha;
      } else if (f.kind === "checkbox") values[f.name] = input.checked;
      else if (f.kind === "number") values[f.name] = input.value === "" ? "" : Number(input.value);
      else values[f.name] = input.value;
    }
    msg.textContent = t("Starting…");
    const r = await post("/ui/run", { recipe: recipe.id, values, files });
    if (r.error) throw new Error(t(r.error));
    msg.textContent = t("Started. Follow it under Recent jobs.");
    await load(); paint();
  } catch (err) { msg.className = "small err"; msg.textContent = err.message; }
  finally { go.disabled = false; }
}

async function post(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  return r.json().catch(() => ({}));
}

async function toggleLive() {
  liveOn = !liveOn;
  $("#liveBtn").textContent = liveOn ? t("Hide") : t("Show");
  $("#liveBtn").setAttribute("aria-expanded", String(liveOn));
  clearTimeout(liveTimer);
  const box = $("#live");
  if (!liveOn) { box.replaceChildren(el("span", { class: "small", text: t("Shows this Space's editor tab while it works.") })); return; }
  if (!state.editor.open) { box.replaceChildren(el("span", { class: "small", text: t("Opening the editor tab…") })); await post("/ui/editor/open"); }
  const img = el("img", { alt: t("The Space's editor tab") });
  let shown = false;
  const tick = async () => {
    if (!liveOn) return;
    try {
      const r = await fetch("/ui/frame.jpg", { cache: "no-store" });
      if (r.status === 200) { const url = URL.createObjectURL(await r.blob()); const old = img.src; img.src = url; if (old) URL.revokeObjectURL(old); if (!shown) { box.replaceChildren(img); shown = true; } }
      else if (!shown) box.replaceChildren(el("span", { class: "small", text: state.editor.paired ? t("Waiting for the tab to draw…") : t("Opening the editor tab…") }));
    } catch {}
    liveTimer = setTimeout(tick, 400);
  };
  tick();
}

$("#loading").textContent = t("Loading…");
$(".skip").textContent = t("Skip to the jobs");
boot().catch((e) => { app.textContent = t("Could not load: {error}", { error: e.message }); });
`;

/** JSON for an inline <script>: "<" escaped so no string can close the element. */
const inline = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

export function pageHtml(): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Action Editor worker</title>
<style>${themeCss()}\n${CSS}</style>
</head>
<body>
<a class="skip" href="#jobs">Skip to the jobs</a>
<main id="app"><p class="muted" id="loading">Loading…</p></main>
<script>window.PAGE_TEXT=${inline(PAGE_TEXT)};window.LOCALE_NAMES=${inline(PAGE_LOCALE_NAMES)};</script>
<script>${SCRIPT}</script>
</body>
</html>`;
}
