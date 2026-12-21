"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { DeviceVaultDialogs, type VaultDialogMode } from "@/packages/actioneditor-editor/editor/settings/DeviceVaultDialogs";
import {
	filledNames,
	groupSecretValue,
	type InstallKeyValues,
	MAX_INSTALL_KEY_CHARS,
	maskedGroupPreview,
	readInstallKeys,
	SETUP_TOKEN_NAME,
	withInstallKey,
	writeInstallKeys,
	writeSetupToken,
} from "@/lib/setup/key-vault";
import { CODE, FOCUS, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

/**
 * /admin → Keys: type the install's keys in this browser and copy each
 * group's JSON for AI Studio → Secrets (lib/setup/key-vault.ts). The values
 * are encrypted in the editor's vault, under the same master password, and
 * never leave the browser except through Copy (the setup token also signs in to
 * /admin, src/screens/admin-token-vault.tsx).
 *
 * Text in installSetup.keys.vault (lib/i18n/messages/<locale>/installSetup.json).
 */

type Vault = typeof import("@/packages/actioneditor-editor/services/secure-storage");
export type VaultStatus = "loading" | "unavailable" | "none" | "locked" | "open";

export interface InstallKeyVaultState {
	status: VaultStatus;
	values: InstallKeyValues;
	/** Save one value (empty removes it). Resolves false when it could not be saved. */
	setValue: (name: string, value: string) => Promise<boolean>;
	bar: ReactNode;
}

let vaultModule: Promise<Vault> | null = null;
export const loadVault = (): Promise<Vault> => (vaultModule ??= import("@/packages/actioneditor-editor/services/secure-storage"));

/** The vault's state, its lock bar and its dialogs, for KeysSection. */
export function useInstallKeyVault(): InstallKeyVaultState {
	const t = useTranslations("installSetup.keys.vault");
	const [status, setStatus] = useState<VaultStatus>("loading");
	const [values, setValues] = useState<InstallKeyValues>({});
	const [dialog, setDialog] = useState<VaultDialogMode | null>(null);
	const valuesRef = useRef<InstallKeyValues>({});

	const refresh = useCallback(async () => {
		try {
			const v = await loadVault();
			if (!(await v.isMasterPasswordSet())) {
				valuesRef.current = {};
				setValues({});
				setStatus("none");
				return;
			}
			if (!v.isSessionUnlocked()) {
				valuesRef.current = {};
				setValues({});
				setStatus("locked");
				return;
			}
			const read = await readInstallKeys(v);
			valuesRef.current = read;
			setValues(read);
			setStatus("open");
		} catch {
			setStatus("unavailable");
		}
	}, []);

	useEffect(() => {
		let off: (() => void) | undefined;
		let alive = true;
		void refresh();
		void loadVault()
			.then((v) => {
				if (alive) off = v.onSessionChange(() => void refresh());
			})
			.catch(() => undefined);
		return () => {
			alive = false;
			off?.();
		};
	}, [refresh]);

	const setValue = useCallback(async (name: string, value: string): Promise<boolean> => {
		try {
			const v = await loadVault();
			if (!v.isSessionUnlocked()) return false;
			const next = withInstallKey(valuesRef.current, name, value);
			if (name === SETUP_TOKEN_NAME) await writeSetupToken(v, value);
			else await writeInstallKeys(v, next);
			valuesRef.current = next;
			setValues(next);
			return true;
		} catch {
			return false;
		}
	}, []);

	const lock = useCallback(() => {
		void loadVault().then((v) => v.lockSession());
	}, []);

	const bar = (
		<div className="mt-4 rounded-md border border-gray-a4 p-3" data-install-key-vault={status}>
			<h3 className="text-3 font-medium text-gray-12">{t("title")}</h3>
			<p className={`mt-1 ${MUTED}`}>{t("hint")}</p>
			<div className="mt-2 flex flex-wrap items-center gap-2">
				{status === "unavailable" && <p className="text-2 text-amber-11">{t("unavailable")}</p>}
				{status === "none" && (
					<button type="button" className={PRIMARY} onClick={() => setDialog("setup")}>
						{t("setUp")}
					</button>
				)}
				{status === "locked" && (
					<>
						<span className={MUTED}>{t("locked")}</span>
						<button type="button" className={PRIMARY} onClick={() => setDialog("unlock")}>
							{t("unlock")}
						</button>
					</>
				)}
				{status === "open" && (
					<>
						<span className="text-2 text-green-11">{t("unlocked")}</span>
						<button type="button" className={SECONDARY} onClick={lock}>
							{t("lock")}
						</button>
					</>
				)}
			</div>
			<DeviceVaultDialogs
				mode={dialog}
				onDone={() => {
					setDialog(null);
					void refresh();
				}}
			/>
		</div>
	);

	return { status, values, setValue, bar };
}

async function copy(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

function useCopied(): [string | null, (what: string, text: string) => void, boolean] {
	const [copied, setCopied] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (timer.current) clearTimeout(timer.current);
	}, []);
	const run = useCallback((what: string, text: string) => {
		void copy(text).then((ok) => {
			setFailed(!ok);
			setCopied(ok ? what : null);
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => setCopied(null), 2000);
		});
	}, []);
	return [copied, run, failed];
}

