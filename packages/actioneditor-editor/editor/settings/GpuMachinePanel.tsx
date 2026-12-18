import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Cpu, Link2, Unlink, Play, Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { Button, Input, Label } from "@actioneditor/ui";
import { useProjectStore } from "../../stores/project-store";
import { toast } from "../../stores/notification-store";
import { RunLater } from "../RunLater";
import { addLocalScheduled, keptJobValues } from "../../services/local-scheduled-work";
import { GPU_JOB_KIND } from "../../services/local-scheduled-runners";
import {
  createMachineClient,
  isMachineKey,
  loadAccountMachine,
  loadMachineConfig,
  machineSynced,
  markMachineSynced,
  missingField,
  normalizeMachineUrl,
  runMachineJob,
  reconcileMachine,
  sameMachineConfig,
  saveAccountMachine,
  saveMachineConfig,
  subscribeMachineConfig,
  waitForJob,
  type GpuMachineConfig,
  type GpuMachineInfo,
  type GpuMachineKind,
  type GpuMachineValues,
} from "../../services/gpu-machine";
import { HF_STUDIO_CONFIG } from "../../services/hf-studio-runner";
import { localInfo } from "@/lib/desktop/comfy/job-api";

/**
 * The person's Hugging Face as a machine for this panel (Generate → Video when "Run on" is Your
 * Hugging Face): the job forms Local AI offers for the kinds our studio Space runs. Its jobs go
 * through runMachineJob, which hands them to the studio (hf-studio-runner.ts).
 */
const STUDIO_FORM_KINDS = ["i2v", "talking_scene", "txt2img", "image_edit", "upscale"];
function studioInfo(): GpuMachineInfo {
  const info = localInfo(STUDIO_FORM_KINDS, false);
  // The studio takes no end frame yet (lib/compute/hf-studio.ts), so its form offers none.
  const kinds = info.kinds.map((kind) => ({ ...kind, fields: kind.fields.filter((field) => field.name !== "endImage") }));
  return { ...info, kinds, machine: "huggingface", host: "huggingface" };
}

/**
 * Settings → My GPU: the person's own AI Generation Machine on AWS. Jobs go from this
 * page to the machine with its MCP key, and the results land in the media library.
 * Runs keep going while the dialog is closed (the list lives outside React). A signed-in
 * account keeps the connection (services/gpu-machine.ts), so it follows them to every
 * browser; a guest's stays in this browser.
 */

type Translate = ReturnType<typeof useTranslations<"gpuMachine">>;

interface MachineRun {
  id: string;
  label: string;
  status: string;
  message: string;
}

