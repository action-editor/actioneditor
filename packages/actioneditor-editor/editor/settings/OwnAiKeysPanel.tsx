import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, CheckCircle2, Circle, ExternalLink, KeyRound, Loader2, Lock, MonitorSmartphone, Unlock, UserRound } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button, Input, Label } from "@actioneditor/ui";
import {
  listOwnKeyModels,
  loadOwnKeys,
  ownKeysStateSync,
  removeOwnKey,
  saveOwnKey,
  saveOwnKeyUses,
  subscribeOwnKeys,
} from "@/lib/llm/own-keys/client";
import {
  deviceKeysStateSync,
  listDeviceKeyModels,
  loadDeviceKeys,
  lockDeviceVault,
  otherDeviceSecrets,
  removeDeviceKey,
  removeOtherDeviceSecret,
  saveDeviceKey,
  saveDeviceKeyUses,
  subscribeDeviceKeys,
} from "@/lib/llm/own-keys/device";
import {
  type DeviceKeysState,
  isOwnKeyProviderId,
  OWN_KEY_USES,
  type OwnKeyAnswer,
  type OwnKeyChoice,
  type OwnKeyModel,
  type OwnKeyPlace,
  type OwnKeyProviderId,
  type OwnKeyProviderInfo,
  type OwnKeysState,
  type OwnKeyUse,
} from "@/lib/llm/own-keys/uses";
import { GuestSignupCard, useGuestSession } from "../GuestSignupCard";
import { openExternalUrl } from "../open-external-url";
import { DeviceVaultDialogs, type VaultDialogMode } from "./DeviceVaultDialogs";

/**
 * Settings → AI Keys: a person's own Claude, OpenAI and Gemini keys, and which kinds of work
 * may use each. A key is kept in one of two places, and the panel says which:
 *
 *  - On the account (signed in only): encrypted on the server (lib/llm/own-keys). The panel
 *    sends a typed key up once and from then on only ever sees its last four characters.
 *    Everything it asks the server goes through lib/llm/own-keys/client.
 *  - On this device (anyone, and the only kind for a guest): in this browser's vault behind a
 *    master password (lib/llm/own-keys/device). The key is checked with the provider from this
 *    tab, stored encrypted, and never sent to our server. It works only in this browser, while
 *    a tab is open, and not for queued work.
 *
 * The panel never draws a stored key and keeps nothing itself: the typed key goes to one save
 * call and is cleared.
 */

type Translate = ReturnType<typeof useTranslations<"ownAiKeys">>;

const selectClass = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-2";

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A line that a screen reader hears when it changes: a save's result, or why it failed. */
const Note: React.FC<{ id?: string; kind?: "ok" | "error" | "busy"; children?: React.ReactNode }> = ({ id, kind, children }) => (
  <p id={id} role="status" aria-live="polite" className="flex items-start gap-1.5 text-1 text-text-muted empty:hidden">
    {children ? (
      <>
        {kind === "ok" ? <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-green-11" aria-hidden="true" />
          : kind === "error" ? <AlertCircle size={12} className="mt-0.5 shrink-0 text-red-11" aria-hidden="true" />
          : kind === "busy" ? <Loader2 size={12} className="mt-0.5 shrink-0 animate-spin" aria-hidden="true" />
          : null}
        <span>{children}</span>
      </>
    ) : null}
  </p>
);

// ─── Keys ────────────────────────────────────────────────────────────────────

/** A save or remove the person backed out of (they closed the master password dialog). Nothing is said. */
class Cancelled extends Error {}

/**
 * One provider's key in one place. `save` and `remove` do the work for that place; a typed
 * key goes to `save` once and is cleared whether or not it was kept.
 */
