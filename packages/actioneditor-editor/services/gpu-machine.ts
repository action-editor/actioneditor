/**
 * "My GPU machine": the person's own AI Generation Machine (the AWS Marketplace image),
 * called straight from this page with one of its MCP keys. Jobs never go through the app.
 * The address and key are kept in this browser (localStorage); a signed-in account also
 * keeps them on the account (/api/user/gpu-machine, the key encrypted), so every browser
 * it signs in from is connected. A guest's stay in this browser only.
 *
 * The machine answers CORS for the Action Editor sites (workers/gpu-panel/panel-host.mjs)
 * and needs a trusted certificate (the panel's "Get a trusted certificate" button).
 */

import { isMachineKey, normalizeMachineUrl } from "@/lib/gpu/machine-address";
import {
  decideRunner,
  type GenerationKind,
  generationKindForMachineKind,
  ROW_RUNNERS,
  type RunnerStates,
  rowIsSet,
  runOrderFor,
  whenDownFor,
  type WorkRoutePreference,
  type WorkRunner,
} from "@/lib/compute/work-routes";
import { libraryTextText } from "@/lib/i18n/page-text";
import { randomSeed, seedFrom } from "@/lib/image/seed";
import { askedClipShape } from "@/lib/compute/hf-studio";
import { nextJobPick, takeNextJobPick } from "@/lib/compute/next-job-pick";
import { siteGpuForMe } from "./site-gpu-offer";

const STORAGE_KEY = "ae-gpu-machine";

export interface GpuMachineConfig {
  url: string;
  key: string;
  /**
   * Send the editor's AI images and video, and an AI agent's, to this machine (whatever the
   * plan). Absent means yes: connecting the machine is choosing it. Off keeps it for the
   * My GPU form only.
   */
  runJobs?: boolean;
  /**
   * Not a machine of the person's: "huggingface" is our public studio Space run with their own
   * Hugging Face sign-in (hf-studio-runner.ts). Never stored; routing hands it back for a row.
   */
  runner?: "huggingface";
  /**
   * A HighLevel workflow job's signed stamp (lib/fleet/workflow-stamp.ts): the studio calls go
   * through our server with the agency's or location's own Hugging Face sign-in, not the person's.
   */
  workflow?: unknown;
}

/** The machine the editor sends its AI images and video to, or null. */
export function machineForJobs(config: GpuMachineConfig | null = loadMachineConfig()): GpuMachineConfig | null {
  return config && config.runJobs !== false ? config : null;
}

/**
 * Inside the desktop app with Local AI on: this computer's own job API (the
 * app serves the same /api/v1 in front of the person's ComfyUI, desktop/src/comfy.ts)
 * when it runs `kind` now, else null. Asked each time: the app keeps the answer
 * fresh for half a minute, and a checklist row can turn ready between calls.
 */
export async function localMachineFor(kind: string): Promise<GpuMachineConfig | null> {
  const { desktopBridge } = await import("@/lib/desktop/bridge");
  const localAi = desktopBridge()?.localAi;
  if (!localAi) return null;
  try {
    const answer = await localAi.machine();
    return answer.ok && answer.kinds.includes(kind) ? { url: answer.url, key: answer.key } : null;
  } catch {
    return null;
  }
}

/** The stored "Where work runs" rows (lib/compute/work-routes.ts), from this browser's settings. */
export async function workRoutePreference(): Promise<WorkRoutePreference | null> {
  const { useSettingsStore } = await import("../stores/settings-store");
  return useSettingsStore.getState().browserAi ?? null;
}

/**
 * Whether this computer's Local AI is off: inside the desktop app, but its job API does not answer
 * (ComfyUI stopped or still starting). False outside the app, where Local AI is not set up here.
 */
export async function localAiDown(): Promise<boolean> {
  const { desktopBridge } = await import("@/lib/desktop/bridge");
  const localAi = desktopBridge()?.localAi;
  if (!localAi) return false;
  try {
    return !(await localAi.machine()).ok;
  } catch {
    return true;
  }
}

