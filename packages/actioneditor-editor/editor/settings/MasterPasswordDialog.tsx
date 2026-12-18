import { useTranslations } from "use-intl";
import React, { useState, useCallback, useId } from "react";
import { Lock, Eye, EyeOff, ShieldCheck, AlertTriangle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@actioneditor/ui";
import { Input } from "@actioneditor/ui";
import { Button } from "@actioneditor/ui";
import { UnlockRefusedError } from "../../services/secure-storage";

/**
 * The master password of the keys kept on this device (services/secure-storage.ts): set one,
 * unlock with it, or change it. The caller does the work in `onSubmit`; this dialog only takes
 * the password and never keeps it past the submit. `onForgot` adds the way out for someone who
 * forgot theirs (the caller offers to delete the keys and the password).
 */

interface MasterPasswordDialogProps {
  isOpen: boolean;
  onClose: () => void;
  mode: "setup" | "unlock" | "change";
  onSubmit: (password: string, newPassword?: string) => Promise<boolean>;
  /** Said under the title in place of the mode's own line (what needs the password, and why). */
  description?: string;
  /** Unlock and change only: the person says they forgot the password. */
  onForgot?: () => void;
}

export const MasterPasswordDialog: React.FC<MasterPasswordDialogProps> = ({
  isOpen,
  onClose,
  mode,
  onSubmit,
  description,
  onForgot,
}) => {
  const t = useTranslations("editorMisc.masterPassword");
  const fieldId = useId();
  const errorId = `${fieldId}-error`;
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const resetForm = useCallback(() => {
    setPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setShowPassword(false);
    setShowNewPassword(false);
    setError(null);
    setLoading(false);
  }, []);

  const handleClose = useCallback(() => {
    resetForm();
    onClose();
  }, [onClose, resetForm]);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (mode === "setup") {
      if (password.length < 8) {
        setError(t("tooShort"));
        return;
      }
      if (password !== confirmPassword) {
        setError(t("mismatch"));
        return;
      }
    }

    if (mode === "change") {
      if (newPassword.length < 8) {
        setError(t("newTooShort"));
        return;
      }
      if (newPassword !== confirmPassword) {
        setError(t("newMismatch"));
        return;
      }
    }

    setLoading(true);
    try {
      const success = await onSubmit(
        password,
        mode === "change" ? newPassword : undefined,
      );
      if (success) {
        resetForm();
      } else {
        setError(
          mode === "unlock"
            ? t("incorrect")
            : t("failed"),
        );
      }
    } catch (err) {
      setError(
        err instanceof UnlockRefusedError
          ? err.final ? t("lockedOut") : t("tooManyAttempts", { seconds: err.seconds })
          : t("error"),
      );
    } finally {
      setLoading(false);
    }
  }, [mode, password, newPassword, confirmPassword, onSubmit, resetForm, t]);


  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && handleClose()}>
      {/* Closes only by Cancel, × or Escape. A click on the dimmed page beside it (often the click
          that brings the window forward) closed it, which answers no to work waiting on the
          vault: an export then ran without the Hugging Face sign-in. */}
      <DialogContent className="sm:max-w-md bg-background" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Lock size={18} className="text-primary" aria-hidden="true" />
            {t(`titles.${mode}`)}
          </DialogTitle>
          <DialogDescription>{description ?? t(`descriptions.${mode}`)}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === "change" && (
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-current`} className="text-2 font-medium text-text-secondary">
                {t("currentPassword")}
              </label>
              <div className="relative">
                <Input
                  id={`${fieldId}-current`}
                  autoComplete="off"
                  aria-describedby={error ? errorId : undefined}
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("currentPlaceholder")}
                  autoFocus
                  className="pr-10"
                />
                <button
                  type="button"
                  aria-label={showPassword ? t("hidePassword") : t("showPassword")}
                  aria-pressed={showPassword}
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary transition-colors"
                >
                  {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                </button>
              </div>
            </div>
          )}

          {(mode === "setup" || mode === "unlock") && (
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-password`} className="text-2 font-medium text-text-secondary">
                {mode === "setup" ? t("password") : t("masterPassword")}
              </label>
              <div className="relative">
                <Input
                  id={`${fieldId}-password`}
                  autoComplete="off"
                  aria-describedby={error ? errorId : undefined}
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    mode === "setup"
                      ? t("minChars")
                      : t("masterPlaceholder")
                  }
                  autoFocus
                  className="pr-10"
                />
                <button
                  type="button"
                  aria-label={showPassword ? t("hidePassword") : t("showPassword")}
                  aria-pressed={showPassword}
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary transition-colors"
                >
                  {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                </button>
              </div>
            </div>
          )}

          {(mode === "setup" || mode === "change") && (
            <>
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-second`} className="text-2 font-medium text-text-secondary">
                  {mode === "change" ? t("newPassword") : t("confirmPassword")}
                </label>
                <div className="relative">
                  <Input
                    id={`${fieldId}-second`}
                    autoComplete="off"
                    type={showNewPassword ? "text" : "password"}
                    value={mode === "change" ? newPassword : confirmPassword}
                    onChange={(e) =>
                      mode === "change"
                        ? setNewPassword(e.target.value)
                        : setConfirmPassword(e.target.value)
                    }
                    placeholder={
                      mode === "change"
                        ? t("minChars")
                        : t("repeatPassword")
                    }
                    className="pr-10"
                  />
                  <button
                    type="button"
                    aria-label={showNewPassword ? t("hidePassword") : t("showPassword")}
                    aria-pressed={showNewPassword}
                    onClick={() => setShowNewPassword(!showNewPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary transition-colors"
                  >
                    {showNewPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                  </button>
                </div>
              </div>

              {mode === "change" && (
                <div className="space-y-2">
                  <label htmlFor={`${fieldId}-confirm`} className="text-2 font-medium text-text-secondary">
                    {t("confirmNewPassword")}
                  </label>
                  <Input
                    id={`${fieldId}-confirm`}
                    autoComplete="off"
                    type={showNewPassword ? "text" : "password"}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder={t("repeatNewPassword")}
                  />
                </div>
              )}
            </>
          )}

          {error && (
            <div id={errorId} role="alert" className="flex items-center gap-2 text-2 text-error bg-error/10 px-3 py-2 rounded-lg">
              <AlertTriangle size={14} aria-hidden="true" />
              {error}
            </div>
          )}

          {onForgot && mode !== "setup" && (
            <button
              type="button"
              onClick={onForgot}
              disabled={loading}
              className="text-1 text-primary underline-offset-2 hover:underline"
            >
              {t("forgot")}
            </button>
          )}

          {mode === "setup" && (
            <div className="flex items-start gap-2 text-1 text-text-muted bg-background-secondary px-3 py-2 rounded-lg">
              <ShieldCheck size={14} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
              <span>
                {t("securityNote")}
              </span>
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={handleClose}
              disabled={loading}
            >
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={loading}>
              {loading
                ? t("processing")
                : mode === "setup"
                  ? t("setPassword")
                  : mode === "unlock"
                    ? t("unlock")
                    : t("changePassword")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
