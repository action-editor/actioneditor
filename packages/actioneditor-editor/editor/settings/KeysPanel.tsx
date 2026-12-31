"use client";

import { ExternalLink, Globe, KeyRound, Loader2, LogIn, MonitorSmartphone, Server } from "lucide-react";
import { useTranslations } from "use-intl";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useSiteTexts } from "@/lib/i18n/use-site-texts";
import { COMPUTE_PROVIDER_INFO, type ComputeProviderId, isComputeProviderId, readKeyFields } from "@/lib/compute/providers";
import { chooseDeviceComputeConnection, DEVICE_COMPUTE_CHANGED, deleteDeviceComputeConnection, listAllDeviceComputeConnections, renameDeviceComputeConnection } from "@/lib/compute/device";
import { HfSignInReplaced } from "@/lib/compute/hf-oauth";
import {
	AI_KEY_PROVIDERS,
	KEYS_CHANGED_EVENT,
	type KeyGroup,
	type KeyOwner,
	type KeyRow,
	type KeyUse,
	type ServiceInput,
	keyInventory,
	keyLabel,
	NAMED_KEY_PROVIDERS,
	shareTargetProvider,
	siteHost,
	usageLine,
	type WorkflowInput,
} from "@/lib/keys/inventory";
import { KEY_NAME_MAX, type SaveAs } from "@/lib/keys/key-names";
import { chooseDeviceServiceKey, deleteDeviceServiceKey, listDeviceServiceKeys, renameDeviceServiceKey, saveDeviceServiceKey } from "@/lib/keys/device-service-keys";
import { SERVICE_KEYS, serviceKey } from "@/lib/keys/service-keys";
import { isShareableKey } from "@/lib/keys/shareable";
import type { KeySharedWithMe } from "@/lib/keys/shares";
import { isWorkflowBackendProvider, typedFields, WORKFLOW_FIELDS } from "@/lib/keys/workflow-fields";
import { listOwnKeyModels, removeOwnKey, saveOwnKey, saveOwnKeyUses, setOwnKeysState } from "@/lib/llm/own-keys/client";
import { defaultModelOf } from "@/lib/llm/own-keys/default-model";
import { chooseDeviceKey, listDeviceKeyModels, loadDeviceKeys, removeDeviceKey, renameDeviceKey, saveDeviceKey, saveDeviceKeyUses, subscribeDeviceKeys } from "@/lib/llm/own-keys/device";
import { isOwnKeyProviderId, type DeviceKeysState, type OwnKeyModel, type OwnKeysState, type OwnKeyUse } from "@/lib/llm/own-keys/uses";
import { openExternalUrl } from "../open-external-url";
import { getIntegration } from "@/integrations/index";
import { fieldLabel } from "../AiAccountsPanel";
import { connectComputeKey, connectHuggingFaceSignIn, makeDeviceBucketNow, readHfClientId } from "./compute-connect";
import { DeviceVaultDialogs, type VaultDialogMode } from "./DeviceVaultDialogs";
import { KeyShareControl, SharedWithMe } from "./KeySharing";
import { KEY_WANTED_EVENT, takeWantedKey } from "./open-keys";

/**
 * Settings → Keys: every key a person has, grouped by where it
 * is kept, because that decides what it can do (K1):
 *  - In this browser: the vault behind the master password; only this tab uses it.
 *  - On this site: sealed on the server; works with no tab open (queued jobs, HighLevel workflows).
 *  - On another site: a HighLevel scope whose workflows go to its own Action Editor site; that
 *    site keeps the keys and reports them here (read-only).
 * Each row says whose it is, what it is used for and how its work reaches the provider. One form
 * adds a key to any of the stores, and a personal key on the site can be shared with the HighLevel
 * location or agency without pasting it again (K2). A key on the site can also be shared with other
 * people (KeySharing.tsx), who choose in "Shared with you" to run their own work on it.
 *
 * A person may keep several keys of one kind in one place, each with a name (lib/keys/named.ts): one
 * is in use, and the form always adds beside what is there. Replacing is done on a key's own row.
 *
 * This is the one place a provider's key is typed. Every other screen (My GPU, Your own cloud
 * machine, Generate) uses what is saved here and links to it (open-keys.ts).
 *
 * The stores are unchanged (K6): this panel calls their own routes and vault helpers. No key ever
 * comes back to the page; a key typed here goes to its store once and is dropped from state.
 */

export interface KeysPanelHighLevel {
	locationId: string;
	companyId: string | null;
	/** HighLevel's signed SSO payload, sent as x-ghl-sso so the server knows who may change scope keys. */
	ssoPayload: string | null;
}

export interface KeysPanelProps {
	/** Inside a HighLevel location: its workflow keys are listed and may be added or shared. */
	highLevel?: KeysPanelHighLevel | null;
	/** A guest has no account: only keys in this browser. */
	guest?: boolean;
	className?: string;
}


interface ServerView {
	accountAi: OwnKeysState | null;
	accountCompute: Array<{ provider: string; method: string; hint: string; account: { name: string } | null; status: "ok" | "unchecked" | "needs_reconnect"; lastError: string | null; connection?: string; name?: string | null; inUse?: boolean }>;
	accountService?: ServiceInput[];
	sharedWithMe?: KeySharedWithMe[];
	highLevel: {
		backends: WorkflowInput[];
		canEditLocation: boolean;
		canEditCompany: boolean;
		hasAgency: boolean;
		remote: { site: string; ok: true; backends: WorkflowInput[] } | { site: string; ok: false; reason: "old_site" | "refused" | "unreachable" } | null;
	} | null;
}

type Keep = "browser" | "site";
/** What the Add form offers: one place, or the same key in both. */
type KeepChoice = Keep | "both";

const MACHINE_PROVIDERS: readonly ComputeProviderId[] = ["huggingface", "salad", "clore", "runpod", "modal", "aws"];
const OWN_USES: readonly OwnKeyUse[] = ["director", "clipping", "contentWriting", "svgGraphics"];

const primaryButton = "inline-flex items-center gap-1.5 text-2 font-semibold px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const plainButton = "inline-flex items-center gap-1.5 text-1 px-2.5 py-1 rounded-md border border-gray-a7 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";
const inputClass = "text-2 px-2 py-1.5 rounded-md border border-gray-a7 bg-gray-1 text-gray-12 w-full min-w-0";
const muted = "text-1 text-gray-11";

class Cancelled extends Error {}

async function vaultModule() {
	return import("../../services/secure-storage");
}

function errorText(e: unknown, fallback: string): string {
	return e instanceof Error && e.message ? e.message : fallback;
}

/** Adds, replaces or removes a service's key on the account (app/api/keys/service). */
async function callServiceKey(method: "PUT" | "DELETE", provider: string, key: string | null, failed: string, as: SaveAs = {}): Promise<void> {
	const res = await fetch(`/api/keys/service${method === "DELETE" ? `?provider=${encodeURIComponent(provider)}&connection=${encodeURIComponent(as.connection ?? "")}` : ""}`, {
		method,
		credentials: "include",
		...(key === null ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider, key, ...as }) }),
	});
	if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || failed);
}

/** What a row is called: its name, or the provider's. */
const titleOf = (row: KeyRow): string => row.named?.name ?? row.name ?? row.label;

