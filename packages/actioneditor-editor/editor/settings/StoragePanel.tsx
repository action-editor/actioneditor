import type React from "react";
import { useTranslations } from "use-intl";
import { StorageConnections } from "@/components/storage-connections";
import { useUIStore } from "../../stores/ui-store";

/**
 * Settings → Storage: the same card as /app/settings — the person's own
 * Google Drive, Dropbox, S3 and Hugging Face connections, and where uploads
 * and exports are saved. A sign-in (Drive, Dropbox) leaves the page and comes
 * back to it. Connections belong to an account, so a guest gets one line.
 */
export const StoragePanel: React.FC = () => {
  const guest = useUIStore((s) => s.sessionMode === "guest");
  const tAccount = useTranslations("accountSettings.storage");
  const t = useTranslations("editorSettings.storage");

  if (guest) return <p className="text-2 text-text-muted pb-4">{t("guest")}</p>;

  return (
    <div className="space-y-2 pb-4">
      <h3 className="text-2 font-medium text-text-primary">{tAccount("heading")}</h3>
      <p className="text-1 text-text-muted">{tAccount("hint")}</p>
      <StorageConnections />
    </div>
  );
};
