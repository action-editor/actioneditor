"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { DeviceVaultDialogs, type VaultDialogMode } from "@/packages/actioneditor-editor/editor/settings/DeviceVaultDialogs";
import { readSetupToken, SETUP_TOKEN_SECRET, writeSetupToken } from "@/lib/setup/key-vault";
import { loadVault } from "@/src/screens/install-key-vault";

/**
 * The setup token kept in this browser's vault, for the /admin sign-in: the
 * master password opens the vault, the token in it goes to /api/admin/session
 * as if it had been typed. The server checks it exactly as before
 * (lib/admin/session.ts), ADMIN_EMAILS included, and never sees the password.
 */
export interface AdminTokenVault {
	/** Whether a token is saved here. Known while the vault is locked. */
	saved: boolean;
	/** Open the vault, asking for the master password (or to set one). False: the person closed the dialog. */
	open: () => Promise<boolean>;
	/** The saved token. The vault must be open. */
	read: () => Promise<string | null>;
	/** Save the token; an empty one removes it. The vault must be open. */
	save: (token: string) => Promise<void>;
	/** The dialogs `open` uses; render them. */
	dialogs: ReactNode;
}

export function useAdminTokenVault(): AdminTokenVault {
	const [saved, setSaved] = useState(false);
	const [dialog, setDialog] = useState<VaultDialogMode | null>(null);
	const waiting = useRef<((opened: boolean) => void) | null>(null);

	const refresh = useCallback(async () => {
		try {
			const v = await loadVault();
			setSaved((await v.isMasterPasswordSet()) && (await v.listSecrets()).some((s) => s.id === SETUP_TOKEN_SECRET));
		} catch {
			// No storage in this browser (a private window): the token is typed, as before.
			setSaved(false);
		}
	}, []);

	useEffect(() => {
		void refresh();
		return () => waiting.current?.(false);
	}, [refresh]);

	const open = useCallback(async () => {
		const v = await loadVault();
		if (v.isSessionUnlocked()) return true;
		const mode = (await v.isMasterPasswordSet()) ? "unlock" : "setup";
		return new Promise<boolean>((resolve) => {
			waiting.current = resolve;
			setDialog(mode);
		});
	}, []);

	const read = useCallback(async () => readSetupToken(await loadVault()), []);

	const save = useCallback(
		async (token: string) => {
			await writeSetupToken(await loadVault(), token);
			await refresh();
		},
		[refresh],
	);

	const dialogs = (
		<DeviceVaultDialogs
			mode={dialog}
			onDone={(opened) => {
				setDialog(null);
				waiting.current?.(opened);
				waiting.current = null;
				// "Forgot" deletes the vault, the saved token with it.
				if (!opened) void refresh();
			}}
		/>
	);

	return { saved, open, read, save, dialogs };
}

/** Signing out of /admin also locks the vault, so the saved token asks for the password again. */
export async function lockAdminTokenVault(): Promise<void> {
	try {
		(await loadVault()).lockSession();
	} catch {
		// No vault in this browser.
	}
}
