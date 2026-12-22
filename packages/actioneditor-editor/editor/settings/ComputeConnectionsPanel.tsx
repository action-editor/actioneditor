import React, { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, KeyRound, Loader2, LogIn, Plug, Unlink } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { Button, Input, Label } from "@actioneditor/ui";
import {
  type DeviceComputeConnection,
  DEVICE_COMPUTE_CHANGED,
  DEVICE_COMPUTE_STORAGE,
  deleteDeviceComputeConnection,
  deviceConnectionExpired,
  listDeviceComputeConnections,
  saveDeviceComputeKey,
  saveDeviceHuggingFaceOAuth,
} from "@/lib/compute/device";
import { HfSignInReplaced, type HfTokens, hfSignInScopes, signInWithHuggingFace } from "@/lib/compute/hf-oauth";
import { savedJobsBucket } from "@/lib/compute/hf-saved-jobs";
import { HF_KEEP_SCOPE, hfKeepBucketFrom } from "@/lib/compute/hf-studio";
import {
  checkComputeKey,
  COMPUTE_PROVIDER_INFO,
  COMPUTE_PROVIDERS,
  type ComputeProviderId,
  readKeyFields,
} from "@/lib/compute/providers";
import { toast } from "../../stores/notification-store";
import { DeviceVaultDialogs, type VaultDialogMode } from "./DeviceVaultDialogs";
import { HfSavedJobs } from "./HfSavedJobs";

/**
 * Settings → My GPU → Connections: sign in to Hugging
 * Face (OAuth, when this site has its own Hugging Face app), or paste a key for AWS, RunPod,
 * Modal, Clore or SaladCloud. Each connection is kept on the account (sealed, D1's default) or
 * on this device only (the browser vault; always, for a guest).
 *
 * Account side: app/api/user/compute-connections. Device side: lib/compute/device.ts.
 */

interface AccountConnection {
  provider: ComputeProviderId;
  method: "oauth" | "role" | "key";
  fields: Record<string, string>;
  hint: string;
  account: { name: string } | null;
  scopes?: string[];
  status: "ok" | "unchecked" | "needs_reconnect";
  lastError: string | null;
  monthlyCapUsd: number | null;
}

type Keep = "account" | "device";

const API = "/api/user/compute-connections";
/** The clouds a monthly cap means something for: the person's own machines, billed by the hour (D6). */
const CAPPED: readonly ComputeProviderId[] = ["aws", "runpod", "modal", "clore", "salad"];
/**
 * Clouds not offered for now: AWS is hidden while we have no AWS image to point
 * people at. A connection someone already made still shows, so it can be removed.
 */
const HIDDEN: readonly ComputeProviderId[] = ["aws"];