let runs: MachineRun[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function putRun(run: MachineRun) {
  runs = [run, ...runs.filter((item) => item.id !== run.id)].slice(0, 12);
  emit();
}

/** A clip from this form, for the video window's Prompts list (machine-prompt-history.ts). */
function noteVideoPrompt(kind: GpuMachineKind, values: GpuMachineValues, ranOn: "huggingface" | "machine", drawnSeed?: unknown) {
  const videoKind = kind.kind === "talking_scene" ? "talking" : kind.kind === "t2v" ? "t2v" : ["i2v", "video_5b", "i2v_draft"].includes(kind.kind) ? "i2v" : null;
  const prompt = typeof values.motionPrompt === "string" ? values.motionPrompt : typeof values.prompt === "string" ? values.prompt : "";
  if (!videoKind || !prompt.trim()) return;
  void import("../../services/machine-prompt-history").then(({ recordMachineVideoPrompt }) =>
    recordMachineVideoPrompt({
      prompt,
      kind: videoKind,
      seed: Number(drawnSeed) || Number(values.seed) || null,
      durationSec: Number(values.durationSec) || undefined,
      ranOn,
    }),
  );
}

async function runOnMachine(config: GpuMachineConfig, kind: GpuMachineKind, values: GpuMachineValues, t: Translate) {
  if (config.runner === "huggingface") return runOnStudio(config, kind, values, t);
  const client = createMachineClient(config);
  const local = `local-${Date.now()}`;
  putRun({ id: local, label: kind.label, status: "sending", message: t("run.sending") });
  let jobId = local;
  try {
    const job = await client.submit(kind, values);
    jobId = job.id;
    runs = runs.filter((item) => item.id !== local);
    putRun({ id: jobId, label: kind.label, status: job.status, message: t("run.queued") });
    const done = await waitForJob(client, job.id, {
      onUpdate: (next) => {
        const running = next.progress?.max
          ? t("run.runningPct", { pct: Math.round((next.progress.value / next.progress.max) * 100) })
          : t("run.running");
        putRun({ id: jobId, label: kind.label, status: next.status, message: next.status === "running" ? running : t("run.waiting") });
      },
    });
    putRun({ id: jobId, label: kind.label, status: "downloading", message: t("run.adding") });
    // Without the prompt ComfyUI writes inside its pictures (lib/image/png-text.ts).
    const { fileWithoutPngText } = await import("@/lib/image/png-text");
    const files = await Promise.all((await client.results(done)).map(fileWithoutPngText));
    noteVideoPrompt(kind, values, "machine", done.result?.seed);
    const { importMedia } = useProjectStore.getState();
    let added = 0;
    for (const file of files) {
      const result = await importMedia(file);
      if (result.success) added += 1;
    }
    putRun({ id: jobId, label: kind.label, status: "done", message: added ? t("run.added", { count: added }) : t("run.nothingAdded") });
    if (added) toast.success(t("run.toastAdded", { label: kind.label }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    putRun({ id: jobId, label: kind.label, status: "error", message });
    toast.error(t("run.toastFailed", { label: kind.label, message }));
  }
}

/** The same job on the person's Hugging Face (runMachineJob hands it to the studio Space). */
async function runOnStudio(config: GpuMachineConfig, kind: GpuMachineKind, values: GpuMachineValues, t: Translate) {
  const jobId = `studio-${Date.now()}`;
  putRun({ id: jobId, label: kind.label, status: "sending", message: t("run.sending") });
  try {
    const { files, job } = await runMachineJob(config, kind.kind, values, {
      onUpdate: (next) =>
        putRun({
          id: jobId,
          label: kind.label,
          status: next.status,
          message: next.status === "running" ? t("run.running") : next.status === "waking" ? t("run.waking") : t("run.waiting"),
        }),
    });
    noteVideoPrompt(kind, values, "huggingface", job.result?.seed);
    putRun({ id: jobId, label: kind.label, status: "downloading", message: t("run.adding") });
    const { importMedia } = useProjectStore.getState();
    let added = 0;
    for (const file of files) {
      const result = await importMedia(file);
      if (result.success) added += 1;
    }
    putRun({ id: jobId, label: kind.label, status: "done", message: added ? t("run.added", { count: added }) : t("run.nothingAdded") });
    if (added) toast.success(t("run.toastAdded", { label: kind.label }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    putRun({ id: jobId, label: kind.label, status: "error", message });
    toast.error(t("run.toastFailed", { label: kind.label, message }));
  }
}

const FieldInput: React.FC<{
  field: GpuMachineKind["fields"][number];
  value: GpuMachineValues[string];
  voices: GpuMachineInfo["voices"];
  onChange: (value: GpuMachineValues[string]) => void;
}> = ({ field, value, voices, onChange }) => {
  const t = useTranslations("gpuMachine.field");
  const id = `gpu-field-${field.name}`;
  const selectClass = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-2";
  let control: React.ReactNode;
  if (field.type === "image") {
    control = <input id={id} type="file" accept="image/*" className="text-2" onChange={(e) => onChange(e.target.files?.[0])} />;
  } else if (field.type === "audio") {
    control = <input id={id} type="file" accept="audio/*" className="text-2" onChange={(e) => onChange(e.target.files?.[0])} />;
  } else if (field.type === "images") {
    control = <input id={id} type="file" accept="image/*" multiple className="text-2" onChange={(e) => onChange(Array.from(e.target.files || []).slice(0, 2))} />;
  } else if (field.type === "voice") {
    control = (
      <select id={id} className={selectClass} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("defaultVoice")}</option>
        {voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.name} · {voice.language}</option>)}
      </select>
    );
  } else if (field.type === "frame") {
    control = (
      <select id={id} className={selectClass} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("machineDefault")}</option>
        {(field.options || []).map((option) => <option key={option.ratio} value={option.ratio}>{option.ratio} · {option.width} × {option.height}</option>)}
      </select>
    );
  } else if (field.type === "boolean") {
    return (
      <label className="flex items-center gap-2 text-2">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {field.label}
      </label>
    );
  } else if (field.type === "number") {
    control = <Input id={id} type="number" min={field.min} max={field.max} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  } else {
    control = (
      <textarea id={id} rows={field.name === "text" ? 4 : 2} className={selectClass} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />
    );
  }
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-1 text-text-secondary">{field.label}</Label>
      {control}
    </div>
  );
};