export function KeysPanel({ highLevel = null, guest = false, className = "" }: KeysPanelProps) {
	const t = useSiteTexts(useTranslations("keys"));
	const tWf = useTranslations("highLevelWorkflows");
	const tAccounts = useTranslations("aiAccounts");
	const formId = useId();
	const [server, setServer] = useState<ServerView | null>(null);
	const [device, setDevice] = useState<DeviceKeysState | null>(null);
	const [deviceCompute, setDeviceCompute] = useState(() => listAllDeviceComputeConnections());
	const [deviceService, setDeviceService] = useState<ServiceInput[]>([]);
	const [loading, setLoading] = useState(!guest);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
	const [confirming, setConfirming] = useState<string | null>(null);
	const host = typeof window === "undefined" ? "" : window.location.host;
	// This site's Hugging Face app, read up front so the sign-in popup opens on the click itself.
	const [hfClientId, setHfClientId] = useState<string | null>(null);
	useEffect(() => {
		let alive = true;
		void readHfClientId(!guest).then((id) => alive && setHfClientId(id));
		return () => {
			alive = false;
		};
	}, [guest]);

	// ─── Reading ───────────────────────────────────────────────────────────────

	const query = useMemo(() => {
		if (!highLevel) return "";
		const qs = new URLSearchParams({ locationId: highLevel.locationId });
		if (highLevel.companyId) qs.set("companyId", highLevel.companyId);
		return `?${qs.toString()}`;
	}, [highLevel]);

	const ssoHeaders = useCallback((): Record<string, string> => (highLevel?.ssoPayload ? { "x-ghl-sso": highLevel.ssoPayload } : {}), [highLevel]);

	const loadServer = useCallback(async () => {
		if (guest) return;
		setLoadError(null);
		try {
			const res = await fetch(`/api/keys${query}`, { credentials: "include", headers: ssoHeaders(), cache: "no-store" });
			if (!res.ok) throw new Error(t("loadFailed", { status: res.status }));
			const view = (await res.json()) as ServerView;
			setServer(view);
			if (view.accountAi) setOwnKeysState(view.accountAi);
		} catch (e) {
			setLoadError(errorText(e, t("loadFailed", { status: 0 })));
		} finally {
			setLoading(false);
		}
	}, [guest, query, ssoHeaders, t]);

	useEffect(() => {
		void loadServer();
		// A HeyGen or Higgsfield key saved on its card below ends the use of a shared one.
		const onAccounts = (e: Event) => {
			if ((e as CustomEvent<{ from?: string } | null>).detail?.from === "ai-accounts") void loadServer();
		};
		window.addEventListener(KEYS_CHANGED_EVENT, onAccounts);
		return () => window.removeEventListener(KEYS_CHANGED_EVENT, onAccounts);
	}, [loadServer]);

	useEffect(() => {
		let alive = true;
		const reread = () => {
			void loadDeviceKeys().then((s) => alive && setDevice(s)).catch(() => undefined);
			void vaultModule().then(listDeviceServiceKeys).then((s) => alive && setDeviceService(s)).catch(() => undefined);
		};
		reread();
		const off = subscribeDeviceKeys(reread);
		const rereadCompute = () => setDeviceCompute(listAllDeviceComputeConnections());
		window.addEventListener(DEVICE_COMPUTE_CHANGED, rereadCompute);
		window.addEventListener("storage", rereadCompute);
		return () => {
			alive = false;
			off();
			window.removeEventListener(DEVICE_COMPUTE_CHANGED, rereadCompute);
			window.removeEventListener("storage", rereadCompute);
		};
	}, []);

	const groups: KeyGroup[] = useMemo(
		() =>
			keyInventory({
				deviceAi: device ? { providers: device.providers, uses: device.uses, unlocked: device.unlocked } : null,
				deviceCompute: deviceCompute.map((c) => ({ ...c, inUse: !c.parked })),
				deviceService: deviceService.map((s) => ({ ...s, locked: device?.unlocked === false })),
				accountService: server?.accountService ?? null,
				accountAi: server?.accountAi ?? null,
				accountCompute: server?.accountCompute ?? null,
				sharedWithMe: server?.sharedWithMe ?? null,
				workflow: server?.highLevel?.backends ?? null,
				remote: server?.highLevel?.remote?.ok ? { site: server.highLevel.remote.site, backends: server.highLevel.remote.backends } : null,
			}),
		[device, deviceCompute, deviceService, server],
	);

	const aiKeyPages = useMemo(() => Object.fromEntries((device?.providers ?? server?.accountAi?.providers ?? []).map((p) => [p.id, p.keyUrl])), [device, server]);

	const hl = server?.highLevel ?? null;
	const mayEdit = (owner: KeyOwner) => owner === "me" || (owner === "location" ? !!hl?.canEditLocation : owner === "company" ? !!hl?.canEditCompany && !!hl?.hasAgency : false);

	// ─── The vault: opened before anything that reads or writes this browser's keys ──────────────

	const [vaultDialog, setVaultDialog] = useState<VaultDialogMode | null>(null);
	const vaultWaiting = useRef<((opened: boolean) => void) | null>(null);
	const askVault = useCallback((mode: VaultDialogMode) => {
		vaultWaiting.current?.(false);
		return new Promise<boolean>((resolve) => {
			vaultWaiting.current = resolve;
			setVaultDialog(mode);
		});
	}, []);
	const vaultDone = useCallback((opened: boolean) => {
		setVaultDialog(null);
		const resolve = vaultWaiting.current;
		vaultWaiting.current = null;
		resolve?.(opened);
	}, []);
	const ensureVaultOpen = useCallback(async () => {
		const now = await loadDeviceKeys(true);
		if (now.unlocked) return;
		if (!(await askVault(now.passwordSet ? "unlock" : "setup"))) throw new Cancelled();
	}, [askVault]);

	// ─── Changing ──────────────────────────────────────────────────────────────

	const changed = useCallback(async () => {
		await loadServer();
		setDevice(await loadDeviceKeys(true).catch(() => null));
		setDeviceCompute(listAllDeviceComputeConnections());
		setDeviceService(await vaultModule().then(listDeviceServiceKeys).catch(() => []));
		window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
	}, [loadServer]);

	const run = useCallback(
		async (key: string, fn: () => Promise<string | null | void>, done: string) => {
			setBusy(key);
			setNote(null);
			let replaced = false;
			try {
				// What went wrong after the key itself was kept (its Hugging Face bucket), said beside the result.
				const warning = await fn();
				await changed();
				setNote({ kind: warning ? "error" : "ok", text: warning ? `${done} ${warning}` : done });
			} catch (e) {
				// An earlier sign-in that a newer one took over: the newer one is still busy.
				replaced = e instanceof HfSignInReplaced;
				if (!replaced && !(e instanceof Cancelled)) setNote({ kind: "error", text: errorText(e, t("failed")) });
			} finally {
				if (!replaced) setBusy(null);
			}
		},
		[changed, t],
	);

	const putWorkflow = useCallback(
		async (
			scope: "location" | "company",
			provider: string,
			values: Record<string, unknown> | null,
			/** A named key: an existing one by its id, or a new one by its name. */
			which: { keyId?: string; name?: string } = {},
		) => {
			const res = await fetch(`/api/highlevel-workflows/settings${query}`, {
				method: "PUT",
				credentials: "include",
				headers: { "Content-Type": "application/json", ...ssoHeaders() },
				body: JSON.stringify({ scope, backend: { provider, values, ...which } }),
			});
			const j = (await res.json().catch(() => ({}))) as { error?: string };
			if (res.ok) return;
			// The key may be gone or new all the same, with something its provider did not confirm.
			await changed().catch(() => undefined);
			throw new Error(j.error || t("failed"));
		},
		[changed, query, ssoHeaders, t],
	);

	const renameKey = (row: KeyRow, name: string) =>
		run(
			`${row.id}:rename`,
			async () => {
				if (!row.named) return;
				const res = await fetch(`/api/highlevel-workflows/settings${query}`, {
					method: "PUT",
					credentials: "include",
					headers: { "Content-Type": "application/json", ...ssoHeaders() },
					body: JSON.stringify({ scope: row.owner, rename: { provider: row.provider, keyId: row.named.id, name } }),
				});
				const j = (await res.json().catch(() => ({}))) as { error?: string };
				if (!res.ok) throw new Error(j.error || t("failed"));
			},
			t("named.renamed", { name }),
		);

	const replaceKey = (row: KeyRow, secret: string) =>
		run(
			`${row.id}:replace`,
			async () => {
				if (!row.named || row.owner === "me" || !isWorkflowBackendProvider(row.provider)) return;
				await putWorkflow(row.owner, row.provider, { [WORKFLOW_FIELDS[row.provider][0].name]: secret }, { keyId: row.named.id });
			},
			t("named.replaced", { name: row.named?.name ?? row.label }),
		);

	const callAccount = async (method: "PUT" | "PATCH" | "DELETE", path: string, body?: unknown) => {
		const res = await fetch(path, { method, credentials: "include", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
		if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || t("failed"));
	};

	// ─── Several keys of one kind (lib/keys/named.ts) ──────────────────────────

	const chooseKey = (row: KeyRow) =>
		run(
			`${row.id}:choose`,
			async () => {
				const { provider, connection } = row;
				let warning: string | null = null;
				if (row.store === "device-ai" && isOwnKeyProviderId(provider)) await chooseDeviceKey(provider, connection);
				else if (row.store === "device-service") await chooseDeviceServiceKey(await vaultModule(), provider, connection);
				else if (row.store === "device-compute" && isComputeProviderId(provider)) {
					if (provider === "huggingface") await ensureVaultOpen();
					chooseDeviceComputeConnection(provider, connection);
					const reason = provider === "huggingface" ? await makeDeviceBucketNow(await vaultModule(), hfClientId) : null;
					if (reason) warning = t("bucketFailed", { reason });
				} else await callAccount("PATCH", "/api/keys", { provider, connection, use: true });
				// The next job asks again whose Hugging Face it runs on.
				(await import("../../services/hf-studio-runner")).forgetHfStudioReady();
				return warning;
			},
			t("mine.nowUsing", { name: titleOf(row) }),
		);

	const renameOwn = (row: KeyRow, name: string) =>
		run(
			`${row.id}:rename`,
			async () => {
				const { provider, connection } = row;
				if (row.store === "device-ai" && isOwnKeyProviderId(provider)) await renameDeviceKey(provider, connection, name);
				else if (row.store === "device-service") await renameDeviceServiceKey(await vaultModule(), provider, connection, name);
				else if (row.store === "device-compute" && isComputeProviderId(provider)) renameDeviceComputeConnection(provider, connection, name);
				else await callAccount("PATCH", "/api/keys", { provider, connection, name });
			},
			t("mine.renamed", { name }),
		);

	/** What a personal key is made of, to type a new one behind the same name. */
	const ownFields = (row: KeyRow): KeyField[] => {
		if (isComputeProviderId(row.provider)) return COMPUTE_PROVIDER_INFO[row.provider].keyFields.map((f) => ({ name: f.name, label: f.label, secret: f.secret, optional: f.optional }));
		const media = getIntegration(row.provider)?.provider;
		if (media) return media.credentialFields.map((f) => ({ name: f.key, label: fieldLabel(tAccounts, row.provider, f), secret: f.secret }));
		return [{ name: "apiKey", label: t("named.newKey"), secret: true }];
	};

	const replaceOwn = (row: KeyRow, values: Record<string, string>) =>
		run(
			`${row.id}:replace`,
			async () => {
				if (row.store === "account-service" && !serviceKey(row.provider)) {
					await callAccount("PUT", "/api/user/provider-credentials", { provider: row.provider, secrets: values, connection: row.connection });
					return null;
				}
				if (row.place === "browser") await ensureVaultOpen();
				return keepOwnKey(row.provider, row.place === "browser" ? "browser" : "site", values, { connection: row.connection });
			},
			t("mine.replaced", { name: titleOf(row) }),
		);

	/** Checks a key and keeps it in one place. What went wrong after it was kept, or null. The vault is open already. */
	const keepOwnKey = async (provider: string, place: Keep, values: Record<string, string>, as: SaveAs): Promise<string | null> => {
		const service = serviceKey(provider);
		if (!service && !isOwnKeyProviderId(provider)) {
			const fields = isComputeProviderId(provider) ? readKeyFields(provider, values) : null;
			if (!fields || !isComputeProviderId(provider)) throw new Error(t("failed"));
			if (!fields.ok) throw new Error(t("checkField", { field: fields.field }));
			const { bucketError } = await connectComputeKey({ provider, values: fields.values, keep: place === "browser" ? "device" : "account", hfClientId, as, failed: t("failed") });
			return bucketError ? t("bucketFailed", { reason: bucketError }) : null;
		}
		const key = String(values.apiKey ?? "");
		if (service) {
			if (place === "browser") await saveDeviceServiceKey(await vaultModule(), service, key, as);
			else await callServiceKey("PUT", provider, key, t("failed"), as);
		} else if (isOwnKeyProviderId(provider)) {
			if (place === "browser") await saveDeviceKey(provider, key, as);
			else setOwnKeysState(await saveOwnKey(provider, key, as));
		}
		return null;
	};

	const personal = groups.flatMap((g) => g.rows).filter((r) => r.owner === "me" && r.sharedBy === undefined);
	const othersLike = (row: KeyRow) => personal.filter((r) => r.store === row.store && r.provider === row.provider && r.id !== row.id);

	const remove = (row: KeyRow) =>
		run(
			row.id,
			async () => {
				if (row.store === "device-ai" && isOwnKeyProviderId(row.provider)) {
					await ensureVaultOpen();
					await removeDeviceKey(row.provider, row.connection);
				} else if (row.store === "device-compute" && isComputeProviderId(row.provider)) {
					await ensureVaultOpen();
					await deleteDeviceComputeConnection(await vaultModule(), row.provider, undefined, row.connection);
				} else if (row.store === "device-service") {
					await ensureVaultOpen();
					await deleteDeviceServiceKey(await vaultModule(), row.provider, row.connection);
				} else if (row.store === "account-service") {
					if (serviceKey(row.provider)) await callServiceKey("DELETE", row.provider, null, t("failed"), { connection: row.connection });
					else await callAccount("DELETE", `/api/user/provider-credentials?provider=${encodeURIComponent(row.provider)}&connection=${encodeURIComponent(row.connection)}`);
				} else if (row.store === "account-ai" && isOwnKeyProviderId(row.provider)) {
					setOwnKeysState(await removeOwnKey(row.provider, row.connection));
				} else if (row.store === "account-compute") {
					await callAccount("DELETE", `/api/user/compute-connections?provider=${encodeURIComponent(row.provider)}&connection=${encodeURIComponent(row.connection)}`);
				} else if (row.store === "workflow" && row.owner !== "me") {
					await putWorkflow(row.owner, row.provider, null, row.named ? { keyId: row.named.id } : {});
				}
			},
			t("removed", { name: titleOf(row) }),
		);

	const share = (row: KeyRow, to: "location" | "company") =>
		run(
			`${row.id}:share:${to}`,
			async () => {
				const res = await fetch(`/api/keys${query}`, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json", ...ssoHeaders() },
					body: JSON.stringify({ share: { provider: row.provider, connection: row.connection, to } }),
				});
				const j = (await res.json().catch(() => ({}))) as { error?: string };
				if (!res.ok) throw new Error(j.error || t("failed"));
			},
			to === "location" ? t("linkedLocation", { name: titleOf(row) }) : t("linkedAgency", { name: titleOf(row) }),
		);

	// Stops a location's or the agency's workflows running on this person's key; the key itself stays.
	const unlink = (row: KeyRow, from: "location" | "company") =>
		run(`${row.id}:share:${from}`, () => putWorkflow(from, row.provider, null), from === "location" ? t("unlinkedLocation", { name: row.label }) : t("unlinkedAgency", { name: row.label }));

	const toggleUse = (row: KeyRow, use: OwnKeyUse, on: boolean) =>
		run(
			`${row.id}:use:${use}`,
			async () => {
				if (!isOwnKeyProviderId(row.provider)) return;
				const provider = row.provider;
				// Claude starts on its newest Opus, other providers on the first model they list; "Choose models" picks another.
				const firstModel = async () => {
					const models = row.store === "device-ai" ? await listDeviceKeyModels(provider) : await listOwnKeyModels(provider);
					const model = defaultModelOf(provider, models);
					if (!model) throw new Error(t("noModels", { name: row.label }));
					return model;
				};
				if (row.store === "device-ai") {
					await ensureVaultOpen();
					await saveDeviceKeyUses({ [use]: on ? { provider, model: await firstModel() } : null });
				} else {
					setOwnKeysState(await saveOwnKeyUses({ [use]: on ? { provider, model: await firstModel() } : null }));
				}
			},
			t("usesSaved"),
		);

	// ─── Models: one per job, for each AI key ────────────────────────────────────

	/** The models a row's key can use: through the server for a key kept here or a workflow's, from the vault for this browser's. */
	const loadRowModels = useCallback(
		async (row: KeyRow): Promise<OwnKeyModel[]> => {
			if (!isOwnKeyProviderId(row.provider)) return [];
			if (row.store === "workflow") {
				const res = await fetch(`/api/highlevel-workflows/settings${query}&models=${encodeURIComponent(row.provider)}&scope=${row.owner}${row.named ? `&keyId=${row.named.id}` : ""}`, {
					credentials: "include",
					headers: ssoHeaders(),
					cache: "no-store",
				});
				const j = (await res.json().catch(() => ({}))) as { models?: OwnKeyModel[]; error?: string };
				if (!res.ok || !Array.isArray(j.models)) throw new Error(j.error || t("failed"));
				return j.models;
			}
			if (row.store === "device-ai") {
				await ensureVaultOpen();
				return listDeviceKeyModels(row.provider);
			}
			return listOwnKeyModels(row.provider);
		},
		[ensureVaultOpen, query, ssoHeaders, t],
	);

	const saveRowModel = (row: KeyRow, job: string, model: string | null) =>
		run(
			`${row.id}:model:${job}`,
			async () => {
				if (!isOwnKeyProviderId(row.provider)) return;
				if (row.store === "workflow") {
					const res = await fetch(`/api/highlevel-workflows/settings${query}`, {
						method: "PUT",
						credentials: "include",
						headers: { "Content-Type": "application/json", ...ssoHeaders() },
						body: JSON.stringify({ scope: row.owner, model: { provider: row.provider, job, model, keyId: row.named?.id ?? null } }),
					});
					const j = (await res.json().catch(() => ({}))) as { error?: string };
					if (!res.ok) throw new Error(j.error || t("failed"));
					return;
				}
				if (!model || !OWN_USES.includes(job as OwnKeyUse)) return;
				const choice = { [job]: { provider: row.provider, model } };
				if (row.store === "device-ai") {
					await ensureVaultOpen();
					await saveDeviceKeyUses(choice);
				} else {
					setOwnKeysState(await saveOwnKeyUses(choice));
				}
			},
			t("models.saved"),
		);

	const numbers = useMemo(() => new Intl.NumberFormat(), []);

	// ─── Drawing ───────────────────────────────────────────────────────────────

	const groupTitle = (g: KeyGroup) => (g.place === "browser" ? t("groups.browser") : g.place === "site" ? t("groups.site", { host }) : t("groups.otherSite", { host: siteHost(g.site) }));
	const groupIntro = (g: KeyGroup) => (g.place === "browser" ? t("groups.browserIntro") : g.place === "site" ? t("groups.siteIntro") : t("groups.otherSiteIntro", { host: siteHost(g.site) }));
	const GroupIcon = ({ g }: { g: KeyGroup }) => (g.place === "browser" ? <MonitorSmartphone size={14} aria-hidden="true" /> : g.place === "site" ? <Server size={14} aria-hidden="true" /> : <Globe size={14} aria-hidden="true" />);

	const ownerText = (o: KeyOwner) => (o === "me" ? t("owner.me") : o === "location" ? t("owner.location") : t("owner.company"));
	const runsOnText = (row: KeyRow) => t(`runsOn.${row.runsOn}`, { provider: row.label, host: siteHost(row.site) || host });
	const usesLabel = (u: KeyUse) => t(`uses.${u}`);

	const rowLine = (row: KeyRow) => {
		const shareTo = shareTargetProvider(row);
		const hasLocation = (p: string) => !!hl?.backends.some((b) => b.scope === "location" && b.provider === p && !b.keyId);
		const hasAgency = (p: string) => !!hl?.backends.some((b) => b.scope === "company" && b.provider === p && !b.keyId);
		const ownChoices = (row.store === "device-ai" || row.store === "account-ai") && row.pausedFor === undefined && row.inUse;
		const ownOnSite = (row.store === "account-ai" || row.store === "account-compute" || row.store === "account-service") && row.sharedBy === undefined;
		const mine = row.owner === "me" && row.sharedBy === undefined;
		const others = mine ? othersLike(row) : [];
		return (
			<li key={row.id} className="space-y-1.5 rounded-md border border-gray-a6 p-3" data-key-row={row.id}>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2 text-gray-12">
						<KeyRound size={13} aria-hidden="true" className="text-gray-11" />
						<strong className="font-medium">{titleOf(row)}</strong>
						{titleOf(row) !== row.label ? <span className={muted}>{row.label}</span> : null}
						{row.hint ? <span className="font-mono text-1 text-gray-11">{row.hint}</span> : null}
						{row.account ? <span className={muted}>{row.account}</span> : null}
						<span className="rounded-full bg-gray-a3 px-2 py-0.5 text-1 text-gray-12">{row.sharedBy === undefined ? ownerText(row.owner) : t("sharing.by", { name: row.sharedBy })}</span>
						{row.status !== "ok" ? (
							<span className={`text-1 ${row.status === "refused" ? "text-red-11" : "text-amber-11"}`}>{t(`status.${row.status}`)}</span>
						) : null}
						{others.length && row.pausedFor === undefined ? (
							<span className={`rounded-full px-2 py-0.5 text-1 ${row.inUse ? "bg-gray-a3 text-gray-12" : "border border-gray-a7 text-gray-11"}`} data-key-in-use={row.inUse}>
								{row.inUse ? t("sharing.inUse") : t("mine.notInUse")}
							</span>
						) : null}
						{row.replaced ? <span className="text-1 text-amber-11">{t("replaced")}</span> : null}
						{row.linked ? (
							<span className="text-1 text-gray-11" data-key-linked>
								{row.linked.you ? t("linkedYours") : row.linked.name ? t("linkedTheirs", { name: row.linked.name }) : t("linkedSomeone")}
							</span>
						) : null}
					</span>
					{row.store !== "remote" && mayEdit(row.owner) && row.sharedBy === undefined ? (
						confirming === row.id ? (
							<span className="flex items-center gap-1.5">
								<span className={muted}>{row.linked ? t("stopLinkedAsk") : row.named ? t("named.removeAsk") : others.length && row.inUse ? t("mine.removeAsk") : t("removeAsk")}</span>
								<button type="button" className={plainButton} disabled={busy !== null} onClick={() => { setConfirming(null); void remove(row); }}>
									{t("removeYes")}
								</button>
								<button type="button" className={plainButton} onClick={() => setConfirming(null)}>
									{t("removeNo")}
								</button>
							</span>
						) : (
							<button type="button" className={plainButton} disabled={busy !== null} onClick={() => setConfirming(row.id)} aria-label={t("removeLabel", { name: titleOf(row), owner: ownerText(row.owner) })}>
								{busy === row.id ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
								{row.linked ? t("stopLinked") : t("remove")}
							</button>
						)
					) : null}
				</div>
				{ownChoices ? (
					<fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<legend className={`${muted} float-left mr-2`}>{t("usedFor")}</legend>
						{OWN_USES.map((u) => {
							const on = row.uses.includes(u as KeyUse);
							return (
								<label key={u} className="flex items-center gap-1 text-1 text-gray-12">
									<input type="checkbox" checked={on} disabled={busy !== null} onChange={(e) => void toggleUse(row, u, e.target.checked)} />
									{usesLabel(u as KeyUse)}
								</label>
							);
						})}
					</fieldset>
				) : !row.inUse ? (
					<div className="flex flex-wrap items-center gap-2" data-key-parked>
						<button type="button" className={plainButton} disabled={busy !== null} onClick={() => void chooseKey(row)} aria-label={`${t("sharing.use")}: ${titleOf(row)}`}>
							{busy === `${row.id}:choose` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
							{t("sharing.use")}
						</button>
						<p className={muted}>{t("mine.parked")}</p>
					</div>
				) : row.pausedFor !== undefined ? (
					<p className={muted} data-key-paused>
						{row.provider === "huggingface" ? t("sharing.pausedHf", { name: row.pausedFor }) : t("sharing.paused", { name: row.pausedFor })}
					</p>
				) : (
					<p className={muted}>
						{t("usedFor")} {row.uses.map(usesLabel).join(" · ")}
					</p>
				)}
				<p className={muted}>{runsOnText(row)}</p>
				{row.named ? <p className={muted}>{t("named.note")}</p> : null}
				{row.named && row.store === "workflow" && mayEdit(row.owner) ? (
					<NamedKeyActions key={row.named.name} name={row.named.name} fields={[{ name: "key", label: t("named.newKey"), secret: true }]} busy={busy !== null} t={t} onRename={(name) => void renameKey(row, name)} onReplace={(v) => void replaceKey(row, v.key ?? "")} />
				) : null}
				{mine ? (
					<NamedKeyActions key={row.name ?? ""} name={row.name ?? ""} title={titleOf(row)} fields={ownFields(row)} busy={busy !== null} t={t} onRename={(name) => void renameOwn(row, name)} onReplace={(v) => void replaceOwn(row, v)} />
				) : null}
				{row.models ? (
					<ModelChoices
						row={row}
						models={row.models}
						editable={mayEdit(row.owner) && row.status !== "refused"}
						busy={busy !== null}
						t={t}
						load={() => loadRowModels(row)}
						onSave={(job, model) => void saveRowModel(row, job, model)}
					/>
				) : null}
				{row.usage ? (
					<p className={muted} data-key-usage>
						{t(usageLine(row.usage), { calls: row.usage.calls, input: numbers.format(row.usage.inputTokens), output: numbers.format(row.usage.outputTokens) })}
					</p>
				) : null}
				{row.message ? <p className="text-1 text-red-11">{row.message}</p> : null}
				{row.runsWorkflowsFor.length ? (
					<p className="text-1 text-gray-12" data-key-runs-workflows>
						{row.runsWorkflowsFor.includes("company") && row.runsWorkflowsFor.includes("location")
							? t("runsWorkflowsBoth")
							: row.runsWorkflowsFor.includes("company")
								? t("runsWorkflowsAgency")
								: t("runsWorkflowsLocation")}
					</p>
				) : null}
				{ownOnSite && isShareableKey(row.provider) ? <KeyShareControl provider={row.provider} connection={row.connection} keyName={row.name} name={row.label} /> : null}
				{shareTo && hl ? (
					<div className="flex flex-wrap gap-2">
						{hl.canEditLocation ? (
							row.runsWorkflowsFor.includes("location") ? (
								<button type="button" className={plainButton} disabled={busy !== null} onClick={() => void unlink(row, "location")}>
									{busy === `${row.id}:share:location` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
									{t("unlinkLocation")}
								</button>
							) : (
								<button type="button" className={plainButton} disabled={busy !== null} onClick={() => void share(row, "location")}>
									{busy === `${row.id}:share:location` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
									{hasLocation(shareTo) ? t("linkLocationReplace") : t("linkLocation")}
								</button>
							)
						) : null}
						{hl.canEditCompany && hl.hasAgency ? (
							row.runsWorkflowsFor.includes("company") ? (
								<button type="button" className={plainButton} disabled={busy !== null} onClick={() => void unlink(row, "company")}>
									{busy === `${row.id}:share:company` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
									{t("unlinkAgency")}
								</button>
							) : (
								<button type="button" className={plainButton} disabled={busy !== null} onClick={() => void share(row, "company")}>
									{busy === `${row.id}:share:company` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
									{hasAgency(shareTo) ? t("linkAgencyReplace") : t("linkAgency")}
								</button>
							)
						) : null}
					</div>
				) : null}
			</li>
		);
	};

	return (
		<section className={`space-y-4 ${className}`} aria-labelledby={`${formId}-title`} data-keys-panel>
			<div className="space-y-1">
				<h3 id={`${formId}-title`} className="text-2 font-medium text-gray-12">
					{t("title")}
				</h3>
				<p className={muted}>{t("intro")}</p>
			</div>

			{note ? (
				<p role={note.kind === "error" ? "alert" : "status"} className={`text-1 ${note.kind === "error" ? "text-red-11" : "text-green-11"}`}>
					{note.text}
				</p>
			) : null}
			{loadError ? (
				<p role="alert" className="text-1 text-red-11">
					{loadError}
				</p>
			) : null}
			{loading ? (
				<p className={`${muted} flex items-center gap-1.5`}>
					<Loader2 size={12} className="animate-spin" aria-hidden="true" /> {t("loading")}
				</p>
			) : null}

			{groups
				.filter((g) => !(guest && g.place !== "browser"))
				.map((g) => (
					<div key={`${g.place}:${g.site ?? ""}`} className="space-y-2" data-keys-group={g.place}>
						<h4 className="flex items-center gap-2 text-2 font-medium text-gray-12">
							<GroupIcon g={g} /> {groupTitle(g)}
						</h4>
						<p className={muted}>{groupIntro(g)}</p>
						{g.rows.length ? <ul className="space-y-2">{g.rows.map(rowLine)}</ul> : <p className={muted}>{t("none")}</p>}
						{g.place === "other-site" && g.site ? (
							<p className={muted}>
								{t("otherSiteChange", { host: siteHost(g.site) })}{" "}
								<a href={g.site} target="_blank" rel="noreferrer" className="underline">
									{siteHost(g.site)}
								</a>
							</p>
						) : null}
					</div>
				))}

			<SharedWithMe
				keys={server?.sharedWithMe ?? []}
				busy={busy}
				run={(key, fn, done) =>
					run(
						key,
						async () => {
							await fn();
							// The next job asks again whose Hugging Face it runs on.
							(await import("../../services/hf-studio-runner")).forgetHfStudioReady();
						},
						done,
					)
				}
			/>

			{hl?.remote && !hl.remote.ok ? (
				<p className="text-1 text-amber-11" data-keys-remote-error>
					{t(`remote.${hl.remote.reason}`, { host: siteHost(hl.remote.site) })}
				</p>
			) : null}

			<div className="space-y-1 rounded-md bg-gray-a2 p-3">
				<p className="text-1 font-medium text-gray-12">{t("whichAnswers")}</p>
				<p className={muted}>{t("whichOwn")}</p>
				{highLevel ? <p className={muted}>{t("whichWorkflows")}</p> : <p className={muted}>{t("workflowsElsewhere")}</p>}
				<p className={muted}>{t("machines")}</p>
			</div>

			<AddKeyForm
				guest={guest}
				host={host}
				canLocation={!!hl?.canEditLocation}
				canCompany={!!hl?.canEditCompany && !!hl?.hasAgency}
				busy={busy !== null}
				aiKeyPages={aiKeyPages}
				hfClientId={hfClientId}
				signingIn={busy === "hf-sign-in"}
				has={(provider, place) => personal.some((r) => r.provider === provider && r.place === place)}
				onHuggingFaceSignIn={(keep, as) =>
					void run(
						"hf-sign-in",
						async () => {
							if (!hfClientId) return null;
							if (keep === "browser") await ensureVaultOpen();
							const { bucketError } = await connectHuggingFaceSignIn({ clientId: hfClientId, keep: keep === "browser" ? "device" : "account", as, failed: t("failed") });
							return bucketError ? t("bucketFailed", { reason: bucketError }) : null;
						},
						t("signedIn", { name: "Hugging Face" }),
					)
				}
				t={t}
				tWf={tWf}
				onSubmit={(input) =>
					run(
						"add",
						async () => {
							const { provider, owner, keep, values, name, use } = input;
							if (owner !== "me") {
								await putWorkflow(owner, provider, typedFields(values), name ? { name } : {});
								return;
							}
							const fields = isComputeProviderId(provider) ? readKeyFields(provider, values) : null;
							if (fields && !fields.ok) throw new Error(t("checkField", { field: fields.field }));
							// The vault first: closing its question must leave nothing half saved.
							if (keep !== "site") await ensureVaultOpen();
							// Beside whatever is there: a key already kept is never replaced from here.
							const keepIn = (place: Keep) => keepOwnKey(provider, place, values, { name, use });
							if (keep !== "both") return keepIn(keep);
							const warning = await keepIn("site");
							try {
								return (await keepIn("browser")) ?? warning;
							} catch (e) {
								// Kept on the site already: say which half is missing.
								return t("add.bothHalf", { reason: errorText(e, t("failed")) });
							}
						},
						t("added", { name: input.name || keyLabel(input.provider) }),
					)
				}
			/>

			<DeviceVaultDialogs mode={vaultDialog} onDone={vaultDone} />
		</section>
	);
}

type Translate = ReturnType<typeof useTranslations<"keys">>;

type ModelList = { status: "idle" | "loading" } | { status: "ready"; models: OwnKeyModel[] } | { status: "error"; message: string };

/**
 * The model an AI key answers each of its jobs with. Closed, one line says what each job uses; open,
 * a choice per job from the models the key can use (read from the provider when first opened). A
 * workflow job may also go back to the key's default.
 */
function ModelChoices({
	row,
	models,
	editable,
	busy,
	t,
	load,
	onSave,
}: {
	row: KeyRow;
	models: NonNullable<KeyRow["models"]>;
	editable: boolean;
	busy: boolean;
	t: Translate;
	load: () => Promise<OwnKeyModel[]>;
	onSave: (job: string, model: string | null) => void;
}) {
	const id = useId();
	const [open, setOpen] = useState(false);
	const [list, setList] = useState<ModelList>({ status: "idle" });
	const read = useCallback(() => {
		setList({ status: "loading" });
		load().then(
			(m) => setList({ status: "ready", models: m.filter((x) => x && typeof x.id === "string" && x.id) }),
			(e) => setList({ status: "error", message: errorText(e, t("failed")) }),
		);
	}, [load, t]);
	useEffect(() => {
		if (open && list.status === "idle") read();
	}, [open, list.status, read]);
	const label = (modelId: string | null) => {
		if (!modelId) return null;
		return list.status === "ready" ? (list.models.find((m) => m.id === modelId)?.label ?? modelId) : modelId;
	};
	const jobName = (job: string) => (job === "translation" ? t("models.translation") : t(`uses.${job as KeyUse}`));
	const shown = (model: string | null) =>
		model ? label(model) : models.defaultModel ? t("models.default", { model: label(models.defaultModel) ?? models.defaultModel }) : t("models.defaultUnknown");
	if (models.jobs.length === 0) return null;
	return (
		<div className="space-y-1.5" data-key-models={models.kind}>
			<p className="text-1 text-gray-12">
				<span className="text-gray-11">{t("models.title")} </span>
				{models.jobs.map((j) => `${jobName(j.job)}: ${shown(j.model)}`).join(" · ")}
				{editable ? (
					<>
						{" "}
						<button type="button" className="underline text-gray-11 hover:text-gray-12" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
							{open ? t("models.hide") : t("models.choose")}
						</button>
					</>
				) : null}
			</p>
			{open && editable ? (
				<div id={id} className="space-y-1.5 rounded-md bg-gray-a2 p-2">
					<p className={muted}>{models.kind === "workflow" ? t("models.workflowIntro") : t("models.ownIntro")}</p>
					{list.status === "loading" ? (
						<p className={`${muted} flex items-center gap-1.5`}>
							<Loader2 size={12} className="animate-spin" aria-hidden="true" /> {t("models.loading")}
						</p>
					) : null}
					{list.status === "error" ? (
						<p className="text-1 text-red-11" role="alert">
							{t("models.failed", { message: list.message })}{" "}
							<button type="button" className="underline" onClick={read}>
								{t("models.retry")}
							</button>
						</p>
					) : null}
					{list.status === "ready"
						? models.jobs.map((j) => {
								const selectId = `${id}-${j.job}`;
								const options = [...list.models];
								// A saved model the provider no longer lists stays visible, so the choice is not silently changed.
								if (j.model && !options.some((m) => m.id === j.model)) options.unshift({ id: j.model, label: j.model });
								return (
									<div key={j.job} className="flex flex-wrap items-center gap-2">
										<label htmlFor={selectId} className="w-28 text-1 text-gray-12">
											{jobName(j.job)}
										</label>
										<select
											id={selectId}
											className={`${inputClass} max-w-xs`}
											value={j.model ?? ""}
											disabled={busy}
											data-key-model-job={j.job}
											onChange={(e) => onSave(j.job, e.target.value || null)}
										>
											{models.kind === "workflow" ? (
												<option value="">{models.defaultModel ? t("models.default", { model: label(models.defaultModel) ?? models.defaultModel }) : t("models.defaultUnknown")}</option>
											) : null}
											{options.map((m) => (
												<option key={m.id} value={m.id}>
													{m.label || m.id}
												</option>
											))}
										</select>
									</div>
								);
							})
						: null}
					{list.status === "ready" && list.models.length === 0 ? <p className={muted}>{t("noModels", { name: row.label })}</p> : null}
				</div>
			) : null}
		</div>
	);
}

/** One thing a key is made of, as the forms ask for it. */
type KeyField = { name: string; label: string; secret: boolean; optional?: boolean };

/** A key's own two changes: its name, and the key behind it. What points at it follows both. */
function NamedKeyActions({
	name,
	title = name,
	fields,
	busy,
	t,
	onRename,
	onReplace,
}: {
	/** "" for a personal key without a name. */
	name: string;
	/** What the row is called: each button's label is its own words, then this. */
	title?: string;
	fields: KeyField[];
	busy: boolean;
	t: Translate;
	onRename: (name: string) => void;
	onReplace: (values: Record<string, string>) => void;
}) {
	const [open, setOpen] = useState<"rename" | "replace" | null>(null);
	const [values, setValues] = useState<Record<string, string>>({});
	const start = (what: "rename" | "replace") => {
		setValues(what === "rename" ? { name } : {});
		setOpen(what);
	};
	if (!open) {
		return (
			<div className="flex flex-wrap gap-2">
				<button type="button" className={plainButton} disabled={busy} onClick={() => start("replace")} aria-label={`${t("named.replace")}: ${title}`}>
					{t("named.replace")}
				</button>
				<button type="button" className={plainButton} disabled={busy} onClick={() => start("rename")} aria-label={`${name ? t("named.rename") : t("mine.giveName")}: ${title}`}>
					{name ? t("named.rename") : t("mine.giveName")}
				</button>
			</div>
		);
	}
	const shown: KeyField[] = open === "rename" ? [{ name: "name", label: name ? t("named.newName") : t("mine.name"), secret: false }] : fields;
	return (
		<form
			className="flex flex-wrap items-end gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				const typed = Object.fromEntries(shown.map((f) => [f.name, (values[f.name] ?? "").trim()]).filter(([, v]) => v));
				if (shown.some((f) => !f.optional && !typed[f.name])) return;
				setOpen(null);
				setValues({});
				if (open === "rename") onRename(typed.name);
				else onReplace(typed);
			}}
		>
			{shown.map((f) => (
				<label key={f.name} className="grid gap-1 text-1 text-gray-12">
					{f.label}
					<input
						className={inputClass}
						type={f.secret ? "password" : "text"}
						autoComplete="off"
						maxLength={open === "rename" ? KEY_NAME_MAX : undefined}
						required={!f.optional}
						value={values[f.name] ?? ""}
						onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
					/>
				</label>
			))}
			<button type="submit" className={primaryButton} disabled={busy}>
				{t("named.save")}
			</button>
			<button type="button" className={plainButton} onClick={() => setOpen(null)}>
				{t("named.cancel")}
			</button>
		</form>
	);
}

type TranslateWf = ReturnType<typeof useTranslations<"highLevelWorkflows">>;

interface AddInput {
	provider: string;
	owner: KeyOwner;
	keep: KeepChoice;
	values: Record<string, string>;
	/** What the key is called. Empty: a location's or an agency's default key; a personal key gets a name beside others. */
	name: string;
	/** A personal key added beside others: work runs on it from now on. */
	use: boolean;
}

/** One form for every store: provider, whose, where kept, then what that store asks for. */
function AddKeyForm({
	guest,
	host,
	canLocation,
	canCompany,
	busy,
	aiKeyPages,
	hfClientId,
	signingIn,
	has,
	onHuggingFaceSignIn,
	t,
	tWf,
	onSubmit,
}: {
	guest: boolean;
	host: string;
	canLocation: boolean;
	canCompany: boolean;
	busy: boolean;
	/** Where each AI provider hands out keys, by provider id (from the provider's own record). */
	aiKeyPages: Readonly<Record<string, string>>;
	hfClientId: string | null;
	signingIn: boolean;
	/** The person keeps a key of this kind there already. */
	has: (provider: string, place: Keep) => boolean;
	onHuggingFaceSignIn: (keep: Keep, as: SaveAs) => void;
	t: Translate;
	tWf: TranslateWf;
	onSubmit: (input: AddInput) => Promise<void>;
}) {
	const id = useId();
	const [provider, setProvider] = useState<string>("anthropic");
	const [owner, setOwner] = useState<KeyOwner>("me");
	const [keep, setKeep] = useState<KeepChoice>(guest ? "browser" : "site");
	const [values, setValues] = useState<Record<string, string>>({});
	const [name, setName] = useState("");
	const [use, setUse] = useState(true);

	// "Add a key" on another screen: its provider is chosen here and the form comes into view.
	const formRef = useRef<HTMLFormElement | null>(null);
	useEffect(() => {
		const take = () => {
			const wanted = takeWantedKey();
			if (!wanted) return;
			if (!isOwnKeyProviderId(wanted) && !isComputeProviderId(wanted) && !serviceKey(wanted)) {
				// HeyGen, Higgsfield: their cards are below this form (AiAccountsPanel).
				document.querySelector("[data-ai-accounts]")?.scrollIntoView({ block: "start" });
				return;
			}
			setOwner("me");
			setProvider(wanted);
			setValues({});
			formRef.current?.scrollIntoView({ block: "center" });
		};
		take();
		window.addEventListener(KEY_WANTED_EVENT, take);
		return () => window.removeEventListener(KEY_WANTED_EVENT, take);
	}, []);

	// A location's or an agency's key is used by workflows with no browser open: kept on the site (K4).
	const effectiveKeep: KeepChoice = owner === "me" ? (guest ? "browser" : keep) : "site";
	const providers = owner === "me" ? [...AI_KEY_PROVIDERS, ...MACHINE_PROVIDERS, ...SERVICE_KEYS.map((s) => s.id)] : ["anthropic", "openai", "gemini", "huggingface", "salad", "clore", "site"];
	const shownProvider = providers.includes(provider) ? provider : providers[0];
	const canName = owner === "me" || NAMED_KEY_PROVIDERS.includes(shownProvider);
	const beside = owner === "me" && (effectiveKeep === "both" ? has(shownProvider, "site") || has(shownProvider, "browser") : has(shownProvider, effectiveKeep));

	const fields: Array<{ name: string; label: string; secret: boolean; optional?: boolean; number?: boolean; placeholder?: string }> =
		owner !== "me" && isWorkflowBackendProvider(shownProvider)
			? WORKFLOW_FIELDS[shownProvider].map((f) => ({ ...f, label: tWf(f.label) }))
			: isOwnKeyProviderId(shownProvider) || serviceKey(shownProvider)
				? [{ name: "apiKey", label: t("fieldApiKey"), secret: true }]
				: isComputeProviderId(shownProvider)
					? COMPUTE_PROVIDER_INFO[shownProvider].keyFields.map((f) => ({ name: f.name, label: f.label, secret: f.secret, optional: f.optional }))
					: [];

	// Where the person gets a key: the provider's own pages.
	const machine = isComputeProviderId(shownProvider) ? COMPUTE_PROVIDER_INFO[shownProvider] : null;
	const service = serviceKey(shownProvider);
	const keyPage = machine?.keyPage ?? service?.keyPage ?? (isOwnKeyProviderId(shownProvider) ? aiKeyPages[shownProvider] : null);
	const signup = machine?.signupPage
		? { url: machine.signupPage.url, words: machine.signupPage.referral ? ("add.signUpReferral" as const) : ("add.signUp" as const) }
		: service
			? { url: service.signupPage.url, words: service.signupPage.affiliate ? ("add.signUpAffiliate" as const) : ("add.signUp" as const) }
			: null;
	const outside = (url: string, text: string) => (
		<a
			href={url}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex items-center gap-1 text-1 text-gray-12 underline"
			onClick={(event) => {
				// HighLevel's frame traps target=_blank; the editor opens outside links itself.
				event.preventDefault();
				openExternalUrl(url);
			}}
		>
			{text} <ExternalLink size={12} aria-hidden="true" />
		</a>
	);

	const submit = (e: FormEvent) => {
		e.preventDefault();
		void onSubmit({ provider: shownProvider, owner, keep: effectiveKeep, values, name: canName ? name.trim() : "", use }).then(() => {
			setValues({});
			setName("");
			setUse(true);
		});
	};

	return (
		<form ref={formRef} onSubmit={submit} className="space-y-3 rounded-md border border-gray-a6 p-3" aria-labelledby={`${id}-add`} data-keys-add>
			<h4 id={`${id}-add`} className="text-2 font-medium text-gray-12">
				{t("add.title")}
			</h4>
			<div className="flex flex-wrap items-end gap-3">
				<label className="grid gap-1 text-1 text-gray-12">
					{t("add.for")}
					<select className={inputClass} value={owner} onChange={(e) => setOwner(e.target.value as KeyOwner)}>
						<option value="me">{t("owner.me")}</option>
						{canLocation ? <option value="location">{t("owner.location")}</option> : null}
						{canCompany ? <option value="company">{t("owner.company")}</option> : null}
					</select>
				</label>
				<label className="grid gap-1 text-1 text-gray-12">
					{t("add.provider")}
					<select
						className={inputClass}
						value={shownProvider}
						onChange={(e) => {
							setProvider(e.target.value);
							setValues({});
						}}
					>
						{providers.map((p) => (
							<option key={p} value={p}>
								{keyLabel(p)}
							</option>
						))}
					</select>
				</label>
				<label className="grid gap-1 text-1 text-gray-12">
					{t("add.keep")}
					<select className={inputClass} value={effectiveKeep} disabled={owner !== "me" || guest} onChange={(e) => setKeep(e.target.value as KeepChoice)}>
						{guest ? null : <option value="site">{t("add.keepSite", { host })}</option>}
						<option value="browser">{t("add.keepBrowser")}</option>
						{guest ? null : <option value="both">{t("add.keepBoth")}</option>}
					</select>
				</label>
			</div>
			<p className={muted}>{effectiveKeep === "both" ? t(service ? "add.webBothNote" : "add.bothNote") : effectiveKeep === "browser" ? t(service ? "add.webBrowserNote" : "add.browserNote") : owner === "me" ? t("add.siteNote") : t("add.scopeNote")}</p>
			{canName ? (
				<div className="space-y-1">
					<label className="grid max-w-xs gap-1 text-1 text-gray-12">
						{t("named.field")}
						<input className={inputClass} type="text" autoComplete="off" maxLength={KEY_NAME_MAX} placeholder={t("named.placeholder")} value={name} onChange={(e) => setName(e.target.value)} data-keys-add-name />
					</label>
					<p className={muted}>{owner !== "me" ? t("named.fieldNote") : beside ? t("mine.addNote") : t("mine.nameNote")}</p>
					{beside ? (
						<label className="flex min-h-6 items-center gap-1.5 text-1 text-gray-12">
							<input type="checkbox" checked={use} onChange={(e) => setUse(e.target.checked)} data-keys-add-use />
							{t("mine.useNow")}
						</label>
					) : null}
				</div>
			) : null}
			{owner === "me" && shownProvider === "huggingface" && hfClientId && effectiveKeep !== "both" ? (
				<div className="space-y-1">
					{/* Pressable while a sign-in waits: its window may be closed (which cannot be seen), and pressing again starts over. */}
					<button type="button" className={primaryButton} disabled={busy && !signingIn} onClick={() => onHuggingFaceSignIn(effectiveKeep, { name: name.trim(), use })} data-keys-hf-sign-in>
						{signingIn ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <LogIn size={12} aria-hidden="true" />}
						{t("add.signInHf")}
					</button>
					<p className={muted}>{t("add.orToken")}</p>
				</div>
			) : null}
			<div className="flex flex-wrap items-end gap-3">
				{fields.map((f) => (
					<label key={f.name} className="grid gap-1 text-1 text-gray-12">
						{f.label}
						<input
							className={inputClass}
							type={f.secret ? "password" : f.name === "url" ? "url" : f.number ? "number" : "text"}
							autoComplete="off"
							min={f.number ? 0 : undefined}
							step={f.name === "cap" ? "0.01" : f.number ? 1 : undefined}
							required={!f.optional}
							placeholder={f.name === "url" ? "https://" : f.placeholder}
							value={values[f.name] ?? ""}
							onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
						/>
					</label>
				))}
				<button type="submit" className={primaryButton} disabled={busy}>
					{busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
					{t("add.submit")}
				</button>
			</div>
			{keyPage || signup ? (
				<p className="flex flex-wrap gap-x-4 gap-y-1">
					{keyPage ? outside(keyPage, t("add.getKey", { provider: keyLabel(shownProvider) })) : null}
					{signup ? outside(signup.url, t(signup.words, { provider: keyLabel(shownProvider) })) : null}
				</p>
			) : null}
			{owner === "me" && machine && !machine.checkable ? <p className={muted}>{t("add.checkedOnFirstUse")}</p> : null}
		</form>
	);
}