async function call(method: string, body?: unknown, query = ""): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(`${API}${query}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  return { ok: res.ok, data: ((await res.json().catch(() => ({}))) as Record<string, unknown>) ?? {} };
}

/** The tokens of a sign-in as the account route takes them. */
function oauthBody(tokens: HfTokens) {
  return {
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    expires_in: tokens.expiresAt ? Math.round((tokens.expiresAt - Date.now()) / 1000) : undefined,
    scope: tokens.scopes.join(" "),
  };
}

async function vault() {
  return import("../../services/secure-storage");
}

export function ComputeConnectionsPanel() {
  const t = useTranslations("computeConnections");
  const signedIn = getEditorHost().storage.account;
  const [accountRows, setAccountRows] = useState<AccountConnection[]>([]);
  const [deviceRows, setDeviceRows] = useState<DeviceComputeConnection[]>([]);
  const [hfClientId, setHfClientId] = useState<string | null>(null);
  const [keep, setKeep] = useState<Keep>(signedIn ? "account" : "device");
  const [open, setOpen] = useState<ComputeProviderId | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [caps, setCaps] = useState<Record<string, string>>({});
  /**
   * A connection kept on this device goes into the key vault, so the vault is opened before the
   * work starts (it used to be asked only after a finished Hugging Face sign-in, which then failed
   * with "unlock the vault first"). `then` is what carries on once it is open.
   */
  const [vaultAsk, setVaultAsk] = useState<{ mode: VaultDialogMode; then: "huggingface-oauth" | ComputeProviderId } | null>(null);
  // Loaded up front, so the check below needs no wait and the sign-in popup still opens on the click itself.
  const vaultModule = useRef<Awaited<ReturnType<typeof vault>> | null>(null);
  useEffect(() => {
    void vault().then((m) => {
      vaultModule.current = m;
    });
  }, []);

  const refresh = useCallback(async () => {
    setDeviceRows(listDeviceComputeConnections());
    if (signedIn) {
      const { ok, data } = await call("GET");
      if (ok) {
        const providers = (data.providers as { connection: AccountConnection | null }[]) ?? [];
        setAccountRows(providers.map((p) => p.connection).filter((c): c is AccountConnection => !!c));
        setHfClientId(typeof data.huggingFaceClientId === "string" ? data.huggingFaceClientId : null);
        return;
      }
    }
    // A guest (or a failed read): the site's manifest says whether it has its own Hugging Face app.
    const manifest = await fetch("/.well-known/action-editor").then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const id = manifest?.connections?.huggingFace?.clientId;
    setHfClientId(typeof id === "string" ? id : null);
  }, [signedIn]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A job renewing the sign-in (or another tab changing it) shows here without reopening Settings.
  useEffect(() => {
    const reread = () => setDeviceRows(listDeviceComputeConnections());
    const fromOtherTab = (e: StorageEvent) => {
      if (e.key === DEVICE_COMPUTE_STORAGE) reread();
    };
    window.addEventListener(DEVICE_COMPUTE_CHANGED, reread);
    window.addEventListener("storage", fromOtherTab);
    return () => {
      window.removeEventListener(DEVICE_COMPUTE_CHANGED, reread);
      window.removeEventListener("storage", fromOtherTab);
    };
  }, []);

  const withBusy = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      setBusy(key);
      let replaced = false;
      try {
        await fn();
        await refresh();
      } catch (e) {
        // An earlier sign-in that a newer one took over: the newer one is still busy.
        replaced = e instanceof HfSignInReplaced;
        if (!replaced) toast.error(e instanceof Error ? e.message : t("failed"));
      } finally {
        if (!replaced) setBusy(null);
      }
    },
    [refresh, t],
  );

  const requireVault = async () => {
    const v = await vault();
    if (!v.isSessionUnlocked()) throw new Error(t("vaultLocked"));
    return v;
  };

  /** True when the work can start now; otherwise the vault dialog opens and the work carries on after it. */
  const vaultReady = async (then: "huggingface-oauth" | ComputeProviderId): Promise<boolean> => {
    if (keep !== "device") return true;
    const v = vaultModule.current ?? (await vault());
    if (v.isSessionUnlocked()) return true;
    setVaultAsk({ mode: (await v.isMasterPasswordSet()) ? "unlock" : "setup", then });
    return false;
  };

  const connectHf = async () => {
    if (!hfClientId || !(await vaultReady("huggingface-oauth"))) return;
    await signInHf();
  };

  const signInHf = () =>
    withBusy("huggingface-oauth", async () => {
      if (!hfClientId) return;
      // The bucket comes with the sign-in: every Hugging Face job is saved there before it starts.
      // A sign-in again keeps what the one it replaces was granted (wake access for a private Space).
      const had = keep === "account" ? accountRows.find((r) => r.provider === "huggingface")?.scopes : deviceRows.find((r) => r.provider === "huggingface")?.scopes;
      const tokens = await signInWithHuggingFace({ clientId: hfClientId, scopes: hfSignInScopes(had) });
      let bucketError: string | null = null;
      if (keep === "account") {
        const { ok, data } = await call("PUT", { provider: "huggingface", oauth: oauthBody(tokens), keepCopy: true });
        if (!ok) throw new Error(String(data.error ?? t("failed")));
        if (typeof data.keepCopyError === "string") bucketError = data.keepCopyError;
      } else {
        const v = await requireVault();
        const check = await checkComputeKey("huggingface", { token: tokens.accessToken });
        await saveDeviceHuggingFaceOAuth(v, tokens, check.ok ? check.account : null);
        bucketError = await makeDeviceBucketNow(v);
      }
      if (bucketError) toast.warning(t("bucketNotMadeToast"), bucketError);
      else toast.success(t("connectedToast", { provider: "Hugging Face" }));
      setOpen(null);
    });

  const connectKey = async (provider: ComputeProviderId) => {
    if (!(await vaultReady(provider))) return;
    await saveKey(provider);
  };

  const saveKey = (provider: ComputeProviderId) =>
    withBusy(`${provider}-key`, async () => {
      const info = COMPUTE_PROVIDER_INFO[provider];
      const read = readKeyFields(provider, values);
      if (!read.ok) throw new Error(t("badField", { field: info.keyFields.find((f) => f.name === read.field)?.label ?? read.field }));
      if (keep === "account") {
        const { ok, data } = await call("PUT", { provider, secrets: read.values });
        if (!ok) throw new Error(String(data.error ?? t("failed")));
      } else {
        // The tab asks the provider itself where it can (CORS); otherwise the key is checked on its first job.
        const check = info.browserReachable ? await checkComputeKey(provider, read.values) : null;
        if (check && !check.ok) throw new Error(check.message);
        await saveDeviceComputeKey(await requireVault(), provider, read.values, check?.ok ? check.account : null);
      }
      // A pasted Hugging Face token gets its bucket too.
      let bucketError: string | null = null;
      if (provider === "huggingface") {
        if (keep === "account") {
          const { data } = await call("PATCH", { provider: "huggingface", keepCopy: true });
          if (data.ok !== true) bucketError = String(data.error ?? t("failed"));
        } else {
          bucketError = await makeDeviceBucketNow(await requireVault());
        }
      }
      setValues({});
      setOpen(null);
      if (bucketError) toast.warning(t("bucketNotMadeToast"), bucketError);
      else toast.success(t("connectedToast", { provider: info.label }));
    });

  const disconnect = (provider: ComputeProviderId, where: Keep) =>
    withBusy(`${provider}-off`, async () => {
      if (where === "account") {
        const { ok, data } = await call("DELETE", undefined, `?provider=${provider}`);
        if (!ok) throw new Error(String(data.error ?? t("failed")));
      } else {
        await deleteDeviceComputeConnection(await vault(), provider);
      }
      toast.success(t("disconnectedToast"));
    });

  /** The bucket for a sign-in kept in this browser, made by the tab (hf-keep-device.ts); its error, or null. */
  const makeDeviceBucketNow = async (v: Awaited<ReturnType<typeof requireVault>>): Promise<string | null> => {
    const { turnOnDeviceKeepCopy } = await import("@/lib/compute/hf-keep-device");
    const done = await turnOnDeviceKeepCopy(v, { hfClientId });
    return done.ok ? null : done.message;
  };

  /**
   * "Make my bucket": Hugging Face jobs are saved there before they start, so none runs without it. A
   * sign-in without contribute-repos signs in once more asking for it (the popup opens on this click).
   */
  const makeBucket = (connection: AccountConnection) =>
    withBusy("huggingface-keep", async () => {
      if (connection.method === "oauth" && !(connection.scopes ?? []).includes(HF_KEEP_SCOPE)) {
        if (!hfClientId) throw new Error(t("failed"));
        const tokens = await signInWithHuggingFace({ clientId: hfClientId, scopes: hfSignInScopes(connection.scopes) });
        const { ok, data } = await call("PUT", { provider: "huggingface", oauth: oauthBody(tokens), keepCopy: true });
        if (!ok) throw new Error(String(data.error ?? t("failed")));
        if (typeof data.keepCopyError === "string") throw new Error(data.keepCopyError);
        const saved = data.connection as AccountConnection | undefined;
        if (saved?.fields?.keepCopy !== "1") throw new Error(t("keepCopyNotGranted"));
      } else {
        const { ok, data } = await call("PATCH", { provider: "huggingface", keepCopy: true });
        if (!ok) throw new Error(String(data.error ?? t("failed")));
      }
      toast.success(t("bucketMadeToast"));
    });

  /** The same for a sign-in kept in this browser: the tab makes the bucket with it. */
  const makeDeviceBucket = (connection: DeviceComputeConnection) =>
    withBusy("huggingface-keep", async () => {
      const v = await requireVault();
      if (connection.method === "oauth" && !connection.scopes.includes(HF_KEEP_SCOPE)) {
        if (!hfClientId) throw new Error(t("failed"));
        const tokens = await signInWithHuggingFace({ clientId: hfClientId, scopes: hfSignInScopes(connection.scopes) });
        if (!tokens.scopes.includes(HF_KEEP_SCOPE)) throw new Error(t("keepCopyNotGranted"));
        const check = await checkComputeKey("huggingface", { token: tokens.accessToken });
        await saveDeviceHuggingFaceOAuth(v, tokens, check.ok ? check.account : connection.account);
      }
      const error = await makeDeviceBucketNow(v);
      if (error) throw new Error(error);
      toast.success(t("bucketMadeToast"));
    });

  const saveCap = (provider: ComputeProviderId) =>
    withBusy(`${provider}-cap`, async () => {
      const raw = (caps[provider] ?? "").trim();
      const cap = raw === "" ? null : Number(raw);
      if (cap !== null && !(cap > 0)) throw new Error(t("capInvalid"));
      const { ok, data } = await call("PATCH", { provider, monthlyCapUsd: cap });
      if (!ok) throw new Error(String(data.error ?? t("failed")));
      toast.success(cap === null ? t("capRemoved") : t("capSaved"));
    });

  const row = (provider: ComputeProviderId) => {
    const info = COMPUTE_PROVIDER_INFO[provider];
    const onAccount = accountRows.find((c) => c.provider === provider);
    const onDevice = deviceRows.find((c) => c.provider === provider);
    const connected = onAccount ?? onDevice;
    const where: Keep = onAccount ? "account" : "device";
    const name = connected?.account?.name;
    return (
      <li key={provider} className="rounded-md border border-border p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">{info.label}</span>
          {connected ? (
            <Button size="sm" variant="ghost" disabled={busy != null} onClick={() => void disconnect(provider, where)}>
              <Unlink className="w-3 h-3" aria-hidden="true" /> {t("disconnect")}
            </Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={busy != null} aria-expanded={open === provider} onClick={() => setOpen(open === provider ? null : provider)}>
              <Plug className="w-3 h-3" aria-hidden="true" /> {t("connect")}
            </Button>
          )}
        </div>
        {connected ? (
          <div className="text-xs text-text-secondary space-y-1" role="status">
            <p>
              {name ? t("connectedAs", { name }) : t("connectedNoName")} · {where === "account" ? t("onAccount") : t("onDevice")} ·{" "}
              {t(`method.${connected.method}`)}
              {connected.hint ? ` ${connected.hint}` : ""}
            </p>
            {onAccount?.status === "unchecked" ? <p>{t("unchecked")}</p> : null}
            {onAccount?.status === "needs_reconnect" ? <p className="text-red-500">{onAccount.lastError || t("needsReconnect")}</p> : null}
            {!onAccount && onDevice && deviceConnectionExpired(onDevice) ? (
              <div className="space-y-1">
                <p>{t("signInRanOut")}</p>
                {provider === "huggingface" && hfClientId ? (
                  <Button size="sm" variant="secondary" disabled={busy != null && busy !== "huggingface-oauth"} onClick={() => void connectHf()}>
                    {busy === "huggingface-oauth" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <LogIn className="w-3 h-3" aria-hidden="true" />}
                    {t("signInAgain")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {provider === "huggingface" && (onAccount || onDevice) ? (
              <div className="space-y-1 pt-1">
                {(() => {
                  const kept = (onAccount ?? onDevice) as { method: string; scopes?: string[]; fields: Record<string, string> };
                  const bucket = hfKeepBucketFrom(kept.fields);
                  return (
                    <>
                      {bucket ? (
                        <p>
                          {t("bucketWhere")}{" "}
                          <a className="underline" href={`https://huggingface.co/buckets/${bucket}`} target="_blank" rel="noreferrer">
                            {bucket}
                          </a>
                        </p>
                      ) : (
                        <div className="space-y-1">
                          <p className="text-red-500">{t("bucketNone")}</p>
                          {kept.fields.keepCopyError ? <p className="text-red-500">{t("keepCopyStopped", { reason: kept.fields.keepCopyError })}</p> : null}
                          {kept.method === "oauth" && !(kept.scopes ?? []).includes(HF_KEEP_SCOPE) ? <p>{t("keepCopySignIn")}</p> : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy != null}
                            onClick={() => void (onAccount ? makeBucket(onAccount) : onDevice ? makeDeviceBucket(onDevice) : undefined)}
                          >
                            {busy === "huggingface-keep" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
                            {t("bucketMake")}
                          </Button>
                        </div>
                      )}
                      {/* The bucket's name stays when keeping is off, so its jobs can still be opened. */}
                      {savedJobsBucket(kept.fields) ? <HfSavedJobs bucket={savedJobsBucket(kept.fields) as string} /> : null}
                    </>
                  );
                })()}
              </div>
            ) : null}
            {onAccount && CAPPED.includes(provider) ? (
              <div className="flex items-end gap-2 pt-1">
                <div className="space-y-1">
                  <Label htmlFor={`cap-${provider}`} className="text-xs">
                    {t("cap")}
                  </Label>
                  <Input
                    id={`cap-${provider}`}
                    inputMode="decimal"
                    className="h-8 w-28"
                    placeholder={t("capNone")}
                    value={caps[provider] ?? (onAccount.monthlyCapUsd == null ? "" : String(onAccount.monthlyCapUsd))}
                    onChange={(e) => setCaps((c) => ({ ...c, [provider]: e.target.value }))}
                  />
                </div>
                <Button size="sm" variant="secondary" disabled={busy != null} onClick={() => void saveCap(provider)}>
                  {t("capSave")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {!connected && open === provider ? (
          <div className="space-y-2">
            {provider === "huggingface" && hfClientId ? (
              <>
                {/* Pressable while a sign-in waits: its window may be closed (which cannot be seen), and pressing again starts over. */}
                <Button size="sm" disabled={busy != null && busy !== "huggingface-oauth"} onClick={() => void connectHf()}>
                  {busy === "huggingface-oauth" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <LogIn className="w-3 h-3" aria-hidden="true" />}
                  {t("signInHf")}
                </Button>
                <p className="text-xs text-text-secondary">{t("orToken")}</p>
              </>
            ) : null}
            {info.keyFields.map((f) => (
              <div key={f.name} className="space-y-1">
                <Label htmlFor={`${provider}-${f.name}`} className="text-xs">
                  {f.label}
                  {f.optional ? ` ${t("optional")}` : ""}
                </Label>
                <Input
                  id={`${provider}-${f.name}`}
                  type={f.secret ? "password" : "text"}
                  autoComplete="off"
                  className="h-8"
                  value={values[f.name] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                />
              </div>
            ))}
            <div className="flex items-center gap-3">
              <Button size="sm" variant="secondary" disabled={busy != null} onClick={() => void connectKey(provider)}>
                {busy === `${provider}-key` ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <KeyRound className="w-3 h-3" aria-hidden="true" />}
                {t("saveKey")}
              </Button>
              <a className="text-xs underline inline-flex items-center gap-1" href={info.keyPage} target="_blank" rel="noreferrer">
                {t("getKey", { provider: info.label })} <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
              {info.signupPage ? (
                <a className="text-xs underline inline-flex items-center gap-1" href={info.signupPage.url} target="_blank" rel="noreferrer">
                  {t(info.signupPage.referral ? "signUpReferral" : "signUp", { provider: info.label })} <ExternalLink className="w-3 h-3" aria-hidden="true" />
                </a>
              ) : null}
            </div>
            {!info.checkable ? <p className="text-xs text-text-secondary">{t("checkedOnFirstUse")}</p> : null}
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <section className="space-y-3" aria-labelledby="compute-connections-title">
      <h3 id="compute-connections-title" className="text-sm font-semibold flex items-center gap-2">
        <Plug className="w-4 h-4" aria-hidden="true" /> {t("title")}
      </h3>
      <p className="text-xs text-text-secondary">{t("intro")}</p>
      {signedIn ? (
        <fieldset className="flex flex-wrap gap-4 text-xs">
          <legend className="sr-only">{t("keepOn")}</legend>
          <label className="flex items-center gap-1">
            <input type="radio" name="compute-keep" checked={keep === "account"} onChange={() => setKeep("account")} /> {t("keepAccount")}
          </label>
          <label className="flex items-center gap-1">
            <input type="radio" name="compute-keep" checked={keep === "device"} onChange={() => setKeep("device")} /> {t("keepDevice")}
          </label>
        </fieldset>
      ) : (
        <p className="text-xs text-text-secondary">{t("guestDevice")}</p>
      )}
      <ul className="space-y-2">
        {COMPUTE_PROVIDERS.filter(
          (p) => !HIDDEN.includes(p) || accountRows.some((c) => c.provider === p) || deviceRows.some((c) => c.provider === p),
        ).map(row)}
      </ul>
      <DeviceVaultDialogs
        mode={vaultAsk?.mode ?? null}
        onDone={(opened) => {
          const then = vaultAsk?.then;
          setVaultAsk(null);
          if (!opened || !then) return;
          // Straight after the dialog's own button, so the sign-in window still counts as opened by a click;
          // if the browser blocks it anyway, the sign-in says so.
          if (then === "huggingface-oauth") void signInHf();
          else void saveKey(then);
        }}
      />
    </section>
  );
}
