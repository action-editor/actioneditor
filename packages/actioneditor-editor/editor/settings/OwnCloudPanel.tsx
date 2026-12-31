import React, { useCallback, useEffect, useState } from "react";
import { Cloud, ExternalLink, KeyRound, Loader2, Power, Sparkles, Unlink } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { Button, Input, Label } from "@actioneditor/ui";
import { deviceHuggingFaceToken, listDeviceComputeConnections } from "@/lib/compute/device";
import { HfSignInReplaced, HF_SPACE_SCOPE, hfMayWakeAnySpace, hfSignInScopes, signInWithHuggingFace } from "@/lib/compute/hf-oauth";
import { createWorkerSpace, hfAccountOf } from "@/lib/compute/hf-worker-space";
import { KEYS_CHANGED_EVENT } from "@/lib/keys/inventory";
import { siteToSetByHand } from "@/lib/node-link/browser-spaces";
import { PROJECT_HOME_HOST } from "@/lib/site/project-home";
import { toast } from "../../stores/notification-store";
import { CopyLine } from "./OwnSpacePanel";
import { openKeysFor } from "./open-keys";

/**
 * Settings → My GPU → Your own cloud machine: a RunPod pod, Hugging Face Space
 * or Modal app running the editor for this account's own jobs (phone, an AI
 * assistant over MCP, a slower computer). Server side: app/api/user/own-cloud,
 * lib/fleet/own-cloud.ts.
 */

type Host = "runpod" | "hf_space" | "modal";

interface Connection {
  host: Host;
  gpu: string | null;
  wakeUrl: string | null;
  idleMinutes: number;
  state: "ready" | "starting" | "asleep";
  tier: string | null;
  lastError: string | null;
  /** Blender on this machine (studio-space-blender.md stage 4): "linked" when the studio fixes its rooms' walls. */
  rooms?: "linked" | "blender" | null;
}

interface Setup {
  runpodReferralUrl: string;
  hfSpaceUrl: string | null;
  modalAppUrl: string | null;
  gpus: readonly { id: string; label: string }[];
}

const API = "/api/user/own-cloud";

/** The account's Hugging Face sign-in as Settings → Keys keeps it (app/api/user/compute-connections). */
interface HfOnAccount {
  method: string;
  scopes?: string[];
}

