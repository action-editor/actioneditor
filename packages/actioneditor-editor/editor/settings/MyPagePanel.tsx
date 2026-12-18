import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Button, Input, Label } from "@actioneditor/ui";
import { type LoadChoices, PageEditor, type PickChoice } from "@/components/pages/page-editor";
import { usePageEditorLabels } from "@/components/pages/page-editor-labels";
import { handleProblem, normalizeHandle } from "@/lib/pages/handles";
import type { EditRules } from "@/lib/pages/kind-settings";
import { MEMBER_KIND } from "@/lib/pages/kinds";
import type { PageBlock } from "@/lib/pages/types";
import { settingsAddress } from "./settings-address";

/**
 * Settings → My page: the person's
 * own page on this site at /u/<page name>. They pick the page name (checked
 * as they type D8), build the page from
 * blocks, and save it as a draft or publish it. Read and written through
 * /api/pages/mine. What they may add, delete, move or hide, the blocks the
 * site puts on every page, and who may make a page at all are the site
 * owner's settings for member pages (stage 3).
 *
 * Signed out, where the site lets anyone make a member page (stage 6), the
 * same panel makes a guest's page: the server keeps its key in an http-only
 * cookie and the panel shows the edit link to keep (the editor address with
 * #page-key=…, which this panel reads and hands to the server on opening).
 * Signed in with a guest page's key, the page moves to the account. A guest
 * may keep several pages on one browser (switch between them, make another)
 * and delete the one open.
 */

/** The fragment an edit link carries; never sent to a server by the browser. */
const KEY_FRAGMENT = /(?:^#|&)page-key=([A-Za-z0-9_-]{43})(?:&|$)/;

interface MyPage {
  on: boolean;
  handle: string | null;
  hidden: boolean;
  hiddenReason: string | null;
  renameFrom: string | null;
  suggested: string;
  blocks: PageBlock[];
  published: boolean;
  updatedAt: string | null;
  reserved: string[];
  rules: EditRules;
  above: PageBlock[];
  below: PageBlock[];
  canEdit: boolean;
  needs: string[];
  lapsed: "keep" | "edit" | "hide" | null;
  /** A guest's page (signed out). */
  guest?: boolean;
  hasPage?: boolean;
  editKey?: string | null;
  /** The browser's other guest pages, and whether another may be made. */
  others?: { slot: number; handle: string | null; published: boolean }[];
  canMakeAnother?: boolean;
  /** Signed in with a guest page's key on this browser: moved to the account, or kept apart because the account has a page. */
  adopted?: "moved" | "has-page" | "missing";
  /** Block types the site lets signed-in visitors add to member pages, and whether this page takes them. */
  visitorTypes?: string[];
  visitorsOn?: boolean;
  /** Page views and template copies, the last 30 days and in all (lib/pages/counts.ts). */
  counts?: { views30: number; viewsAll: number; copies30: Record<string, number>; copiesAll: Record<string, number> };
}

type Load = { kind: "loading" } | { kind: "signedOut" } | { kind: "error"; message: string } | { kind: "ok"; data: MyPage };

type Check =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "free"; handle: string }
  | { kind: "problem"; reason: "short" | "long" | "characters" | "reserved" | "taken" };

