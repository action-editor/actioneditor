/**
 * Saving a machine provider's key or sign-in (Hugging Face, SaladCloud, Clore.ai, RunPod, Modal,
 * AWS), on the account or in this browser's vault. Settings → Keys is where a person adds one;
 * Settings → My GPU signs in again and makes a missing bucket through the same calls.
 *
 * Hugging Face always gets its private bucket at connect: no Hugging Face job starts without it.
 * A bucket that could not be made is returned as words to show; the key itself is kept.
 *
 * Account side: app/api/user/compute-connections. Device side: lib/compute/device.ts.
 */
import { listDeviceComputeConnections, saveDeviceComputeKey, saveDeviceHuggingFaceOAuth } from "@/lib/compute/device";
import type { SaveAs } from "@/lib/keys/key-names";
import { type HfTokens, hfSignInScopes, signInWithHuggingFace } from "@/lib/compute/hf-oauth";
import { checkComputeKey, COMPUTE_PROVIDER_INFO, type ComputeProviderId } from "@/lib/compute/providers";

export type ComputeKeep = "account" | "device";

const API = "/api/user/compute-connections";

export async function callCompute(method: string, body?: unknown, query = ""): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(`${API}${query}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  return { ok: res.ok, data: ((await res.json().catch(() => ({}))) as Record<string, unknown>) ?? {} };
}

/** The tokens of a sign-in as the account route takes them. */
export function oauthBody(tokens: HfTokens) {
  return {
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    expires_in: tokens.expiresAt ? Math.round((tokens.expiresAt - Date.now()) / 1000) : undefined,
    scope: tokens.scopes.join(" "),
  };
}

export async function vault() {
  return import("../../services/secure-storage");
}

type Vault = Awaited<ReturnType<typeof vault>>;

/** This site's Hugging Face app, or null when it has none: a guest reads it from the site's manifest. */
export async function readHfClientId(signedIn: boolean): Promise<string | null> {
  if (signedIn) {
    const { ok, data } = await callCompute("GET").catch(() => ({ ok: false, data: {} as Record<string, unknown> }));
    if (ok) return typeof data.huggingFaceClientId === "string" ? data.huggingFaceClientId : null;
  }
  const manifest = await fetch("/.well-known/action-editor").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const id = manifest?.connections?.huggingFace?.clientId;
  return typeof id === "string" ? id : null;
}

/** The bucket for a sign-in kept in this browser, made by the tab (hf-keep-device.ts); its error, or null. */
export async function makeDeviceBucketNow(v: Vault, hfClientId: string | null): Promise<string | null> {
  const { turnOnDeviceKeepCopy } = await import("@/lib/compute/hf-keep-device");
  const done = await turnOnDeviceKeepCopy(v, { hfClientId });
  return done.ok ? null : done.message;
}

/**
 * Sign in to Hugging Face in a popup and keep it. Call it straight from the click (the popup must
 * open on it), with the vault already open for `device`. `had`: the scopes of the sign-in it
 * replaces, which the new one keeps (wake access for a private Space). `as`: the name and use of a key
 * that is added; signing in to an account kept there already renews that one.
 */
export async function connectHuggingFaceSignIn(opts: {
  clientId: string;
  keep: ComputeKeep;
  had?: readonly string[];
  as?: SaveAs;
  failed: string;
}): Promise<{ bucketError: string | null }> {
  const had = opts.had ?? (opts.keep === "device" ? listDeviceComputeConnections().find((r) => r.provider === "huggingface")?.scopes : undefined);
  const tokens = await signInWithHuggingFace({ clientId: opts.clientId, scopes: hfSignInScopes(had) });
  let bucketError: string | null = null;
  if (opts.keep === "account") {
    const { ok, data } = await callCompute("PUT", { provider: "huggingface", oauth: oauthBody(tokens), keepCopy: true, ...opts.as });
    if (!ok) throw new Error(String(data.error ?? opts.failed));
    if (typeof data.keepCopyError === "string") bucketError = data.keepCopyError;
  } else {
    const v = await vault();
    const check = await checkComputeKey("huggingface", { token: tokens.accessToken });
    const made = await saveDeviceHuggingFaceOAuth(v, tokens, check.ok ? check.account : null, undefined, undefined, opts.as);
    // One that is only kept gets its bucket when it is first used.
    if (!made.parked) bucketError = await makeDeviceBucketNow(v, opts.clientId);
  }
  return { bucketError };
}

/** Keep a pasted key, already read by readKeyFields. The vault must be open for `device`. */
export async function connectComputeKey(opts: {
  provider: ComputeProviderId;
  values: Record<string, string>;
  keep: ComputeKeep;
  hfClientId?: string | null;
  as?: SaveAs;
  failed: string;
}): Promise<{ bucketError: string | null }> {
  const { provider, values, keep, failed } = opts;
  let connection: string | undefined;
  let parked = false;
  if (keep === "account") {
    const { ok, data } = await callCompute("PUT", { provider, secrets: values, ...opts.as });
    if (!ok) throw new Error(String(data.error ?? failed));
    connection = (data.connection as { connection?: string } | undefined)?.connection;
  } else {
    // The tab asks the provider itself where it can (CORS); otherwise the key is checked on its first job.
    const check = COMPUTE_PROVIDER_INFO[provider].browserReachable ? await checkComputeKey(provider, values) : null;
    if (check && !check.ok) throw new Error(check.message);
    parked = !!(await saveDeviceComputeKey(await vault(), provider, values, check?.ok ? check.account : null, undefined, undefined, opts.as)).parked;
  }
  if (provider !== "huggingface") return { bucketError: null };
  // A pasted Hugging Face token gets its bucket too.
  // One that is only kept in this browser gets it when it is first used.
  if (parked) return { bucketError: null };
  if (keep === "device") return { bucketError: await makeDeviceBucketNow(await vault(), opts.hfClientId ?? null) };
  const { data } = await callCompute("PATCH", { provider: "huggingface", keepCopy: true, connection });
  return { bucketError: data.ok === true ? null : String(data.error ?? failed) };
}