/** How long a machine that answered stays "up" without asking it again. */
const MACHINE_UP_TTL_MS = 60_000;
const MACHINE_PROBE_TIMEOUT_MS = 6_000;
const machineUpAt = new Map<string, number>();

/**
 * Whether the My GPU machine answers now (its /api/v1/info, a few seconds at most). An answer is
 * kept a minute; a machine that does not answer is asked again next time.
 */
export async function machineAnswers(config: GpuMachineConfig, fetchImpl?: FetchLike): Promise<boolean> {
  const at = machineUpAt.get(config.url);
  if (at && Date.now() - at < MACHINE_UP_TTL_MS) return true;
  const timed: FetchLike = (url, init) =>
    (fetchImpl ?? ((u, i) => fetch(u, i)))(url, { ...init, signal: AbortSignal.timeout(MACHINE_PROBE_TIMEOUT_MS) });
  try {
    await createMachineClient(config, timed).info();
    machineUpAt.set(config.url, Date.now());
    return true;
  } catch (e) {
    // A machine that answers but refuses (a key, a password to set) is up: the job says why.
    if (e instanceof GpuMachineError && e.status > 0) return true;
    machineUpAt.delete(config.url);
    return false;
  }
}

type Picked = { config: GpuMachineConfig; local: boolean };

/** How often a held job looks at the person's runners again, and for how long (D4's "wait"). */
export const RUNNER_WAIT_POLL_MS = 15_000;
export const RUNNER_WAIT_MAX_MS = 20 * 60_000;

/**
 * Which of the person's machines a job of row `gen` goes to from this tab, in the row's order
 * (Settings → AI Models → "Where work runs"): this computer's Local AI (`localFor`), the connected
 * My GPU machine when it answers, the person's Hugging Face (our studio Space, when `hf` says it can
 * take the job, the account is connected and its minutes have not run out), or null for the site.
 * A row the person set uses My GPU even with its old "Use it for AI images and video" box off: the
 * row replaced it.
 *
 * D4: when some of those are set up for this job but none can take it now, the row's choice
 * decides: the site (null), or wait, here, until one can (looking again every 15 s, for up to 20
 * minutes, or until `signal` stops it). With no choice yet the person is asked once
 * (lib/compute/runners-down-ask.ts) and the answer is kept for the row. When nobody can be asked
 * (a hidden session, a box page) or the question is closed, nothing runs: this throws, and no
 * credits are spent on the site. Work no row covers keeps today's order (Local AI, then My GPU
 * when it takes jobs).
 */
