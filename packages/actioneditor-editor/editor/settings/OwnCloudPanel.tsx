import React, { useCallback, useEffect, useState } from "react";
import { Cloud, ExternalLink, Loader2, Power, Unlink } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { Button, Input, Label } from "@actioneditor/ui";
import { toast } from "../../stores/notification-store";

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
  const [runpodKey, setRunpodKey] = useState("");
  const [runpodGpu, setRunpodGpu] = useState("");
  const [idle, setIdle] = useState("15");
  const [spaceUrl, setSpaceUrl] = useState("");
  const [modalUrl, setModalUrl] = useState("");
  const [modalSecret, setModalSecret] = useState("");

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
        <Label htmlFor="own-cloud-runpod-key">{t("runpod.key")}</Label>
        <Input
          id="own-cloud-runpod-key"
          type="password"
          autoComplete="off"
          value={runpodKey}
          onChange={(e) => setRunpodKey(e.target.value)}
          placeholder="rpa_…"
        />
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
          disabled={busy != null || runpodKey.trim().length < 20}
          onClick={() =>
            void run(
              "runpod-put",
              () => call("PUT", { host: "runpod", apiKey: runpodKey.trim(), gpu: runpodGpu || undefined, idleMinutes: Number(idle) }),
              t("runpod.created"),
            ).then((ok) => ok && setRunpodKey(""))
          }
        >
          {busy === "runpod-put" ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
          {byHost("runpod") ? t("runpod.replace") : t("runpod.create")}
        </Button>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <h4 className="text-sm font-medium">Hugging Face</h4>
        <p className="text-xs text-text-secondary">{t("hf.about")}</p>
        {link(setup?.hfSpaceUrl ? `${setup.hfSpaceUrl}?duplicate=true` : null, t("hf.duplicate"))}
        <p className="text-xs text-text-secondary">{t("hf.secret")}</p>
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