/** One key's field: saved to the vault when it loses focus; secrets are hidden until Show. */
export function InstallKeyField({ name, secret, vault }: { name: string; secret: boolean; vault: InstallKeyVaultState }) {
	const t = useTranslations("installSetup.keys.vault");
	const saved = vault.values[name] ?? "";
	const [draft, setDraft] = useState(saved);
	const [shown, setShown] = useState(false);
	const [error, setError] = useState(false);
	const [copied, runCopy, copyFailed] = useCopied();

	useEffect(() => setDraft(saved), [saved]);

	async function save() {
		if (draft.trim() === saved) return;
		setError(!(await vault.setValue(name, draft)));
	}

	return (
		<div className="mt-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<input
					className={`${INPUT} max-w-xl flex-1 font-mono`}
					type={secret && !shown ? "password" : "text"}
					autoComplete="off"
					spellCheck={false}
					maxLength={MAX_INSTALL_KEY_CHARS}
					aria-label={t("fieldLabel", { name })}
					placeholder={t("placeholder")}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={() => void save()}
					onKeyDown={(e) => {
						if (e.key === "Enter") void save();
					}}
					data-install-key-field={name}
				/>
				{secret && (
					<button type="button" className={SECONDARY} aria-pressed={shown} onClick={() => setShown((s) => !s)}>
						{shown ? t("hide") : t("show")}
					</button>
				)}
				<button type="button" className={SECONDARY} disabled={!saved} aria-label={t("copyName", { name })} onClick={() => runCopy(name, saved)}>
					{copied === name ? t("copied") : t("copy")}
				</button>
			</div>
			{error && <p className="mt-1 text-2 text-red-11">{t("saveFailed")}</p>}
			{copyFailed && <p className="mt-1 text-2 text-red-11">{t("copyFailed")}</p>}
		</div>
	);
}

/** A group's secret: how many of its keys are filled in, a masked preview, and Copy for the real JSON. */
export function InstallKeyGroupCopy({
	group,
	keys,
	vault,
}: {
	group: string;
	keys: ReadonlyArray<{ name: string; secret: boolean }>;
	vault: InstallKeyVaultState;
}) {
	const t = useTranslations("installSetup.keys.vault");
	const [copied, runCopy, copyFailed] = useCopied();
	const names = keys.map((k) => k.name);
	const secretOf = (name: string) => keys.find((k) => k.name === name)?.secret ?? true;
	const value = groupSecretValue(names, vault.values);
	const preview = maskedGroupPreview(names, vault.values, secretOf);
	const filled = filledNames(names, vault.values).length;

	return (
		<div className="mt-3 rounded-md border border-accent-a5 bg-accent-a2 p-3" data-install-key-group={group}>
			<p className="text-2 text-gray-12">
				{t.rich("groupSteps", { group, code: (c) => <code className={CODE}>{c}</code> })}{" "}
				<span className={MUTED}>{t("groupFilled", { filled, total: names.length })}</span>
			</p>
			{preview ? (
				<>
					<pre className={`mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded bg-gray-a3 p-2 font-mono text-1 text-gray-12 ${FOCUS}`}>{preview}</pre>
					<p className={`mt-1 text-1 ${MUTED}`}>{t("previewNote")}</p>
					<button type="button" className={`mt-2 ${PRIMARY}`} onClick={() => value && runCopy(group, value)}>
						{copied === group ? t("copied") : t("copyGroup", { group })}
					</button>
				</>
			) : (
				<p className={`mt-1 ${MUTED}`}>{t("groupNone")}</p>
			)}
			{copyFailed && <p className="mt-1 text-2 text-red-11">{t("copyFailed")}</p>}
		</div>
	);
}