export async function routedMachine(
  gen: GenerationKind | null,
  localFor: () => Promise<GpuMachineConfig | null>,
  pref?: WorkRoutePreference | null,
  /** Whether the studio Space can take this job ("My Hugging Face"); left out, it cannot. */
  hf?: () => boolean | Promise<boolean>,
  opts: {
    signal?: AbortSignal;
    skip?: ReadonlyArray<WorkRunner>;
    /**
     * This one job's runner ("Run on…" for one job, or a call's `runOn`): only that one, never the
     * site in its place; "machine" is either of the person's machines. Not on: this throws.
     */
    pick?: WorkRunner | "machine" | null;
    /**
     * Whether this site's cloud GPU is a place this account's work may go (lib/site/site-gpu.ts,
     * services/site-gpu-offer.ts siteGpuForMe). Off: the site is left out of the row, and a job
     * none of the person's own places can take fails with what to connect. Left out: on.
     */
    siteGpu?: boolean;
  } = {},
): Promise<Picked | null> {
  const config = loadMachineConfig();
  if (opts.pick === "site") return null;
  if (!gen) {
    const local = await localFor();
    if (local) return { config: local, local: true };
    const machine = machineForJobs(config);
    return machine ? { config: machine, local: false } : null;
  }
  const routes = pref === undefined ? await workRoutePreference() : pref;
  // A pick counts as a set row: My GPU is used even with its old switch off.
  const set = rowIsSet(gen, routes) || Boolean(opts.pick);
  const rowOrder = runOrderFor(gen, routes, { gpuRunsJobs: config?.runJobs !== false });
  const order = (
    opts.pick === "machine"
      ? ROW_RUNNERS[gen].filter((r) => r === "desktop" || r === "gpu")
      : opts.pick
        ? [opts.pick]
        : rowOrder
  ).filter((r) => !opts.skip?.includes(r) && (opts.siteGpu !== false || r !== "site"));

  /** The first runner ahead of the site that can take the job, else how each set-up one stands. */
  const look = async (): Promise<{ pick: Picked } | { states: RunnerStates }> => {
    const states: RunnerStates = {};
    for (const runner of order) {
      if (runner === "site") break;
      if (runner === "desktop") {
        const local = await localFor();
        if (local) return { pick: { config: local, local: true } };
        if (await localAiDown()) states.desktop = "down";
      } else if (runner === "gpu") {
        const machine = set ? config : machineForJobs(config);
        if (machine) {
          if (await machineAnswers(machine)) return { pick: { config: machine, local: false } };
          states.gpu = "down";
        }
      } else if (runner === "huggingface" && hf && (await hf())) {
        const { HF_STUDIO_CONFIG, hfStudioReady, hfMinutesOut } = await import("./hf-studio-runner");
        if (await hfStudioReady()) {
          if (!hfMinutesOut()) return { pick: { config: HF_STUDIO_CONFIG, local: false } };
          states.huggingface = "down";
        }
      }
    }
    return { states };
  };

  const first = await look();
  if ("pick" in first) return first.pick;
  // A runner picked for this job only: it takes the job or nothing does, said now.
  if (opts.pick) {
    const picked = order.length > 0 ? order : [opts.pick as WorkRunner];
    throw new GpuMachineError(libraryTextText("whereWorkRuns.pickedNotOn", { runners: runnerNames(picked) }));
  }
  const decision = decideRunner(order, first.states, whenDownFor(gen, routes));
  if ("go" in decision) {
    // Nothing of the person's is set up, and this site does not run the work for them.
    if (opts.siteGpu === false) throw new GpuMachineError(libraryTextText("whereWorkRuns.noSiteGpu"));
    return null;
  }
  let waitFor = "wait" in decision ? decision.wait : decision.ask;
  if ("ask" in decision) {
    const { askWhenDown } = await import("@/lib/compute/runners-down-ask");
    const choice = await askWhenDown(gen, decision.ask, { signal: opts.signal });
    if (choice === "site") return null;
    if (choice !== "wait") throw new GpuMachineError(libraryTextText("whereWorkRuns.notAnswered", { runners: runnerNames(decision.ask) }));
  }

  // Wait here for one of them, looking again now and then.
  const names = runnerNames(waitFor);
  void import("../stores/notification-store").then(({ toast }) =>
    toast.info(libraryTextText("whereWorkRuns.waiting", { runners: names }), libraryTextText("whereWorkRuns.waitingBody")),
  );
  const until = Date.now() + RUNNER_WAIT_MAX_MS;
  while (Date.now() < until) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RUNNER_WAIT_POLL_MS);
      opts.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (opts.signal?.aborted) throw new GpuMachineError(libraryTextText("whereWorkRuns.stopped"));
    const { forgetHfStudioReady } = await import("./hf-studio-runner");
    forgetHfStudioReady();
    const again = await look();
    if ("pick" in again) return again.pick;
    // A runner that went away altogether (disconnected) leaves the rest to wait for.
    const stillDown = waitFor.filter((r) => again.states[r] === "down");
    if (stillDown.length === 0) break;
    waitFor = stillDown;
  }
  throw new GpuMachineError(libraryTextText("whereWorkRuns.gaveUp", { runners: names, minutes: Math.round(RUNNER_WAIT_MAX_MS / 60_000) }));
}

