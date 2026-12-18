import React from "react";
import { Sparkles } from "lucide-react";
import { useTranslations } from "use-intl";

interface EnhancedTextPreviewProps {
  enhancedPreview: string;
  onUpdate: (text: string) => void;
  onDiscard: () => void;
}

export const EnhancedTextPreview: React.FC<EnhancedTextPreviewProps> = ({
  enhancedPreview,
  onUpdate,
  onDiscard,
}) => {
  const t = useTranslations("inspector.enhancedTextPreview");
  return (
    <div className="p-2 bg-amber-9/5 border border-amber-8/20 rounded-lg space-y-1.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1">
          <Sparkles size={9} className="text-amber-11" />
          <span className="text-9px font-medium text-amber-11">{t("title")}</span>
        </div>
        <button
          onClick={onDiscard}
          className="text-9px text-text-muted hover:text-red-11 transition-colors"
        >
          {t("discard")}
        </button>
      </div>
      <textarea
        value={enhancedPreview}
        onChange={(e) => onUpdate(e.target.value)}
        className="w-full h-24 px-2 py-1.5 text-10px bg-background-tertiary rounded-md border border-amber-8/20 focus:border-amber-8/50 focus:outline-none resize-none text-text-primary leading-relaxed"
      />
    </div>
  );
};
