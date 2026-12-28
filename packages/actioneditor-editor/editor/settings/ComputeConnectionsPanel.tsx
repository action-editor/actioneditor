import React, { useCallback, useEffect, useRef, useState } from "react";
import { KeyRound, Loader2, LogIn, Plug } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { Button, Input, Label } from "@actioneditor/ui";
import {
  type DeviceComputeConnection,
  DEVICE_COMPUTE_CHANGED,
  DEVICE_COMPUTE_STORAGE,
  deviceConnectionExpired,
  listDeviceComputeConnections,
  saveDeviceHuggingFaceOAuth,
} from "@/lib/compute/device";
import { HfSignInReplaced, hfSignInScopes, signInWithHuggingFace } from "@/lib/compute/hf-oauth";
import { savedJobsBucket } from "@/lib/compute/hf-saved-jobs";
import { HF_KEEP_SCOPE, hfKeepBucketFrom } from "@/lib/compute/hf-studio";
import {
  checkComputeKey,
  COMPUTE_PROVIDER_INFO,
  COMPUTE_PROVIDERS,
  type ComputeProviderId,
} from "@/lib/compute/providers";
import { KEYS_CHANGED_EVENT } from "@/lib/keys/inventory";
import { toast } from "../../stores/notification-store";
import { callCompute, type ComputeKeep, connectHuggingFaceSignIn, makeDeviceBucketNow, oauthBody, vault } from "./compute-connect";
import { DeviceVaultDialogs, type VaultDialogMode } from "./DeviceVaultDialogs";
import { HfSavedJobs } from "./HfSavedJobs";
import { openKeysFor } from "./open-keys";

/**
 * Settings → My GPU → Accounts for your machines: which of the person's own clouds are connected,
 * and what belongs to the machines rather than the key: the monthly cap, the Hugging Face bucket
 * jobs are saved in, and signing in again when a sign-in ran out. No key is typed here: "Add a
 * key" opens Settings → Keys, the one place for that (open-keys.ts).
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

type Keep = ComputeKeep;

/** The clouds a monthly cap means something for: the person's own machines, billed by the hour (D6). */
const CAPPED: readonly ComputeProviderId[] = ["aws", "runpod", "modal", "clore", "salad"];
/**
 * Clouds not offered for now: AWS is hidden while we have no AWS image to point
 * people at. A connection someone already made still shows, so it can be removed.
 */
const HIDDEN: readonly ComputeProviderId[] = ["aws"];