const ProviderRow: React.FC<{
  info: OwnKeyProviderInfo;
  place: OwnKeyPlace;
  /** A device key whose vault is locked: it is there, but cannot be used until unlocked. */
  locked?: boolean;
  save: (key: string) => Promise<void>;
  remove: () => Promise<void>;
  t: Translate;
}> = ({ info, place, locked = false, save: keep, remove: drop, t }) => {
  const [draft, setDraft] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const device = place === "device";
  const refused = info.connected && info.status === "refused";
  const showInput = !info.connected || refused || replacing;
  const inputId = device ? `own-ai-key-device-${info.id}` : `own-ai-key-${info.id}`;
  const noteId = `${inputId}-note`;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const key = draft.trim();
    if (!key || busy) return;
    setBusy("save");
    setNote(null);
    try {
      await keep(key);
      setReplacing(false);
      setNote({ kind: "ok", text: device ? t("keys.savedDevice") : t("keys.saved") });
    } catch (err) {
      if (!(err instanceof Cancelled)) setNote({ kind: "error", text: errorText(err) });
    } finally {
      // The typed key is never shown again, kept or not.
      setDraft("");
      setBusy(null);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy("remove");
    setNote(null);
    try {
      await drop();
      setNote({ kind: "ok", text: t("keys.removed") });
    } catch (err) {
      if (!(err instanceof Cancelled)) setNote({ kind: "error", text: errorText(err) });
    } finally {
      setConfirmingRemove(false);
      setBusy(null);
    }
  };

  const status = refused
    ? info.hint ? t("keys.refusedHint", { hint: info.hint }) : t("keys.refused")
    : !info.connected
      ? device ? t("keys.notOnDevice") : t("keys.notConnected")
      : device
        ? locked
          ? info.hint ? t("keys.deviceLockedHint", { hint: info.hint }) : t("keys.deviceLocked")
          : info.hint ? t("keys.deviceHint", { hint: info.hint }) : t("keys.deviceConnected")
        : info.hint ? t("keys.connectedHint", { hint: info.hint }) : t("keys.connected");

  return (
    <li className="space-y-2 rounded-md border border-border p-3" data-own-key-provider={info.id} data-own-key-place={place}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 text-2">
          <div className="font-medium text-text-primary">{info.label}</div>
          <div className="flex items-start gap-1.5 text-1 text-text-muted" data-own-key-status={refused ? "refused" : info.connected ? (locked ? "locked" : "connected") : "none"}>
            {refused ? <AlertCircle size={12} className="mt-0.5 shrink-0 text-red-11" aria-hidden="true" />
              : info.connected && locked ? <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              : info.connected ? <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-green-11" aria-hidden="true" />
              : <Circle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />}
            <span>{status}</span>
          </div>
        </div>
        {info.connected && !confirmingRemove ? (
          <div className="flex items-center gap-2">
            {refused || replacing ? null : (
              <Button variant="outline" size="sm" aria-label={device ? t("keys.replaceDeviceProvider", { provider: info.label }) : t("keys.replaceProvider", { provider: info.label })} onClick={() => { setReplacing(true); setNote(null); }}>
                {t("keys.replace")}
              </Button>
            )}
            <Button variant="outline" size="sm" aria-label={device ? t("keys.removeDeviceProvider", { provider: info.label }) : t("keys.removeProvider", { provider: info.label })} disabled={busy !== null} onClick={() => setConfirmingRemove(true)}>
              {t("keys.remove")}
            </Button>
          </div>
        ) : null}
      </div>

      {refused ? (
        <p className="text-1 text-text-secondary">
          {info.lastError ? `${info.lastError} ` : ""}{t("keys.refusedAsk")}
        </p>
      ) : null}

      {confirmingRemove ? (
        <div className="space-y-2 rounded-md border border-border p-2">
          <p className="text-1 text-text-secondary">{device ? t("keys.removeDeviceConfirm", { provider: info.label }) : t("keys.removeConfirm", { provider: info.label })}</p>
          <div className="flex items-center gap-2">
            <Button variant="destructive" size="sm" disabled={busy !== null} onClick={() => void remove()}>
              {busy === "remove" ? t("keys.removing") : t("keys.removeYes")}
            </Button>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => setConfirmingRemove(false)}>
              {t("keys.cancel")}
            </Button>
          </div>
        </div>
      ) : null}

      {showInput ? (
        <form className="space-y-1" onSubmit={(event) => void save(event)}>
          <Label htmlFor={inputId} className="text-1 text-text-secondary">
            {device
              ? info.connected ? t("keys.newDeviceKeyLabel", { provider: info.label }) : t("keys.deviceKeyLabel", { provider: info.label })
              : info.connected ? t("keys.newKeyLabel", { provider: info.label }) : t("keys.keyLabel", { provider: info.label })}
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id={inputId}
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoFocus={replacing}
              placeholder={t("keys.placeholder")}
              value={draft}
              aria-describedby={noteId}
              aria-invalid={note?.kind === "error" ? true : undefined}
              onChange={(e) => setDraft(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={!draft.trim() || busy !== null}>
              {busy === "save" ? t("keys.checking") : device ? t("keys.saveDevice") : t("keys.save")}
            </Button>
            {replacing ? (
              <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => { setReplacing(false); setDraft(""); setNote(null); }}>
                {t("keys.cancel")}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      <Note id={noteId} kind={note?.kind}>{note?.text}</Note>

      {/^https:\/\//.test(info.keyUrl) ? (
        <a
          href={info.keyUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-1 text-primary hover:underline"
          onClick={(event) => {
            // HighLevel's frame traps target=_blank; the editor opens outside links itself.
            event.preventDefault();
            openExternalUrl(info.keyUrl);
          }}
        >
          <ExternalLink size={12} aria-hidden="true" /> {t("keys.getKey", { provider: info.label })}
          <span className="sr-only"> {t("keys.newTab")}</span>
        </a>
      ) : null}
    </li>
  );
};

/** Keys kept on the account: sealed on the server, which calls the provider. */
const AccountKeys: React.FC<{ state: OwnKeysState; t: Translate }> = ({ state, t }) => (
  <section className="space-y-3" aria-labelledby="own-ai-keys-account" data-own-ai-keys-place="account">
    <h4 id="own-ai-keys-account" className="flex items-center gap-2 text-2 font-medium text-text-primary">
      <UserRound size={14} aria-hidden="true" /> {t("account.title")}
    </h4>
    <p className="text-1 text-text-muted">{t("account.intro")}</p>
    {state.configured ? (
      <ul className="space-y-3">
        {state.providers.map((info) => (
          <ProviderRow
            key={info.id}
            info={info}
            place="account"
            t={t}
            save={async (key) => {
              await saveOwnKey(info.id, key);
            }}
            remove={async () => {
              await removeOwnKey(info.id);
            }}
          />
        ))}
      </ul>
    ) : (
      <p className="rounded-md border border-border p-3 text-1 text-text-secondary" data-own-ai-keys-off>{t("notConfigured")}</p>
    )}
  </section>
);

/**
 * Keys kept on this device: in the browser's vault, behind the master password. Saving the
 * first one asks to set the password; anything that needs the vault open asks to unlock.
 */
const DeviceKeys: React.FC<{ device: DeviceKeysState; t: Translate }> = ({ device, t }) => {
  const [dialog, setDialog] = useState<{ mode: VaultDialogMode; forgot: boolean } | null>(null);
  const waiting = useRef<((opened: boolean) => void) | null>(null);
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const others = otherDeviceSecrets();

  const open = useCallback((mode: VaultDialogMode, forgot = false): Promise<boolean> => {
    waiting.current?.(false);
    return new Promise<boolean>((resolve) => {
      waiting.current = resolve;
      setDialog({ mode, forgot });
    });
  }, []);

  const done = useCallback((opened: boolean) => {
    setDialog(null);
    const resolve = waiting.current;
    waiting.current = null;
    resolve?.(opened);
  }, []);

  /** The vault open, after setting a password or unlocking where that is needed. Throws `Cancelled` when the person backs out. */
  const ensureOpen = useCallback(async () => {
    const now = await loadDeviceKeys(true);
    if (now.unlocked) return;
    if (!(await open(now.passwordSet ? "unlock" : "setup"))) throw new Cancelled();
  }, [open]);

  return (
    <section className="space-y-3" aria-labelledby="own-ai-keys-device" data-own-ai-keys-place="device">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h4 id="own-ai-keys-device" className="flex items-center gap-2 text-2 font-medium text-text-primary">
          <MonitorSmartphone size={14} aria-hidden="true" /> {t("device.title")}
        </h4>
        {device.passwordSet ? (
          <div className="flex flex-wrap items-center gap-2" data-device-vault={device.unlocked ? "unlocked" : "locked"}>
            <span className="flex items-center gap-1 text-1 text-text-muted">
              {device.unlocked ? <Unlock size={12} aria-hidden="true" /> : <Lock size={12} aria-hidden="true" />}
              {device.unlocked ? t("device.unlocked") : t("device.locked")}
            </span>
            {device.unlocked ? (
              <>
                <Button variant="outline" size="sm" onClick={() => { lockDeviceVault(); setNote(null); }}>{t("device.lock")}</Button>
                <Button variant="outline" size="sm" onClick={() => void open("change").then((changed) => changed && setNote({ kind: "ok", text: t("device.passwordChanged") }))}>{t("device.changePassword")}</Button>
              </>
            ) : (
              <>
                <Button variant="outline" size="sm" onClick={() => void open("unlock")}>{t("device.unlock")}</Button>
                <Button variant="outline" size="sm" onClick={() => void open("unlock", true)}>{t("device.forgot")}</Button>
              </>
            )}
          </div>
        ) : null}
      </div>
      <p className="text-1 text-text-muted">{t("device.intro")}</p>
      <ul className="list-disc space-y-0.5 pl-5 text-1 text-text-muted">
        <li>{t("device.limitBrowser")}</li>
        <li>{t("device.limitTab")}</li>
        <li>{t("device.limitQueued")}</li>
      </ul>
      {device.passwordSet ? null : <p className="text-1 text-text-secondary">{t("device.firstTime")}</p>}

      <Note kind={note?.kind}>{note?.text}</Note>

      <ul className="space-y-3">
        {device.providers.map((info) => (
          <ProviderRow
            key={info.id}
            info={info}
            place="device"
            locked={!device.unlocked}
            t={t}
            save={async (key) => {
              await ensureOpen();
              await saveDeviceKey(info.id, key);
            }}
            remove={async () => {
              await ensureOpen();
              await removeDeviceKey(info.id);
            }}
          />
        ))}
      </ul>

      {others.length ? (
        <div className="space-y-2">
          <p className="text-1 text-text-muted">{t("device.othersIntro")}</p>
          <ul className="space-y-1">
            {others.map((other) => (
              <li key={other.id} className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-1 text-text-secondary">
                <span className="min-w-0 truncate">{other.label || other.id}</span>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t("device.otherRemove", { name: other.label || other.id })}
                  onClick={() =>
                    void ensureOpen()
                      .then(() => removeOtherDeviceSecret(other.id))
                      .then(() => setNote({ kind: "ok", text: t("keys.removed") }))
                      .catch((err) => { if (!(err instanceof Cancelled)) setNote({ kind: "error", text: errorText(err) }); })
                  }
                >
                  {t("keys.remove")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <DeviceVaultDialogs
        mode={dialog?.mode ?? null}
        startAtReset={dialog?.forgot === true}
        onDone={done}
        onReset={() => setNote({ kind: "ok", text: t("device.resetDone") })}
      />
    </section>
  );
};

// ─── What can use a key ──────────────────────────────────────────────────────

type ModelList =
  | { status: "loading" }
  | { status: "ready"; models: OwnKeyModel[] }
  | { status: "error"; message: string };

/** A select's value for a choice: the place, a bar, the provider, a colon, the model ("" is the default). */
const choiceValue = (choice: OwnKeyAnswer | null): string => (choice ? `${choice.place}|${choice.provider}:${choice.model}` : "");

function parseChoice(value: string): OwnKeyAnswer | null {
  const bar = value.indexOf("|");
  const place = value.slice(0, bar);
  const rest = value.slice(bar + 1);
  const at = rest.indexOf(":");
  if (bar < 1 || at < 1 || (place !== "account" && place !== "device")) return null;
  const provider = rest.slice(0, at);
  const model = rest.slice(at + 1);
  return isOwnKeyProviderId(provider) && model ? { place, provider, model } : null;
}

/** A key whose models can be read now: one place's provider, and a stamp that changes when the key does. */
type ModelSource = { place: OwnKeyPlace; id: OwnKeyProviderId; stamp: string };

const sourceKey = (place: OwnKeyPlace, id: OwnKeyProviderId): string => `${place}|${id}`;

/**
 * Each working key's models, read from its provider once: through the server for a key on the
 * account, from this tab for a key on this device (only while its vault is open). A replaced
 * key (new last four) is asked again, since another account can reach other models.
 */
function useProviderModels(sources: ModelSource[]) {
  const [lists, setLists] = useState<Record<string, ModelList | undefined>>({});
  const asked = useRef(new Map<string, string>());

  const load = useCallback((place: OwnKeyPlace, provider: OwnKeyProviderId) => {
    const key = sourceKey(place, provider);
    const stamp = asked.current.get(key);
    const settle = (list: ModelList) => {
      if (asked.current.get(key) === stamp) setLists((prev) => ({ ...prev, [key]: list }));
    };
    setLists((prev) => ({ ...prev, [key]: { status: "loading" } }));
    (place === "device" ? listDeviceKeyModels(provider) : listOwnKeyModels(provider)).then(
      (models) => settle({ status: "ready", models: models.filter((m) => m && typeof m.id === "string" && m.id) }),
      (err) => settle({ status: "error", message: errorText(err) }),
    );
  }, []);

  const wanted = sources.map((s) => `${s.place}|${s.id}|${s.stamp}`).join("\n");

  useEffect(() => {
    const now = new Map<string, { place: OwnKeyPlace; id: OwnKeyProviderId; entry: string }>();
    for (const entry of wanted ? wanted.split("\n") : []) {
      const [place, id] = entry.split("|");
      if ((place === "account" || place === "device") && isOwnKeyProviderId(id)) now.set(sourceKey(place, id), { place, id, entry });
    }
    for (const key of [...asked.current.keys()]) if (!now.has(key)) asked.current.delete(key);
    for (const [key, source] of now) {
      if (asked.current.get(key) === source.entry) continue;
      asked.current.set(key, source.entry);
      load(source.place, source.id);
    }
  }, [wanted, load]);

  return { lists, retry: load };
}

/** The account's choice for a use, as an answer; null when the account has none or is not there (a guest). */
const accountAnswer = (account: OwnKeysState | null, use: OwnKeyUse): OwnKeyAnswer | null => {
  const choice: OwnKeyChoice | null = account?.uses[use] ?? null;
  return choice ? { ...choice, place: "account" } : null;
};

/** The device's choice for a use, as an answer; null when its provider has no key here any more. */
const deviceAnswer = (device: DeviceKeysState, use: OwnKeyUse): OwnKeyAnswer | null => {
  const choice = device.uses[use];
  if (!choice || !device.providers.some((p) => p.id === choice.provider && p.connected)) return null;
  return { ...choice, place: "device" };
};

const UsesSection: React.FC<{ account: OwnKeysState | null; device: DeviceKeysState; t: Translate }> = ({ account, device, t }) => {
  const onAccount = (account?.providers ?? []).filter((p) => p.connected);
  const onDevice = device.providers.filter((p) => p.connected);
  const any = onAccount.length + onDevice.length > 0;
  const { lists, retry } = useProviderModels([
    ...onAccount.filter((p) => p.status === "ok").map((p): ModelSource => ({ place: "account", id: p.id, stamp: p.hint ?? "" })),
    // A device key's models can be read only while its vault is open.
    ...(device.unlocked ? onDevice.filter((p) => p.status === "ok").map((p): ModelSource => ({ place: "device", id: p.id, stamp: p.hint ?? "" })) : []),
  ]);
  const [pending, setPending] = useState<Partial<Record<OwnKeyUse, string>>>({});
  const [notes, setNotes] = useState<Partial<Record<OwnKeyUse, { kind: "ok" | "error"; text: string }>>>({});

  // Saves go one at a time, in order, so the last choice made is the one that is kept.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const turns = useRef<Partial<Record<OwnKeyUse, number>>>({});
  // The latest states, for a save that runs after the render that queued it.
  const latest = useRef({ account, device });
  latest.current = { account, device };

  /**
   * One control per kind of work says what answers it here. A device choice is kept on the
   * device and leaves the account's alone, so queued work keeps its account key. An account
   * choice is kept on the account and clears the device's, which would otherwise win here.
   */
  const store = async (use: OwnKeyUse, next: OwnKeyAnswer | null) => {
    const now = latest.current;
    if (next?.place === "device") {
      await saveDeviceKeyUses({ [use]: { provider: next.provider, model: next.model } });
      return;
    }
    if (next || now.account?.uses[use]) await saveOwnKeyUses({ [use]: next ? { provider: next.provider, model: next.model } : null });
    if (now.device.uses[use]) await saveDeviceKeyUses({ [use]: null });
  };

  const change = (use: OwnKeyUse, value: string) => {
    const turn = (turns.current[use] ?? 0) + 1;
    turns.current[use] = turn;
    const current = () => turns.current[use] === turn;
    setPending((prev) => ({ ...prev, [use]: value }));
    setNotes((prev) => ({ ...prev, [use]: undefined }));
    queue.current = queue.current.then(async () => {
      if (!current()) return;
      try {
        await store(use, parseChoice(value));
        if (current()) setNotes((prev) => ({ ...prev, [use]: { kind: "ok", text: t("uses.saved") } }));
      } catch (err) {
        if (current()) setNotes((prev) => ({ ...prev, [use]: { kind: "error", text: t("uses.failed", { message: errorText(err) }) } }));
      } finally {
        if (current()) setPending((prev) => ({ ...prev, [use]: undefined }));
      }
    });
  };

  /** One key's choices for a use: its models, plus the saved one when the list lacks it. */
  const groupFor = (place: OwnKeyPlace, provider: OwnKeyProviderInfo, saved: OwnKeyAnswer | null) => {
    const readable = provider.status === "ok" && (place === "account" || device.unlocked);
    const list = readable ? lists[sourceKey(place, provider.id)] : undefined;
    const models = list?.status === "ready" ? [...list.models] : [];
    if (saved && saved.place === place && saved.provider === provider.id && !models.some((m) => m.id === saved.model)) {
      models.unshift({ id: saved.model, label: saved.model });
    }
    return {
      place,
      provider,
      models,
      loading: readable && (!list || list.status === "loading"),
      // A locked device key: its models cannot be read until the vault is open.
      locked: place === "device" && provider.status === "ok" && !device.unlocked,
    };
  };

  return (
    <section className="space-y-3" aria-labelledby="own-ai-keys-uses">
      <div className="space-y-1">
        <h4 id="own-ai-keys-uses" className="text-2 font-medium text-text-primary">{t("uses.title")}</h4>
        <p className="text-1 text-text-muted">{any ? t("uses.intro") : t("uses.needKey")}</p>
      </div>
      {any ? (
        <>
          <ul className="space-y-3">
            {OWN_KEY_USES.map((use) => {
              const fromAccount = accountAnswer(account, use);
              const fromDevice = deviceAnswer(device, use);
              // The device's choice wins on this device.
              const saved = fromDevice ?? fromAccount;
              const value = pending[use] ?? choiceValue(saved);
              const selectId = `own-ai-key-use-${use}`;
              const groups = [
                ...onAccount.map((p) => groupFor("account", p, fromAccount)),
                ...onDevice.map((p) => groupFor("device", p, fromDevice)),
              ];
              // A saved account choice whose provider is no longer listed still shows, so the select says what is stored.
              const orphan = saved && saved.place === "account" && !onAccount.some((p) => p.id === saved.provider) ? saved : null;
              const note = notes[use];
              return (
                <li key={use} className="space-y-1" data-own-key-use={use} data-own-key-use-place={saved?.place ?? "none"}>
                  <Label htmlFor={selectId} className="text-2 text-text-primary">{t(`uses.items.${use}.name`)}</Label>
                  <p id={`${selectId}-help`} className="text-1 text-text-muted">{t(`uses.items.${use}.help`)}</p>
                  <select
                    id={selectId}
                    className={selectClass}
                    value={value}
                    aria-busy={pending[use] !== undefined}
                    aria-describedby={`${selectId}-help ${selectId}-note`}
                    onChange={(e) => change(use, e.target.value)}
                  >
                    <option value="">{account ? t("uses.default") : t("uses.defaultGuest")}</option>
                    {groups.map(({ place, provider, models, loading, locked }) =>
                      models.length || loading || locked ? (
                        <optgroup key={sourceKey(place, provider.id)} label={place === "device" ? t("uses.groupDevice", { provider: provider.label }) : t("uses.groupAccount", { provider: provider.label })}>
                          {models.map((model) => (
                            <option key={model.id} value={`${place}|${provider.id}:${model.id}`}>{model.label || model.id}</option>
                          ))}
                          {loading ? <option value={`${place}|${provider.id}:`} disabled>{t("uses.loadingModels")}</option> : null}
                          {locked ? <option value={`${place}|${provider.id}:`} disabled>{t("uses.unlockForModels")}</option> : null}
                        </optgroup>
                      ) : null,
                    )}
                    {orphan ? <option value={choiceValue(orphan)}>{orphan.model}</option> : null}
                  </select>
                  {fromDevice && pending[use] === undefined ? (
                    <p className="text-1 text-text-muted" data-own-key-use-where>
                      {fromAccount ? t("uses.deviceAndAccount") : t("uses.deviceOnly")}
                    </p>
                  ) : null}
                  <Note id={`${selectId}-note`} kind={pending[use] !== undefined ? "busy" : note?.kind}>
                    {pending[use] !== undefined ? t("uses.saving") : note?.text}
                  </Note>
                </li>
              );
            })}
          </ul>
          {groups(onAccount, onDevice).map(({ place, provider }) => {
            const list = lists[sourceKey(place, provider.id)];
            return list?.status === "error" ? (
              <div key={sourceKey(place, provider.id)} role="alert" className="flex flex-wrap items-center gap-2 text-1 text-text-secondary">
                <AlertCircle size={12} className="shrink-0 text-red-11" aria-hidden="true" />
                <span>{t("uses.modelsFailed", { provider: provider.label, message: list.message })}</span>
                <Button variant="outline" size="sm" onClick={() => retry(place, provider.id)}>{t("uses.retry")}</Button>
              </div>
            ) : null;
          })}
        </>
      ) : null}
    </section>
  );
};

/** Every connected key of both places, for the list of model errors. */
function groups(onAccount: OwnKeyProviderInfo[], onDevice: OwnKeyProviderInfo[]): Array<{ place: OwnKeyPlace; provider: OwnKeyProviderInfo }> {
  return [
    ...onAccount.map((provider) => ({ place: "account" as const, provider })),
    ...onDevice.map((provider) => ({ place: "device" as const, provider })),
  ];
}

// ─── Panel ───────────────────────────────────────────────────────────────────

/**
 * The panel, given what the server said about the account (null for a guest, who has none)
 * and what this browser holds.
 */
export const OwnAiKeysBody: React.FC<{ state: OwnKeysState | null; device: DeviceKeysState }> = ({ state, device }) => {
  const t = useTranslations("ownAiKeys");
  return (
    <div className="space-y-6 pb-4" data-own-ai-keys>
      <div className="space-y-2">
        <h3 className="flex items-center gap-2 text-2 font-medium text-text-primary"><KeyRound size={14} aria-hidden="true" /> {t("title")}</h3>
        <p className="text-1 text-text-muted">{state ? t("intro") : t("introGuest")}</p>
      </div>
      {state ? <AccountKeys state={state} t={t} /> : null}
      <DeviceKeys device={device} t={t} />
      <UsesSection account={state} device={device} t={t} />
      <p className="rounded-md border border-border p-3 text-1 text-text-secondary">{t("note")}</p>
      {state ? null : (
        <GuestSignupCard
          panel="own-ai-keys"
          icon={KeyRound}
          name={t("guest.name")}
          title={t("guest.title")}
          body={t("guest.body")}
          need={t("guest.need")}
        />
      )}
    </div>
  );
};

export const OwnAiKeysPanel: React.FC = () => {
  const t = useTranslations("ownAiKeys");
  const guest = useGuestSession();
  const state = useSyncExternalStore(subscribeOwnKeys, ownKeysStateSync, () => null);
  const device = useSyncExternalStore(subscribeDeviceKeys, deviceKeysStateSync, () => null);
  const [deviceRead, setDeviceRead] = useState(false);

  // Read again each time the tab opens: a key the provider refused since then shows as refused.
  // A guest has no account, so nothing is asked of the server for one.
  useEffect(() => {
    if (!guest) void loadOwnKeys(true);
  }, [guest]);
  // The vault is read from this browser only.
  useEffect(() => {
    let live = true;
    void loadDeviceKeys(true).then(() => {
      if (live) setDeviceRead(true);
    });
    return () => {
      live = false;
    };
  }, []);

  if (!device || !deviceRead || (!guest && !state)) {
    return (
      <p role="status" className="flex items-center gap-2 py-6 text-1 text-text-muted">
        <Loader2 size={14} className="animate-spin" aria-hidden="true" /> {t("loading")}
      </p>
    );
  }
  return <OwnAiKeysBody state={guest ? null : state} device={device} />;
};