function runnerNames(runners: ReadonlyArray<WorkRunner>): string {
  return runners.map((r) => libraryTextText(`whereWorkRuns.runners.${r}`)).join(", ");
}

/**
 * Where the editor's own buttons send a job of `kind`: the first of this
 * computer's Local AI, the connected My GPU machine and the person's Hugging
 * Face that the kind's row puts ahead of the site and that is up, else null
 * (the site); D4 as routedMachine says. The same rule as the tool path
 * (mcp-editor-ops/own-machine.ts runToolOnMachine).
 */
export async function machineForKind(
  kind: string,
  /** `site`: the panel already shows the site for this job; a pick for just this job still wins. */
  opts: { signal?: AbortSignal; site?: boolean; peek?: boolean } = {},
): Promise<{ config: GpuMachineConfig; local: boolean } | null> {
  const gen = generationKindForMachineKind(kind);
  // "Run on…" for just this job (lib/compute/next-job-pick.ts), used up here; `peek` leaves it.
  const pick = gen ? (opts.peek ? nextJobPick(gen) : takeNextJobPick(gen)) : null;
  if (!pick && opts.site) return null;
  return routedMachine(
    gen,
    () => localMachineFor(kind),
    undefined,
    async () => {
      const { hfStudioTakes } = await import("./hf-studio-runner");
      return hfStudioTakes(kind);
    },
    { signal: opts.signal, pick, siteGpu: await siteGpuForMe() },
  );
}

/**
 * Whether a job of `kind` would run on the person's Hugging Face from this tab now, in its row's
 * order, without asking or waiting: for a panel that shows another path otherwise (the object
 * panel's 3D model button). A "Run on…" pick for just this job counts, and `take` uses it up.
 */
export async function kindGoesToHuggingFace(kind: string, opts: { take?: boolean } = {}): Promise<boolean> {
  const gen = generationKindForMachineKind(kind);
  if (!gen) return false;
  const { hfStudioTakes, hfStudioReady, hfMinutesOut } = await import("./hf-studio-runner");
  if (!hfStudioTakes(kind)) return false;
  const pick = opts.take ? takeNextJobPick(gen) : nextJobPick(gen);
  if (pick && pick !== "huggingface") return false;
  const config = loadMachineConfig();
  const routes = await workRoutePreference();
  const set = rowIsSet(gen, routes);
  const order = pick ? [pick] : runOrderFor(gen, routes, { gpuRunsJobs: config?.runJobs !== false });
  for (const runner of order) {
    if (runner === "site") return false;
    if (runner === "desktop" && (await localMachineFor(kind))) return false;
    if (runner === "gpu") {
      const machine = set ? config : machineForJobs(config);
      if (machine && (await machineAnswers(machine))) return false;
    }
    if (runner === "huggingface" && (await hfStudioReady()) && !hfMinutesOut()) return true;
  }
  return false;
}

/** Same address, key and choice. */
export function sameMachineConfig(a: GpuMachineConfig | null | undefined, b: GpuMachineConfig | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.url === b.url && a.key === b.key && (a.runJobs !== false) === (b.runJobs !== false);
}

export interface GpuMachineField {
  name: string;
  type: "text" | "image" | "images" | "audio" | "voice" | "number" | "frame" | "boolean";
  label: string;
  min?: number;
  max?: number;
  options?: { ratio: string; width: number; height: number }[];
}

export interface GpuMachineKind {
  kind: string;
  label: string;
  output: "image" | "video" | "audio" | "model";
  fields: GpuMachineField[];
}

export interface GpuMachineInfo {
  machine: string;
  host: string;
  instanceId: string | null;
  ready: { narration: boolean; comfy: boolean };
  running: boolean;
  kinds: GpuMachineKind[];
  voices: { id: string; name: string; language: string }[];
}