async function call(method: string, body?: unknown, query = ""): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(`${API}${query}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, data };
}

export function OwnCloudPanel() {
  const t = useTranslations("ownCloud");
  const accountKept = getEditorHost().storage.account;
  const [connections, setConnections] = useState<Connection[]>([]);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [runpodGpu, setRunpodGpu] = useState("");
  const [idle, setIdle] = useState("15");
  const [spaceUrl, setSpaceUrl] = useState("");
  const [modalUrl, setModalUrl] = useState("");
  const [modalSecret, setModalSecret] = useState("");
  // For "Set up my Space": the site's Hugging Face app and the account's sign-in, read up front so the
  // sign-in popup (when one is needed) opens on the click itself.
  const [hfClientId, setHfClientId] = useState<string | null>(null);
  /** The RunPod key saved on the account in Settings → Keys, or null. */
  const [runpodOnAccount, setRunpodOnAccount] = useState<{ hint?: string } | null>(null);
  const [hfOnAccount, setHfOnAccount] = useState<HfOnAccount | null>(null);
  const [hfSignInFirst, setHfSignInFirst] = useState(false);

  const readHf = useCallback(async () => {
    const res = await fetch("/api/user/compute-connections", { credentials: "same-origin" }).catch(() => null);
    const data = res?.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
    if (!data) return;
    setHfClientId(typeof data.huggingFaceClientId === "string" ? data.huggingFaceClientId : null);
    const providers = (data.providers as { id?: string; connection: HfOnAccount | null }[]) ?? [];
    setHfOnAccount(providers.find((p) => p.id === "huggingface")?.connection ?? null);
    setRunpodOnAccount((providers.find((p) => p.id === "runpod")?.connection as { hint?: string } | null | undefined) ?? null);
  }, []);

  useEffect(() => {
    if (!accountKept) return;
    const read = () => void readHf();
    read();
    // A key added or removed in Settings → Keys.
    window.addEventListener(KEYS_CHANGED_EVENT, read);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, read);
  }, [accountKept, readHf]);

  const refresh = useCallback(async () => {
    const { ok, data } = await call("GET");
    if (!ok) return;
    setConnections((data.connections as Connection[]) ?? []);
    setSetup((data.setup as Setup) ?? null);
  }, []);

  useEffect(() => {
    if (!accountKept) return;
    void refresh();
    const id = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(id);
  }, [accountKept, refresh]);

  const run = useCallback(
    async (key: string, fn: () => Promise<{ ok: boolean; data: Record<string, unknown> }>, done: string) => {
      setBusy(key);
      try {
        const { ok, data } = await fn();
        if (ok) toast.success(done);
        else toast.error(String(data.error ?? t("failed")));
        await refresh();
        return ok;
      } finally {
        setBusy(null);
      }
    },
    [refresh, t],
  );

  /**
   * A Hugging Face sign-in in a popup (on the click itself), kept on the account. Returns the scopes
   * Hugging Face granted, or the words to show.
   */
  const signInOntoAccount = async (
    clientId: string,
    scopes: string[],
  ): Promise<{ ok: true; data: Record<string, unknown>; scopes: string[] } | { ok: false; data: Record<string, unknown> }> => {
    let tokens: Awaited<ReturnType<typeof signInWithHuggingFace>>;
    try {
      tokens = await signInWithHuggingFace({ clientId, scopes });
    } catch (e) {
      if (e instanceof HfSignInReplaced) return { ok: false, data: { error: t("hf.oneClickCancelled") } };
      return { ok: false, data: { error: e instanceof Error ? e.message : t("failed") } };
    }
    const saved = await fetch("/api/user/compute-connections", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        provider: "huggingface",
        oauth: {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.expiresAt ? Math.round((tokens.expiresAt - Date.now()) / 1000) : undefined,
          scope: tokens.scopes.join(" "),
        },
      }),
    }).catch(() => null);
    if (!saved?.ok) {
      const said = saved ? ((await saved.json().catch(() => ({}))) as { error?: unknown }).error : null;
      return { ok: false, data: { error: typeof said === "string" ? said : t("failed") } };
    }
    return { ok: true, data: {}, scopes: tokens.scopes };
  };

  /**
   * "Let Action Editor wake my private Space": a private Space made by hand is out of reach of a sign-in
   * with contribute-repos only, so it sleeps on (own-cloud.ts wakeOwnCloud). Signs in again asking for
   * the person's repositories too (HF_WAKE_SCOPES).
   */
  const allowWake = () =>
    run(
      "hf-wake-access",
      async () => {
        if (!hfClientId) return { ok: false, data: { error: t("hf.oneClickNoApp") } };
        const signedIn = await signInOntoAccount(hfClientId, hfSignInScopes(hfOnAccount?.scopes, true));
        await readHf();
        if (!signedIn.ok) return signedIn;
        if (!hfMayWakeAnySpace(signedIn.scopes)) return { ok: false, data: { error: t("hf.wakeAccessNotGranted") } };
        return { ok: true, data: {} };
      },
      t("hf.wakeAccessDone"),
    );

  /**
   * "Set up my Space" (lib/compute/hf-worker-space.ts): copies our worker Space into the person's
   * Hugging Face account with a new Action Editor key as its secret, and saves its address. A sign-in
   * kept on the account: our server does it. One kept in this browser: this tab does it, so that token
   * stays here. No sign-in yet (or one that may not create a Space): signs in first, onto the account.
   */
  const setUpSpace = () =>
    run(
      "hf-create",
      async () => {
        const onDevice = listDeviceComputeConnections().find((c) => c.provider === "huggingface");
        const mayCreate = (scopes?: readonly string[]) => (scopes ?? []).includes(HF_SPACE_SCOPE);
        const accountNeedsSignIn = !hfOnAccount || (hfOnAccount.method === "oauth" && !mayCreate(hfOnAccount.scopes));
        if (onDevice && !hfOnAccount && !hfSignInFirst) return setUpSpaceHere();
        if (accountNeedsSignIn || hfSignInFirst) {
          if (!hfClientId) return { ok: false, data: { error: t("hf.oneClickNoApp") } };
          const signedIn = await signInOntoAccount(hfClientId, hfSignInScopes(hfOnAccount?.scopes));
          if (!signedIn.ok) return signedIn;
          setHfSignInFirst(false);
          await readHf();
        }
        const made = await call("POST", { host: "hf_space", action: "create" });
        // A sign-in that may not create a Space: the next press signs in again, asking for it.
        if (!made.ok && made.data.code === "needs_scope") setHfSignInFirst(true);
        return made;
      },
      t("hf.oneClickDone"),
    );

  /** The same with a Hugging Face sign-in kept in this browser's key vault. */
  const setUpSpaceHere = async (): Promise<{ ok: boolean; data: Record<string, unknown> }> => {
    const vault = await import("../../services/secure-storage");
    const token = await deviceHuggingFaceToken(vault, { hfClientId: async () => hfClientId });
    if (!token.ok) return { ok: false, data: { error: token.message } };
    const account = await hfAccountOf(token.token);
    if (!account) return { ok: false, data: { error: t("hf.oneClickSignInAgain") } };
    const key = await call("POST", { host: "hf_space", action: "key" });
    if (!key.ok || typeof key.data.key !== "string" || typeof key.data.appUrl !== "string") return key.ok ? { ok: false, data: {} } : key;
    const made = await createWorkerSpace({ token: token.token, account, apiKey: key.data.key, appUrl: key.data.appUrl });
    if (!made.ok) {
      // The key was made for this Space only: it goes with the attempt.
      await fetch(`/api/api-keys?id=${encodeURIComponent(String(key.data.keyId))}`, { method: "DELETE", credentials: "same-origin" }).catch(() => null);
      return { ok: false, data: { error: made.message } };
    }
    return call("PUT", { host: "hf_space", spaceUrl: made.spaceUrl });
  };

  if (!accountKept) {
    return (
      <section className="mt-8 space-y-2" aria-labelledby="own-cloud-title">
        <h3 id="own-cloud-title" className="text-sm font-semibold flex items-center gap-2">
          <Cloud className="w-4 h-4" aria-hidden="true" /> {t("title")}
        </h3>
        <p className="text-xs text-text-secondary">{t("guest")}</p>
      </section>
    );
  }

  const byHost = (h: Host) => connections.find((c) => c.host === h);

  const status = (c: Connection | undefined) => {
    if (!c) return null;
    return (
      <div className="text-xs text-text-secondary space-y-1" role="status">
        <p>
          {t(`state.${c.state}`)}
          {c.tier ? ` · ${c.tier === "gemma270m" ? t("tierLight") : t("tierFull")}` : ""}
        </p>
        {c.rooms ? <p>{c.rooms === "linked" ? t("roomsLinked") : t("roomsBlenderOnly")}</p> : null}
        {c.lastError ? <p className="text-red-500">{c.lastError}</p> : null}
        {c.host === "hf_space" && hfClientId && !(hfOnAccount && hfOnAccount.method !== "oauth") && !hfMayWakeAnySpace(hfOnAccount?.scopes) ? (
          <div className="space-y-1 pt-1">
            <Button size="sm" variant="secondary" disabled={busy != null} onClick={() => void allowWake()}>
              {busy === "hf-wake-access" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <KeyRound className="w-3 h-3" aria-hidden="true" />}
              {t("hf.wakeAccess")}
            </Button>
            <p>{t("hf.wakeAccessAbout")}</p>
          </div>
        ) : null}
        <div className="flex gap-2 pt-1">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy != null}
            onClick={() => void run(`${c.host}-wake`, () => call("POST", { host: c.host, action: "wake" }), t("woken"))}
          >
            {busy === `${c.host}-wake` ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <Power className="w-3 h-3" aria-hidden="true" />}
            {t("wake")}
          </Button>
          {c.host === "runpod" ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy != null}
              onClick={() => void run("runpod-stop", () => call("POST", { host: "runpod", action: "stop" }), t("stopped"))}
            >
              {t("stop")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy != null}
            onClick={() => void run(`${c.host}-delete`, () => call("DELETE", undefined, `?host=${c.host}`), t("disconnected"))}
          >
            <Unlink className="w-3 h-3" aria-hidden="true" /> {t("disconnect")}
          </Button>
        </div>
      </div>
    );
  };

  const site = siteToSetByHand();

  const link = (href: string | null | undefined, label: string) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-xs underline inline-flex items-center gap-1">
        {label} <ExternalLink className="w-3 h-3" aria-hidden="true" />
      </a>
    ) : null;

  return (
    <section className="mt-8 space-y-6" aria-labelledby="own-cloud-title">
      <div className="space-y-1">
        <h3 id="own-cloud-title" className="text-sm font-semibold flex items-center gap-2">
          <Cloud className="w-4 h-4" aria-hidden="true" /> {t("title")}
        </h3>
        <p className="text-xs text-text-secondary">{t("intro")}</p>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <h4 className="text-sm font-medium">RunPod</h4>
        <p className="text-xs text-text-secondary">{t("runpod.about")}</p>
        {link(setup?.runpodReferralUrl, t("runpod.signUp"))}
        {status(byHost("runpod"))}
        {runpodOnAccount ? (
          <p className="text-xs text-text-secondary" data-own-cloud-runpod-key>{t("runpod.usesKey", { hint: runpodOnAccount.hint ?? "" })}</p>
        ) : (
          <div className="space-y-1">
            <p className="text-xs text-text-secondary">{byHost("runpod") ? t("runpod.keptKey") : t("runpod.needsKey")}</p>
            <Button size="sm" variant="secondary" onClick={() => openKeysFor("runpod")}>
              <KeyRound className="w-3 h-3" aria-hidden="true" /> {t("runpod.addKey")}
            </Button>
          </div>
        )}
        <div className="flex gap-2">
          <div className="flex-1">
            <Label htmlFor="own-cloud-runpod-gpu">{t("runpod.gpu")}</Label>
            <select
              id="own-cloud-runpod-gpu"
              className="w-full rounded-md border border-border bg-background p-2 text-sm"
              value={runpodGpu}
              onChange={(e) => setRunpodGpu(e.target.value)}
            >
              {(setup?.gpus ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>
          </div>
          <div className="w-32">
            <Label htmlFor="own-cloud-idle">{t("idle")}</Label>
            <Input id="own-cloud-idle" inputMode="numeric" value={idle} onChange={(e) => setIdle(e.target.value)} />
          </div>
        </div>
        <Button
          size="sm"
          disabled={busy != null || (!runpodOnAccount && !byHost("runpod"))}
          onClick={() =>
            void run(
              "runpod-put",
              () => call("PUT", { host: "runpod", gpu: runpodGpu || undefined, idleMinutes: Number(idle) }),
              t("runpod.created"),
            )
          }
        >
          {busy === "runpod-put" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
          {byHost("runpod") ? t("runpod.replace") : t("runpod.create")}
        </Button>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <h4 className="text-sm font-medium">Hugging Face</h4>
        <p className="text-xs text-text-secondary">{t("hf.about")}</p>
        <Button size="sm" disabled={busy != null} onClick={() => void setUpSpace()}>
          {busy === "hf-create" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <Sparkles className="w-3 h-3" aria-hidden="true" />}
          {byHost("hf_space") ? t("hf.oneClickAgain") : t("hf.oneClick")}
        </Button>
        <p className="text-xs text-text-secondary">{t("hf.oneClickAbout")}</p>
        <p className="text-xs text-text-secondary">{t("hf.manual")}</p>
        {link(setup?.hfSpaceUrl ? `${setup.hfSpaceUrl}?duplicate=true` : null, t("hf.duplicate"))}
        {/* On another site the address comes before the key: a copy starts as soon as it has the key, and sends it. */}
        {site ? (
          <>
            <p className="text-xs text-text-secondary">{t("hf.siteFirst", { project: PROJECT_HOME_HOST })}</p>
            <CopyLine label={`${t("direct.variable")}: AE_APP_URL`} value={site} />
          </>
        ) : null}
        <p className="text-xs text-text-secondary">{t(site ? "hf.secretAfter" : "hf.secret")}</p>
        {status(byHost("hf_space"))}
        <Label htmlFor="own-cloud-space">{t("hf.address")}</Label>
        <Input
          id="own-cloud-space"
          value={spaceUrl}
          onChange={(e) => setSpaceUrl(e.target.value)}
          placeholder="https://you-action-editor.hf.space"
        />
        <Button
          size="sm"
          disabled={busy != null || !spaceUrl.trim()}
          onClick={() => void run("hf-put", () => call("PUT", { host: "hf_space", spaceUrl: spaceUrl.trim() }), t("saved"))}
        >
          {t("save")}
        </Button>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <h4 className="text-sm font-medium">Modal</h4>
        <p className="text-xs text-text-secondary">{t("modal.about")}</p>
        {link(setup?.modalAppUrl, t("modal.steps"))}
        {site ? <CopyLine label={t("modal.site", { project: PROJECT_HOME_HOST })} value={`AE_APP_URL=${site}`} /> : null}
        {status(byHost("modal"))}
        <Label htmlFor="own-cloud-modal-url">{t("modal.wakeUrl")}</Label>
        <Input
          id="own-cloud-modal-url"
          value={modalUrl}
          onChange={(e) => setModalUrl(e.target.value)}
          placeholder="https://you--action-editor-worker-wake.modal.run"
        />
        <Label htmlFor="own-cloud-modal-secret">{t("modal.wakeSecret")}</Label>
        <Input
          id="own-cloud-modal-secret"
          type="password"
          autoComplete="off"
          value={modalSecret}
          onChange={(e) => setModalSecret(e.target.value)}
        />
        <Button
          size="sm"
          disabled={busy != null || !modalUrl.trim() || modalSecret.trim().length < 16}
          onClick={() =>
            void run(
              "modal-put",
              () => call("PUT", { host: "modal", wakeUrl: modalUrl.trim(), wakeSecret: modalSecret.trim() }),
              t("saved"),
            ).then((ok) => ok && setModalSecret(""))
          }
        >
          {t("save")}
        </Button>
      </div>
    </section>
  );
}
