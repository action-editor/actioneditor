import React, { useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { desktopBridge, type MachineDestination } from "@/lib/desktop/bridge";

/**
 * On the AWS editor machine only: "Save to HighLevel / S3 / my account"
 * for an export, through the connections the machine's owner made on its
 * settings page (aws/editor). Renders nothing anywhere else.
 */
export const MachineSaveButtons: React.FC<{ blob: Blob; filename: string }> = ({ blob, filename }) => {
  const t = useTranslations("editorDialogs.machineSaveButtons");
  const saveTo = desktopBridge()?.saveTo;
  const [destinations, setDestinations] = useState<MachineDestination[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!saveTo) return;
    let live = true;
    void saveTo.destinations().then((list) => {
      if (live) setDestinations(list);
    });
    return () => {
      live = false;
    };
  }, [saveTo]);

  if (!saveTo || destinations === null) return null;
  if (!destinations.length) {
    return (
      <p data-machine-save-none className="text-11px text-text-muted text-center">
        {t.rich("none", {
          link: (chunks) => (
            <a href={saveTo.settingsUrl} target="_blank" rel="noopener" className="text-primary hover:underline">
              {chunks}
            </a>
          ),
        })}
      </p>
    );
  }
  const save = async (provider: string) => {
    if (busy) return;
    setBusy(provider);
    setError(null);
    const result = await saveTo.upload(provider, blob, filename);
    setBusy(null);
    if (result.ok) setDone((prev) => ({ ...prev, [provider]: result.url }));
    else setError(result.error);
  };
  return (
    <div data-machine-save className="space-y-2">
      {destinations.map((d) => (
        <button
          key={d.provider}
          type="button"
          onClick={() => void save(d.provider)}
          disabled={Boolean(busy) || d.provider in done}
          className="w-full h-10 rounded-lg border border-border bg-background-tertiary hover:bg-background-elevated disabled:opacity-60 text-2 font-medium text-text-primary flex items-center justify-center gap-2"
        >
          {busy === d.provider ? <Loader2 size={14} className="animate-spin" /> : d.provider in done ? <Check size={14} /> : null}
          {d.provider in done
            ? t("saved", { label: d.label })
            : busy === d.provider
              ? t("saving", { label: d.label })
              : t("save", { label: d.label })}
        </button>
      ))}
      {error && <p className="text-11px text-error text-center">{error}</p>}
    </div>
  );
};