export interface GpuMachineJob {
  id: string;
  kind: string;
  label: string;
  status: "queued" | "running" | "done" | "failed" | string;
  error: string | null;
  file: string | null;
  files: string[];
  outputName: string | null;
  progress: { value: number; max: number } | null;
  /** A job that answers more than files (the desktop's street interview): its result, addresses on the machine. */
  result?: Record<string, unknown>;
}

/** What a form sends: text and numbers as strings, booleans, and files. */
export type GpuMachineValues = Record<string, string | number | boolean | File | File[] | undefined>;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export { isMachineKey, normalizeMachineUrl };

export function loadMachineConfig(storage: Pick<Storage, "getItem"> | null = safeStorage()): GpuMachineConfig | null {
  try {
    const parsed = JSON.parse(storage?.getItem(STORAGE_KEY) || "null");
    const url = normalizeMachineUrl(parsed?.url);
    const key = String(parsed?.key || "").trim();
    if (!url || !isMachineKey(key)) return null;
    return parsed?.runJobs === false ? { url, key, runJobs: false } : { url, key };
  } catch {
    return null;
  }
}

export function saveMachineConfig(config: GpuMachineConfig | null, storage: Pick<Storage, "setItem" | "removeItem"> | null = safeStorage()) {
  try {
    if (!config) storage?.removeItem(STORAGE_KEY);
    else storage?.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Private mode or a full quota: the connection just isn't remembered.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(MACHINE_CHANGE_EVENT));
}

/** Sent on this page whenever the connection or its "Use it for AI images and video" changes. */
export const MACHINE_CHANGE_EVENT = "ae-gpu-machine-change";

/** Call on every change of the connection, from this tab or another (the storage event). */
export function subscribeMachineConfig(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === STORAGE_KEY) onChange();
  };
  window.addEventListener(MACHINE_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(MACHINE_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Switch "Use it for AI images and video" on the connected machine, here and on the
 * account (the same switch as Settings → My GPU). False when no machine is connected.
 */
export async function setMachineRunJobs(runJobs: boolean, opts: { guest: boolean }): Promise<boolean> {
  const config = loadMachineConfig();
  if (!config) return false;
  const next: GpuMachineConfig = runJobs ? { url: config.url, key: config.key } : { ...config, runJobs: false };
  saveMachineConfig(next);
  if (!opts.guest) markMachineSynced(await saveAccountMachine(next));
  return true;
}

function safeStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The multipart body POST /api/v1/jobs takes: a picture goes under its field's name (image, endImage), more images as image2 and image3. */
export function buildJobForm(kind: GpuMachineKind, values: GpuMachineValues): FormData {
  const form = new FormData();
  form.set("kind", kind.kind);
  for (const field of kind.fields) {
    const value = values[field.name];
    if (value === undefined || value === "" || value === null) continue;
    if (field.type === "image") {
      if (value instanceof File) form.set(field.name, value, value.name || `${field.name}.png`);
    } else if (field.type === "audio") {
      if (value instanceof File) form.set(field.name, value, value.name || "speech.wav");
    } else if (field.type === "images") {
      const list = Array.isArray(value) ? value : [];
      list.slice(0, 2).forEach((file, index) => form.set(`image${index + 2}`, file, file.name || `image${index + 2}.png`));
    } else if (field.type === "frame") {
      const frame = field.options?.find((option) => option.ratio === value);
      if (frame) {
        form.set("aspectRatio", frame.ratio);
        form.set("width", String(frame.width));
        form.set("height", String(frame.height));
      }
    } else if (field.type === "boolean") {
      if (value === true) form.set(field.name, "1");
    } else if (field.type === "number") {
      const number = Number(value);
      if (!Number.isFinite(number)) continue;
      const clamped = Math.min(field.max ?? number, Math.max(field.min ?? number, Math.round(number)));
      form.set(field.name, String(clamped));
    } else {
      form.set(field.name, String(value));
    }
  }
  // A seed the person gave is not a field of any machine's form, but every machine reads one. The
  // model a call chose (wan-5b, qwen-edit-2511) is the same: without it the machine runs its usual one.
  const seed = seedFrom(values.seed);
  if (seed) form.set("seed", String(seed));
  if (typeof values.model === "string" && values.model.trim()) form.set("model", values.model.trim());
  return form;
}

/** What a form is missing before it can run, or "" when it can. */
export function missingField(kind: GpuMachineKind, values: GpuMachineValues): string {
  for (const field of kind.fields) {
    const value = values[field.name];
    const file = field.type === "image" || field.type === "audio";
    // An end frame is optional: the clip travels to it when one is given.
    const required = (file && field.name !== "endImage") || ((field.name === "prompt" || field.name === "text") && kind.kind !== "i2v");
    if (!required) continue;
    if (file ? !(value instanceof File) : !String(value ?? "").trim()) return field.label;
  }
  return "";
}

/** The file URLs of a finished job: every part, or the one file. */
export function jobResultUrls(job: GpuMachineJob): string[] {
  if (job.status !== "done") return [];
  if (job.files?.length) return job.files;
  return job.file ? [job.file] : [];
}

/** A name from Content-Disposition, else the job's output name, else kind + part. */
export function resultFileName(disposition: string | null, job: GpuMachineJob, index: number, contentType: string): string {
  const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition || "");
  const fromHeader = match ? decodeURIComponent(match[1] || match[2] || "") : "";
  if (fromHeader) return fromHeader.replace(/[\\/]/g, "_");
  if (index === 0 && job.outputName) return job.outputName;
  const ext = contentType.includes("png") ? "png" : contentType.includes("jpeg") ? "jpg" : contentType.includes("webp") ? "webp"
    : contentType.includes("mp4") ? "mp4" : contentType.includes("wav") ? "wav" : contentType.includes("mpeg") ? "mp3"
    : contentType.includes("gltf") ? "glb" : "bin";
  return `${job.kind}-${job.id}-${index + 1}.${ext}`;
}

export class GpuMachineError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
  }
}