export const GpuMachinePanel: React.FC<{
  /** The job picked first, when the machine offers it (Generate → Video opens on i2v). */
  initialKind?: string;
  /** Just the job form: no heading, connection card or switch (Generate → Video). */
  compact?: boolean;
  /** Run on the person's Hugging Face instead of the connected machine (with compact). */
  studio?: boolean;
}> = ({ initialKind, compact = false, studio = false }) => {
  const t = useTranslations("gpuMachine");
  const [config, setConfig] = useState<GpuMachineConfig | null>(() => (studio ? HF_STUDIO_CONFIG : loadMachineConfig()));
  // A "Run on" choice in Generate Image or Video flips the same switch.
  useEffect(
    () =>
      studio
        ? undefined
        : subscribeMachineConfig(() => {
            const next = loadMachineConfig();
            setConfig((prev) => (sameMachineConfig(prev, next) ? prev : next));
          }),
    [studio],
  );
  const [urlDraft, setUrlDraft] = useState(config?.url || "");
  const [keyDraft, setKeyDraft] = useState("");
  const [info, setInfo] = useState<GpuMachineInfo | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [kindId, setKindId] = useState("");
  const [values, setValues] = useState<GpuMachineValues>({});
  const runList = useSyncExternalStore(subscribe, () => runs, () => runs);

  const check = useCallback(async (next: GpuMachineConfig) => {
    setBusy(true);
    setStatus(t("status.checking"));
    try {
      const found = next.runner === "huggingface" ? studioInfo() : await createMachineClient(next).info();
      setInfo(found);
      setKindId((current) => current || (initialKind && found.kinds.some((k) => k.kind === initialKind) ? initialKind : found.kinds[0]?.kind) || "");
      setStatus(found.ready.comfy ? t("status.connected") : t("status.connectedStarting"));
      return true;
    } catch (err) {
      setInfo(null);
      setStatus(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, [initialKind, t]);

  const localOnly = !getEditorHost().storage.account;

  // The account's connection wins over this browser's; one made here before the
  // account kept them goes up to it.
  useEffect(() => {
    if (localOnly || studio) return;
    let cancelled = false;
    void (async () => {
      const account = await loadAccountMachine();
      if (cancelled) return;
      const local = loadMachineConfig();
      const { use, upload } = reconcileMachine(account, local, machineSynced());
      if (account !== undefined) {
        if (upload && use) markMachineSynced(await saveAccountMachine(use));
        else markMachineSynced(true);
      }
      if (!sameMachineConfig(use, local)) {
        saveMachineConfig(use);
        setConfig(use);
        if (use) setUrlDraft(use.url);
        else setInfo(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [localOnly, studio]);

  useEffect(() => {
    if (config) void check(config);
  }, [config, check]);

  const connect = async () => {
    const url = normalizeMachineUrl(urlDraft);
    const key = keyDraft.trim();
    if (!url) return setStatus(t("status.needAddress"));
    if (!isMachineKey(key)) return setStatus(t("status.needKey"));
    const next = { url, key };
    if (await check(next)) {
      saveMachineConfig(next);
      setConfig(next);
      setKeyDraft("");
      if (!localOnly) {
        const kept = await saveAccountMachine(next);
        markMachineSynced(kept);
        if (!kept) toast.error(t("status.notKept"));
      }
    }
  };

  const setRunJobs = async (runJobs: boolean) => {
    if (!config) return;
    const next: GpuMachineConfig = runJobs ? { url: config.url, key: config.key } : { ...config, runJobs: false };
    saveMachineConfig(next);
    setConfig(next);
    if (!localOnly) markMachineSynced(await saveAccountMachine(next));
  };

  const disconnect = async () => {
    saveMachineConfig(null);
    setConfig(null);
    setInfo(null);
    if (localOnly) {
      setStatus(t("status.disconnectedGuest"));
      return;
    }
    const removed = await saveAccountMachine(null);
    setStatus(
      removed
        ? t("status.disconnected")
        : t("status.disconnectFailed"),
    );
  };

  const kind = useMemo(() => info?.kinds.find((item) => item.kind === kindId) || null, [info, kindId]);
  const missing = kind ? missingField(kind, values) : "";

  const run = () => {
    if (!config || !kind || missing) return;
    void runOnMachine(config, kind, values, t);
    setValues({});
  };

  return (
    <div className={compact ? "space-y-3" : "space-y-6 pb-4"}>
      {compact ? (
        config ? null : (
          <p className="text-1 text-text-muted">{t("compactHint")}</p>
        )
      ) : (
        <>
      <div className="space-y-2">
        <h3 className="text-2 font-medium text-text-primary flex items-center gap-2"><Cpu size={14} /> {t("title")}</h3>
        <p className="text-1 text-text-muted">
          {t("intro")}
        </p>
        <p className="text-1 text-text-muted">
          {localOnly
            ? t("keptGuest")
            : t("keptAccount")}
        </p>
      </div>

      {config ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border p-3">
          <div className="text-2">
            <div className="font-medium">{config.url}</div>
            <div className="text-1 text-text-muted">{info?.instanceId || t("yourMachine")}{info ? ` · ${info.running ? t("busy") : t("idle")}` : ""}</div>
          </div>
          <Button variant="outline" size="sm" onClick={() => void disconnect()}><Unlink size={14} className="mr-1" />{t("disconnect")}</Button>
        </div>
      ) : null}
      {config ? (
        <label className="flex items-start gap-2 text-1 text-text-secondary">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={config.runJobs !== false}
            onChange={(e) => void setRunJobs(e.target.checked)}
          />
          <span>{t("useForJobs")}</span>
        </label>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="gpu-url" className="text-1 text-text-secondary">{t("address")}</Label>
            <Input id="gpu-url" placeholder="https://52.91.173.157" value={urlDraft} onChange={(e) => setUrlDraft(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="gpu-key" className="text-1 text-text-secondary">{t("key")}</Label>
            <Input id="gpu-key" type="password" autoComplete="off" placeholder="lg_…" value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} />
          </div>
          <Button onClick={connect} disabled={busy}><Link2 size={14} className="mr-1" />{t("connect")}</Button>
        </div>
      )}
        </>
      )}
      {status ? <p className="text-1 text-text-muted" data-gpu-status>{status}</p> : null}

      {config && info ? (
        <div className="space-y-3 rounded-md border border-border p-3">
          <div className="space-y-1">
            <Label htmlFor="gpu-kind" className="text-1 text-text-secondary">{t("job")}</Label>
            <select id="gpu-kind" className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-2" value={kindId} onChange={(e) => { setKindId(e.target.value); setValues({}); }}>
              {info.kinds.map((item) => <option key={item.kind} value={item.kind}>{item.label}</option>)}
            </select>
          </div>
          {kind?.fields.map((field) => (
            <FieldInput key={`${kind.kind}-${field.name}`} field={field} value={values[field.name]} voices={info.voices} onChange={(value) => setValues((prev) => ({ ...prev, [field.name]: value }))} />
          ))}
          <Button onClick={run} disabled={!kind || Boolean(missing)}><Play size={14} className="mr-1" />{t("runButton")}</Button>
          {/* A guest's Run later: kept in this browser with its pictures, sent to the machine by an open tab at that time. */}
          {localOnly && kind ? (
            <RunLater
              guest
              disabled={Boolean(missing)}
              schedule={async (at) => {
                const kept = keptJobValues(values);
                await addLocalScheduled({
                  kind: GPU_JOB_KIND,
                  label: t("later.label", { job: kind.label }),
                  detail: typeof kept.prompt === "string" ? kept.prompt.slice(0, 80) : typeof kept.motionPrompt === "string" ? kept.motionPrompt.slice(0, 80) : null,
                  at,
                  args: { kindId: kind.kind, kindName: kind.label, values: kept },
                });
                setValues({});
                return t("later.scheduled");
              }}
            />
          ) : null}
          {missing ? <p className="text-1 text-text-muted">{t("missing", { field: missing.toLowerCase() })}</p> : null}
        </div>
      ) : null}

      {runList.length ? (
        <ul className="space-y-2">
          {runList.map((item) => (
            <li key={item.id} className="flex items-start gap-2 text-2">
              {item.status === "done" ? <CheckCircle2 size={14} className="mt-0.5 text-green-11" />
                : item.status === "error" ? <AlertCircle size={14} className="mt-0.5 text-red-11" />
                : <Loader2 size={14} className="mt-0.5 animate-spin" />}
              <span><span className="font-medium">{item.label}</span> <span className="text-text-muted">{item.message}</span></span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};
