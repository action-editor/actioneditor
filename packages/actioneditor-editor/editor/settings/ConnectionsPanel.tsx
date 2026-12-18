import type React from "react";
import { useTranslations } from "use-intl";
import { PostingConnections } from "@/components/posting-connections";
import { useUIStore } from "../../stores/ui-store";
import { FredirectConnection } from "../FredirectLinksPanel";

/**
 * Settings → Connections: the person's own posting service (HighLevel,
 * Upload-Post) and their link account. Links that say "connect your own
 * accounts" open here (lib/posting/hosted.ts POSTING_KEYS_PATH), and a
 * service's connect page comes back here. Connections belong to an account,
 * so a guest gets one line.
 */
export const ConnectionsPanel: React.FC = () => {
  const guest = useUIStore((s) => s.sessionMode === "guest");
  const t = useTranslations("editorSettings.connections");
  const tPosting = useTranslations("accountSettings.posting");
  const tLinks = useTranslations("fredirect.links");

  if (guest) return <p className="text-2 text-text-muted pb-4">{t("guest")}</p>;

  return (
    <div className="space-y-6 pb-4">
      <div className="space-y-2" data-settings-posting>
        <h3 className="text-2 font-medium text-text-primary">{tPosting("heading")}</h3>
        <p className="text-1 text-text-muted">{tPosting("hint")}</p>
        <PostingConnections />
      </div>

      <div className="h-px bg-border" />

      <div className="space-y-2" data-settings-links>
        <h3 className="text-2 font-medium text-text-primary">{tLinks("title")}</h3>
        <p className="text-1 text-text-muted">{tLinks("intro")}</p>
        <FredirectConnection />
      </div>
    </div>
  );
};