export function createMachineClient(config: GpuMachineConfig, fetchImpl: FetchLike = (url, init) => fetch(url, init)) {
  const headers = { Authorization: `Bearer ${config.key}` };
  const call = async (path: string, init: RequestInit = {}) => {
    let res: Response;
    try {
      res = await fetchImpl(`${config.url}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    } catch {
      throw new GpuMachineError(
        "Can't reach the machine. Check that it is running, that its security group allows TCP 443 from this computer, and that it has a trusted certificate (Get a trusted certificate on its panel).",
      );
    }
    if (res.status === 401) throw new GpuMachineError("The machine didn't accept that key. Create an MCP key under Direct access on its panel.", 401);
    if (res.status === 403) {
      const body = await res.json().catch(() => ({}));
      throw new GpuMachineError(body?.mustChangePassword ? "Sign in to the machine's panel once and set a new password first." : body?.error || "The machine refused.", 403);
    }
    return res;
  };
  const json = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await call(path, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new GpuMachineError(body?.error || `The machine answered ${res.status}.`, res.status);
    return body as T;
  };
  return {
    info: () => json<GpuMachineInfo>("/api/v1/info"),
    submit: (kind: GpuMachineKind, values: GpuMachineValues) => json<GpuMachineJob>("/api/v1/jobs", { method: "POST", body: buildJobForm(kind, values) }),
    job: (id: string) => json<GpuMachineJob>(`/api/v1/jobs/${encodeURIComponent(id)}`),
    /** Download a finished job's files. */
    async results(job: GpuMachineJob): Promise<File[]> {
      const files: File[] = [];
      const urls = jobResultUrls(job);
      for (const [index, path] of urls.entries()) {
        const res = await call(path);
        if (!res.ok) throw new GpuMachineError(`Couldn't download ${job.label || job.kind} (${res.status}).`, res.status);
        const type = res.headers.get("content-type") || "application/octet-stream";
        const blob = await res.blob();
        files.push(new File([blob], resultFileName(res.headers.get("content-disposition"), job, index, type), { type }));
      }
      return files;
    },
  };
}