export function ComputeConnectionsPanel() {
  const t = useTranslations("computeConnections");
  const signedIn = getEditorHost().storage.account;
  const [accountRows, setAccountRows] = useState<AccountConnection[]>([]);
  const [deviceRows, setDeviceRows] = useState<DeviceComputeConnection[]>([]);
  const [hfClientId, setHfClientId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [caps, setCaps] = useState<Record<string, string>>({});
  /**
   * A connection kept on this device goes into the key vault, so the vault is opened before the
   * work starts (it used to be asked only after a finished Hugging Face sign-in, which then failed
   * with "unlock the vault first"). `then` is what carries on once it is open.
   */
  const [vaultAsk, setVaultAsk] = useState<{ mode: VaultDialogMode; keep: Keep } | null>(null);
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
      const { ok, data } = await callCompute("GET");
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
    // A key added or removed on Settings → Keys.
    const refreshAll = () => void refresh();
    const fromOtherTab = (e: StorageEvent) => {
      if (e.key === DEVICE_COMPUTE_STORAGE) reread();
    };
    window.addEventListener(DEVICE_COMPUTE_CHANGED, reread);
    window.addEventListener("storage", fromOtherTab);
    window.addEventListener(KEYS_CHANGED_EVENT, refreshAll);
    return () => {
      window.removeEventListener(DEVICE_COMPUTE_CHANGED, reread);
      window.removeEventListener("storage", fromOtherTab);
      window.removeEventListener(KEYS_CHANGED_EVENT, refreshAll);
    };
  }, [refresh]);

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
  const vaultReady = async (keep: Keep): Promise<boolean> => {
    if (keep !== "device") return true;
    const v = vaultModule.current ?? (await vault());
    if (v.isSessionUnlocked()) return true;
    setVaultAsk({ mode: (await v.isMasterPasswordSet()) ? "unlock" : "setup", keep });
    return false;
  };

  /** "Sign in again", for a Hugging Face sign-in that ran out. A new key or sign-in is added on Settings → Keys. */
  const connectHf = async (keep: Keep) => {
    if (!hfClientId || !(await vaultReady(keep))) return;
    await signInHf(keep);
  };

  const signInHf = (keep: Keep) =>
    withBusy("huggingface-oauth", async () => {
      if (!hfClientId) return;
      const had = accountRows.find((r) => r.provider === "huggingface")?.scopes;
      const { bucketError } = await connectHuggingFaceSignIn({ clientId: hfClientId, keep, had: keep === "account" ? had : undefined, failed: t("failed") });
      if (bucketError) toast.warning(t("bucketNotMadeToast"), bucketError);
      else toast.success(t("connectedToast", { provider: "Hugging Face" }));
    });

  /**
   * "Make my bucket": Hugging Face jobs are saved there before they start, so none runs without it. A
   * sign-in without contribute-repos signs in once more asking for it (the popup opens on this click).
   */
  const makeBucket = (connection: AccountConnection) =>
    withBusy("huggingface-keep", async () => {
      if (connection.method === "oauth" && !(connection.scopes ?? []).includes(HF_KEEP_SCOPE)) {
        if (!hfClientId) throw new Error(t("failed"));
        const tokens = await signInWithHuggingFace({ clientId: hfClientId, scopes: hfSignInScopes(connection.scopes) });
        const { ok, data } = await callCompute("PUT", { provider: "huggingface", oauth: oauthBody(tokens), keepCopy: true });
        if (!ok) throw new Error(String(data.error ?? t("failed")));
        if (typeof data.keepCopyError === "string") throw new Error(data.keepCopyError);
        const saved = data.connection as AccountConnection | undefined;
        if (saved?.fields?.keepCopy !== "1") throw new Error(t("keepCopyNotGranted"));
      } else {
        const { ok, data } = await callCompute("PATCH", { provider: "huggingface", keepCopy: true });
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
      const error = await makeDeviceBucketNow(v, hfClientId);
      if (error) throw new Error(error);
      toast.success(t("bucketMadeToast"));
    });

  const saveCap = (provider: ComputeProviderId) =>
    withBusy(`${provider}-cap`, async () => {
      const raw = (caps[provider] ?? "").trim();
      const cap = raw === "" ? null : Number(raw);
      if (cap !== null && !(cap > 0)) throw new Error(t("capInvalid"));
      const { ok, data } = await callCompute("PATCH", { provider, monthlyCapUsd: cap });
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
          <Button size="sm" variant={connected ? "ghost" : "secondary"} disabled={busy != null} aria-label={t(connected ? "manageKeyFor" : "addKeyFor", { provider: info.label })} onClick={() => openKeysFor(provider)}>
            <KeyRound className="w-3 h-3" aria-hidden="true" /> {connected ? t("manageKey") : t("addKey")}
          </Button>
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
                  <Button size="sm" variant="secondary" disabled={busy != null && busy !== "huggingface-oauth"} onClick={() => void connectHf(where)}>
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
      </li>
    );
  };

  return (
    <section className="space-y-3" aria-labelledby="compute-connections-title">
      <h3 id="compute-connections-title" className="text-sm font-semibold flex items-center gap-2">
        <Plug className="w-4 h-4" aria-hidden="true" /> {t("title")}
      </h3>
      <p className="text-xs text-text-secondary">{t("intro")}</p>
      <ul className="space-y-2">
        {COMPUTE_PROVIDERS.filter(
          (p) => !HIDDEN.includes(p) || accountRows.some((c) => c.provider === p) || deviceRows.some((c) => c.provider === p),
        ).map(row)}
      </ul>
      <DeviceVaultDialogs
        mode={vaultAsk?.mode ?? null}
        onDone={(opened) => {
          const keep = vaultAsk?.keep;
          setVaultAsk(null);
          // Straight after the dialog's own button, so the sign-in window still counts as opened by a click;
          // if the browser blocks it anyway, the sign-in says so.
          if (opened && keep) void signInHf(keep);
        }}
      />
    </section>
  );
}