async function post(body: Record<string, unknown>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const res = await fetch("/api/pages/mine", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  const out = ((await res?.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return { ok: Boolean(res?.ok), body: out };
}

/** The member's own things for app blocks (GET /api/pages/mine?choices=…). One function for the panel's life, so choices load once. */
const loadChoices: LoadChoices = async (source) => {
  const resp = await fetch(`/api/pages/mine?choices=${source}`, { credentials: "same-origin" });
  if (!resp.ok) throw new Error(String(resp.status));
  const body = (await resp.json()) as { choices?: PickChoice[] };
  return body.choices ?? [];
};

export const MyPagePanel: React.FC = () => {
  const t = useTranslations("editorSettings.myPage");
  const locale = useLocale();
  const { labels, translate } = usePageEditorLabels();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [name, setName] = useState("");
  const [check, setCheck] = useState<Check>({ kind: "idle" });
  const [blocks, setBlocks] = useState<PageBlock[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const nameId = useId();
  const checkSeq = useRef(0);

  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const visitorsId = useId();

  const reload = useCallback(async () => {
    try {
      // An edit link being opened: hand its key to the server, then take it off the address.
      const fromLink = typeof window === "undefined" ? null : KEY_FRAGMENT.exec(window.location.hash)?.[1];
      if (fromLink) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
        const opened = await post({ action: "open", key: fromLink });
        if (!opened.ok) setMessage({ error: true, text: String(opened.body.error ?? t("guest.linkFailed")) });
      }
      const res = await fetch("/api/pages/mine", { credentials: "same-origin" });
      if (res.status === 401) return setLoad({ kind: "signedOut" });
      const data = (await res.json().catch(() => ({}))) as MyPage & { error?: string };
      if (!res.ok) return setLoad({ kind: "error", message: data.error ?? t("loadError") });
      setLoad({ kind: "ok", data });
      if (data.adopted === "moved") setMessage({ error: false, text: t("guest.moved") });
      if (data.adopted === "has-page") setMessage({ error: true, text: t("guest.hasPage") });
      setName(data.handle ?? data.suggested);
      setBlocks(data.blocks);
      setDirty(false);
      setCheck({ kind: "idle" });
      setConfirmDelete(false);
    } catch {
      setLoad({ kind: "error", message: t("loadError") });
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const data = load.kind === "ok" ? load.data : null;

  // The live check: the shape here at once, then whether anyone holds it.
  useEffect(() => {
    if (!data) return;
    const handle = normalizeHandle(name);
    if (!name.trim() || handle === data.handle) {
      setCheck({ kind: "idle" });
      return;
    }
    const problem = handleProblem(handle, data.reserved);
    if (problem) {
      setCheck({ kind: "problem", reason: problem });
      return;
    }
    const seq = ++checkSeq.current;
    setCheck({ kind: "checking" });
    const timer = setTimeout(async () => {
      const out = await post({ action: "check", handle });
      if (seq !== checkSeq.current) return;
      if (out.body.ok === true) setCheck({ kind: "free", handle });
      else if (typeof out.body.reason === "string") setCheck({ kind: "problem", reason: out.body.reason as "taken" });
      else setCheck({ kind: "idle" });
    }, 350);
    return () => clearTimeout(timer);
  }, [name, data]);

  if (load.kind === "loading") return <p className="text-1 text-text-muted">{t("loading")}</p>;
  if (load.kind === "signedOut") return <p className="text-1 text-text-muted">{t("signedOut")}</p>;
  if (load.kind === "error") return <p role="alert" className="text-1 text-warning">{load.message}</p>;
  const d = load.data;
  if (!d.on) return <p className="text-1 text-text-muted">{t("off")}</p>;

  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const url = d.handle ? `${origin}/u/${d.handle}` : null;
  const date = (iso: string) => new Date(iso).toLocaleDateString(locale);

  const claim = async () => {
    setBusy(true);
    setMessage(null);
    const out = await post({ action: "claim", handle: name });
    setBusy(false);
    const result = out.body.result;
    if (!out.ok) return setMessage({ error: true, text: String(out.body.error ?? t("saveError")) });
    if (result === "ok" || result === "same") {
      setMessage({ error: false, text: t("claimed", { handle: String(out.body.handle) }) });
      // Keep unsaved blocks: only the name changed.
      const keep = blocks;
      const wasDirty = dirty;
      await reload();
      if (wasDirty) {
        setBlocks(keep);
        setDirty(true);
      }
      return;
    }
    setMessage({ error: true, text: result === "too_soon" ? t("tooSoon") : result === "hidden" ? t("hiddenNoRename") : t("problem.taken") });
  };

  const save = async (publish: boolean) => {
    setBusy(true);
    setMessage(null);
    const out = await post({ action: "save", blocks, publish });
    setBusy(false);
    if (!out.ok) return setMessage({ error: true, text: String(out.body.error ?? t("saveError")) });
    setMessage({ error: false, text: publish ? t("publishedNow") : d.published ? t("unpublished") : t("savedDraft") });
    await reload();
  };


  /** Switch to another of this browser's guest pages, start another, or delete the open one. */
  const guestAction = async (body: Record<string, unknown>, done?: string) => {
    setBusy(true);
    setMessage(null);
    const out = await post(body);
    setBusy(false);
    if (!out.ok) return setMessage({ error: true, text: String(out.body.error ?? t("saveError")) });
    await reload();
    if (done) setMessage({ error: false, text: done });
  };

  const editLink = d.guest && d.editKey ? `${origin}/guest?settings=my-page#page-key=${d.editKey}` : null;
  const copyLink = async () => {
    if (!editLink) return;
    await navigator.clipboard?.writeText(editLink).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handle = normalizeHandle(name);
  const canClaim = d.canEdit && !busy && check.kind === "free" && handle !== d.handle && !d.hidden && !d.renameFrom;
  const notAllowed = d.needs.length ? t("needs", { products: d.needs.join(" / ") }) : t("notAllowed");

  return (
    <div className="space-y-4 pb-4">
      <div>
        <h3 className="text-2 font-medium text-text-primary">{t("title")}</h3>
        <p className="text-1 text-text-muted mt-1">{t("intro")}</p>
        {d.guest && <p className="text-1 text-text-muted mt-1">{t("guest.intro")}</p>}
      </div>

      {d.guest && !d.canEdit && d.hasPage && <p role="alert" className="text-1 text-warning">{t("guest.off")}</p>}

      {editLink && (
        <div className="space-y-2 rounded-md border border-border p-3">
          <p className="text-1 font-medium text-text-primary">{t("guest.linkTitle")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Input readOnly className="flex-1 min-w-0" value={editLink} aria-label={t("guest.linkTitle")} onFocus={(e) => e.currentTarget.select()} />
            <Button type="button" size="sm" variant="outline" onClick={() => void copyLink()}>
              {copied ? t("guest.copied") : t("guest.copy")}
            </Button>
          </div>
          <p className="text-1 text-text-muted">{t("guest.linkHelp")}</p>
          <a className="text-1 underline" href={`/login?next=${encodeURIComponent(settingsAddress("my-page"))}`}>
            {t("guest.signUp")}
          </a>
        </div>
      )}

      {d.guest && ((d.others?.length ?? 0) > 0 || d.canMakeAnother) && (
        <div className="space-y-2 rounded-md border border-border p-3">
          <p className="text-1 font-medium text-text-primary">{t("guest.pagesTitle")}</p>
          <ul className="space-y-1">
            <li className="text-1 text-text-primary">
              {d.hasPage ? (d.handle ?? t("guest.untitled")) : t("guest.newPage")} · {t("guest.open")}
            </li>
            {d.others?.map((o) => (
              <li key={o.slot}>
                <button type="button" className="text-1 underline" disabled={busy} onClick={() => void guestAction({ action: "switch", slot: o.slot })}>
                  {o.handle ?? t("guest.untitled")}
                </button>{" "}
                <span className="text-1 text-text-muted">· {o.published ? t("guest.publishedTag") : t("guest.draftTag")}</span>
              </li>
            ))}
          </ul>
          {d.canMakeAnother && (
            <Button type="button" size="sm" variant="outline" disabled={busy || dirty} onClick={() => void guestAction({ action: "new" })}>
              {t("guest.another")}
            </Button>
          )}
          <p className="text-1 text-text-muted">{t("guest.anotherHelp")}</p>
        </div>
      )}

      {!d.canEdit && (
        <p role="alert" className="text-1 text-warning">
          {notAllowed} {d.lapsed === "hide" ? t("keptHidden") : d.updatedAt ? t("keptAsIs") : ""}
        </p>
      )}

      {d.hidden && (
        <p role="alert" className="text-1 text-warning">
          {d.hiddenReason ? t("hidden", { reason: d.hiddenReason }) : t("hiddenNoReason")}
        </p>
      )}

      <div className="space-y-2">
        <Label htmlFor={nameId}>{t("nameLabel")}</Label>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-1 text-text-muted">{origin}/u/</span>
          <Input id={nameId} className="max-w-60" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} disabled={d.hidden || !d.canEdit} />
          <Button type="button" size="sm" disabled={!canClaim} onClick={() => void claim()}>
            {d.handle ? t("rename") : t("claim")}
          </Button>
        </div>
        <p className="text-1 text-text-muted" aria-live="polite">
          {check.kind === "checking"
            ? t("checking")
            : check.kind === "free"
              ? t("free", { handle: check.handle })
              : check.kind === "problem"
                ? t(`problem.${check.reason}`)
                : d.renameFrom
                  ? t("renameFrom", { date: date(d.renameFrom) })
                  : d.guest
                    ? t("guest.nameHelp")
                    : t("nameHelp")}
        </p>
      </div>

      <div className="space-y-1">
        <p className="text-1 text-text-primary">
          {d.hidden ? (
            t("hiddenStatus")
          ) : d.published && url ? (
            <>
              {t("publishedAt")}{" "}
              <a className="underline" href={url} target="_blank" rel="noopener noreferrer">
                {url}
              </a>
            </>
          ) : (
            d.guest ? t("guest.draftStatus") : t("draftStatus")
          )}
        </p>
        {d.updatedAt && <p className="text-1 text-text-muted">{t("updated", { date: date(d.updatedAt) })}</p>}
        {!d.guest && d.counts && (d.published || d.counts.viewsAll > 0) && (
          <p className="text-1 text-text-muted">{t("counts.views", { recent: d.counts.views30, all: d.counts.viewsAll })}</p>
        )}
        {!d.guest &&
          d.counts &&
          blocks
            .filter((b) => b.type === "template" && (d.counts?.copiesAll[b.id] ?? 0) > 0)
            .map((b) => (
              <p key={b.id} className="text-1 text-text-muted">
                {t("counts.copies", {
                  name: typeof b.props.title === "string" && b.props.title ? b.props.title : t("counts.template"),
                  recent: d.counts?.copies30[b.id] ?? 0,
                  all: d.counts?.copiesAll[b.id] ?? 0,
                })}
              </p>
            ))}
      </div>

      {d.canEdit && (
        <PageEditor
          kind={MEMBER_KIND}
          blocks={blocks}
          labels={labels}
          translate={translate}
          rules={d.rules}
          above={d.above}
          below={d.below}
          loadChoices={d.guest ? undefined : loadChoices}
          onChange={(next) => {
            setBlocks(next);
            setDirty(true);
            setMessage(null);
          }}
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        {d.canEdit && (
          <Button type="button" disabled={busy || !d.handle || d.hidden} onClick={() => void save(true)}>
            {t("publish")}
          </Button>
        )}
        {(d.canEdit || d.published) && (
          <Button type="button" variant="outline" disabled={busy || (!dirty && !d.published)} onClick={() => void save(false)}>
            {d.published ? t("unpublish") : t("saveDraft")}
          </Button>
        )}
        {url && (
          <a className="text-1 underline" href={url} target="_blank" rel="noopener noreferrer">
            {t("view")}
          </a>
        )}
      </div>
      {!d.handle && <p className="text-1 text-text-muted">{t("needName")}</p>}
      {!d.guest && (d.visitorTypes?.length ?? 0) > 0 && d.updatedAt && (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <input
              id={visitorsId}
              type="checkbox"
              checked={d.visitorsOn === true}
              disabled={busy}
              onChange={async (e) => {
                const on = e.target.checked;
                setBusy(true);
                setMessage(null);
                const out = await post({ action: "visitors", on });
                setBusy(false);
                if (!out.ok) return setMessage({ error: true, text: String(out.body.error ?? t("saveError")) });
                setLoad({ kind: "ok", data: { ...d, visitorsOn: on } });
              }}
            />
            <Label htmlFor={visitorsId}>{t("visitors.toggle")}</Label>
          </div>
          <p className="text-1 text-text-muted">{t("visitors.help")}</p>
        </div>
      )}
      {d.guest && d.hasPage && (
        <div className="space-y-2">
          {confirmDelete ? (
            <div role="group" aria-label={t("guest.delete")} className="space-y-2 rounded-md border border-warning p-3">
              <p className="text-1 text-text-primary">{t("guest.deleteConfirm")}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void guestAction({ action: "delete" }, t("guest.deleted"))}>
                  {t("guest.deleteYes")}
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmDelete(false)}>
                  {t("guest.cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}>
              {t("guest.delete")}
            </Button>
          )}
        </div>
      )}
      {message && (
        <p role={message.error ? "alert" : "status"} className={`text-1 ${message.error ? "text-warning" : "text-text-primary"}`}>
          {message.text}
        </p>
      )}
    </div>
  );
};