export type GpuMachineClient = ReturnType<typeof createMachineClient>;

/** Poll until the job is done or failed. */
export async function waitForJob(
  client: Pick<GpuMachineClient, "job">,
  id: string,
  { intervalMs = 3000, onUpdate, signal }: { intervalMs?: number; onUpdate?: (job: GpuMachineJob) => void; signal?: AbortSignal } = {},
): Promise<GpuMachineJob> {
  for (;;) {
    if (signal?.aborted) throw new GpuMachineError("Stopped watching the job.");
    const job = await client.job(id);
    onUpdate?.(job);
    if (job.status === "done") return job;
    if (job.status === "failed" || job.status === "error" || job.status === "cancelled") {
      throw new GpuMachineError(job.error || "The job failed on the machine.");
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** The machine's frame closest in shape to width × height (its ratio), or undefined when it offers none. */
export function nearestFrame(options: GpuMachineField["options"], width: number, height: number): string | undefined {
  if (!options?.length || !(width > 0) || !(height > 0)) return undefined;
  const want = Math.log(width / height);
  let best = options[0];
  for (const option of options) {
    if (Math.abs(Math.log(option.width / option.height) - want) < Math.abs(Math.log(best.width / best.height) - want)) best = option;
  }
  return best.ratio;
}

/**
 * One job on the machine by its kind name (txt2img, image_edit, i2v, product_mesh): asks the
 * machine what it offers, sends the values its form takes, waits, and downloads the files.
 * `width`/`height`, a `ratio` or an `orientation` in `values` pick the nearest of its frames when no aspectRatio is given.
 */
export async function runMachineJob(
  config: GpuMachineConfig,
  kindName: string,
  values: GpuMachineValues & { width?: number; height?: number },
  opts: {
    onUpdate?: (job: GpuMachineJob) => void;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    intervalMs?: number;
    /** The job was set to run here only (a per-job pick): when Hugging Face's minutes run out it stops, never moves. */
    onlyHere?: boolean;
  } = {},
): Promise<{ job: GpuMachineJob; files: File[]; kind: GpuMachineKind }> {
  // A bad seed is said before anything is sent.
  seedFrom(values.seed);
  if (config.runner === "huggingface") {
    const { HfMinutesOutError, runStudioJob } = await import("./hf-studio-runner");
    // Picked here, so a job that moves to the next machine below draws with the same seed.
    if (kindName !== "upscale") values = { ...values, seed: seedFrom(values.seed) ?? randomSeed() };
    try {
      const ran = await runStudioJob(kindName, values, { ...opts, ...(config.workflow != null ? { workflow: config.workflow } : {}) });
      return { ...ran, files: await withoutPromptText(ran.files) };
    } catch (e) {
      // D4: the person's minutes ran out. The next of their own machines in the row that is up runs
      // it now; otherwise the next try follows the row's choice (wait, or the site).
      if (!(e instanceof HfMinutesOutError) || config.workflow != null || opts.onlyHere) throw e;
      const next = await routedMachine(
        generationKindForMachineKind(kindName),
        () => localMachineFor(kindName),
        undefined,
        undefined,
        { signal: opts.signal, skip: ["huggingface"] },
      ).catch(() => null);
      if (!next) throw new GpuMachineError(`${e.message} ${libraryTextText("whereWorkRuns.minutesOutNext")}`);
      return runMachineJob(next.config, kindName, values, opts);
    }
  }
  const client = createMachineClient(config, opts.fetchImpl);
  const info = await client.info();
  const kind = info.kinds.find((item) => item.kind === kindName);
  if (!kind) throw new GpuMachineError(`Your GPU machine doesn't offer ${kindName} jobs. Update it from its panel.`);
  const { width, height, ...rest } = values;
  const frameField = kind.fields.find((field) => field.type === "frame");
  const form: GpuMachineValues = { ...rest };
  if (frameField && !form.aspectRatio) {
    const shape = askedClipShape({ width: Number(width), height: Number(height), ratio: String(values.ratio ?? ""), orientation: String(values.orientation ?? "") });
    if (shape) form.aspectRatio = nearestFrame(frameField.options, shape, 1);
  }
  const missing = missingField(kind, form);
  if (missing) throw new GpuMachineError(`The machine needs ${missing.toLowerCase()} for this job.`);
  const submitted = await client.submit(kind, form);
  opts.onUpdate?.(submitted);
  const done = await waitForJob(client, submitted.id, { onUpdate: opts.onUpdate, signal: opts.signal, intervalMs: opts.intervalMs });
  return { job: done, files: await withoutPromptText(await client.results(done)), kind };
}

/** Pictures without the prompt ComfyUI wrote inside them (lib/image/png-text.ts), before anything keeps them. */
async function withoutPromptText(files: File[]): Promise<File[]> {
  const { fileWithoutPngText } = await import("@/lib/image/png-text");
  return Promise.all(files.map(fileWithoutPngText));
}

// ─── On the account ──────────────────────────────────────────────────────────

const ACCOUNT_ROUTE = "/api/user/gpu-machine";

/**
 * The machine kept on the signed-in account: the connection, null when the account has
 * none, or undefined when the account could not be asked (a guest, offline, an error),
 * which means "leave this browser's copy alone".
 */
export async function loadAccountMachine(fetchImpl: FetchLike = (url, init) => fetch(url, init)): Promise<GpuMachineConfig | null | undefined> {
  try {
    const res = await fetchImpl(ACCOUNT_ROUTE, { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return undefined;
    const body = (await res.json().catch(() => null)) as { connection?: { url?: unknown; key?: unknown; runJobs?: unknown } | null } | null;
    if (!body || !("connection" in body)) return undefined;
    if (!body.connection) return null;
    const url = normalizeMachineUrl(String(body.connection.url || ""));
    const key = String(body.connection.key || "").trim();
    if (!url || !isMachineKey(key)) return null;
    return body.connection.runJobs === false ? { url, key, runJobs: false } : { url, key };
  } catch {
    return undefined;
  }
}

/** Keep the connection on the account (null removes it). True when the account took it. */
export async function saveAccountMachine(
  config: GpuMachineConfig | null,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<boolean> {
  try {
    const res = config
      ? await fetchImpl(ACCOUNT_ROUTE, {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(config),
        })
      : await fetchImpl(ACCOUNT_ROUTE, { method: "DELETE", credentials: "same-origin" });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Which connection a signed-in browser uses once it has asked the account. The account's
 * when it has one. When it has none: a browser that has shared its connection with the
 * account before (`synced`) was disconnected elsewhere and drops its copy; one that never
 * has (a connection made before the account kept them) sends its copy up (`upload`).
 */
export function reconcileMachine(
  account: GpuMachineConfig | null | undefined,
  local: GpuMachineConfig | null,
  synced: boolean,
): { use: GpuMachineConfig | null; upload: boolean } {
  if (account === undefined) return { use: local, upload: false };
  if (account) return { use: account, upload: false };
  if (synced || !local) return { use: null, upload: false };
  return { use: local, upload: true };
}

const SYNCED_KEY = "ae-gpu-machine-on-account";

/** Whether this browser's connection has been shared with the account. */
export function machineSynced(storage: Pick<Storage, "getItem"> | null = safeStorage()): boolean {
  try {
    return storage?.getItem(SYNCED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markMachineSynced(synced: boolean, storage: Pick<Storage, "setItem" | "removeItem"> | null = safeStorage()) {
  try {
    if (synced) storage?.setItem(SYNCED_KEY, "1");
    else storage?.removeItem(SYNCED_KEY);
  } catch {
    // Not remembered: the next visit asks the account again, which is harmless.
  }
}
