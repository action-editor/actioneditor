import React, { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { AlertTriangle } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@actioneditor/ui";
import { resetDeviceKeys } from "@/lib/llm/own-keys/device";
import { changeMasterPassword, setupMasterPassword, unlockSession } from "../../services/secure-storage";
import { MasterPasswordDialog } from "./MasterPasswordDialog";

/**
 * The dialogs of the keys kept on this device: set the master password, unlock, change it,
 * and the way out for someone who forgot it (delete the keys and the password after a
 * confirm, then start again). One place for them, used by Settings (OwnAiKeysPanel) and by
 * the question work raises when it needs a locked key (components/browser-ai/DeviceKeyUnlock).
 *
 * The password goes from the field to the vault and nowhere else. Nothing here keeps it.
 */

export type VaultDialogMode = "setup" | "unlock" | "change";

export const DeviceVaultDialogs: React.FC<{
  /** Which dialog is open; null for none. */
  mode: VaultDialogMode | null;
  /** "Claude", "OpenAI", "Gemini": whose key the waiting work needs, when it is known. */
  provider?: string | null;
  /** Open straight on the "delete the keys and the password" confirm (the person said they forgot it). */
  startAtReset?: boolean;
  /** The dialog is finished: `opened` is true when the vault is open now. */
  onDone: (opened: boolean) => void;
  /** The person deleted the keys and the password. `onDone(false)` follows. */
  onReset?: () => void;
}> = ({ mode, provider, startAtReset = false, onDone, onReset }) => {
  const t = useTranslations("ownAiKeys.vault");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setConfirming(mode !== null && startAtReset);
    setFailed(false);
  }, [mode, startAtReset]);

  const submit = useCallback(
    async (password: string, newPassword?: string): Promise<boolean> => {
      if (mode === "setup") {
        await setupMasterPassword(password);
        onDone(true);
        return true;
      }
      if (mode === "unlock") {
        const opened = await unlockSession(password);
        if (opened) onDone(true);
        return opened;
      }
      if (mode === "change" && newPassword) {
        const changed = await changeMasterPassword(password, newPassword);
        if (changed) onDone(true);
        return changed;
      }
      return false;
    },
    [mode, onDone],
  );

  const reset = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      await resetDeviceKeys();
      setConfirming(false);
      onReset?.();
      onDone(false);
    } catch {
      // Another tab of this site still has the keys open.
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [onDone, onReset]);

  if (mode === null) return null;

  if (confirming) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open && !busy) { if (startAtReset) onDone(false); else setConfirming(false); } }}>
        <DialogContent className="sm:max-w-md bg-background" data-device-keys-reset>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle size={18} className="text-error" aria-hidden="true" />
              {t("resetTitle")}
            </DialogTitle>
            <DialogDescription>{t("resetBody")}</DialogDescription>
          </DialogHeader>
          {failed ? <p role="alert" className="text-2 text-error">{t("resetFailed")}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => (startAtReset ? onDone(false) : setConfirming(false))}>
              {t("resetCancel")}
            </Button>
            <Button type="button" variant="destructive" disabled={busy} onClick={() => void reset()}>
              {busy ? t("resetBusy") : t("resetYes")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <MasterPasswordDialog
      isOpen
      mode={mode}
      description={
        mode === "setup" ? t("setupBody")
          : mode === "change" ? t("changeBody")
          : provider ? t("unlockForWork", { provider }) : t("unlockBody")
      }
      onClose={() => onDone(false)}
      onSubmit={submit}
      onForgot={mode === "setup" ? undefined : () => setConfirming(true)}
    />
  );
};
