import React, {
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
} from "react";
import { Search, X } from "lucide-react";
import { Dialog, DialogContent, DialogTitle, Input } from "@actioneditor/ui";
import { useUIStore } from "../stores/ui-store";
import { useProjectStore } from "../stores/project-store";
import { useEngineStore } from "../stores/engine-store";
import { useTranslations } from "use-intl";
import { SECTION_REGISTRY, SEARCH_CATEGORIES, type SearchItem } from "./search-registry";
import { useFeatureText } from "./search-registry-text";

/**
 * Detect the clip type of the currently selected clip,
 * mirroring InspectorPanel's clipType derivation logic.
 */
function useSelectedClipType(): string | null {
  const selectedItems = useUIStore((state) => state.selectedItems);
  const project = useProjectStore((state) => state.project);
  const getTitleEngine = useEngineStore((state) => state.getTitleEngine);
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);

  return useMemo(() => {
    const clipItem = selectedItems.find(
      (item) =>
        item.type === "clip" ||
        item.type === "text-clip" ||
        item.type === "shape-clip",
    );

    if (!clipItem) return null;

    let mediaId: string | null = null;

    // Graphics-engine clips the inspector names by their own type. First: the
    // timeline selects them as shape clips.
    const engine = getGraphicsEngine();
    if (engine?.getPluginClip?.(clipItem.id)) return "plugin";
    if (engine?.getLottieClip?.(clipItem.id)) return "lottie";

    if (clipItem.type === "text-clip") return "text";
    if (clipItem.type === "shape-clip") return "shape";

    for (const track of project.timeline.tracks) {
      const clip = track.clips.find((c) => c.id === clipItem.id);
      if (clip) {
        mediaId = clip.mediaId;

        if (mediaId.startsWith("text-")) return "text";
        if (mediaId.startsWith("shape-")) return "shape";
        if (mediaId.startsWith("svg-")) return "svg";
        if (mediaId.startsWith("sticker-") || mediaId.startsWith("emoji-"))
          return "sticker";

        if (track.type === "audio") return "audio";

        const mediaItem = project.mediaLibrary.items.find(
          (item) => item.id === mediaId,
        );
        if (track.type === "image" || mediaItem?.type === "image")
          return "image";

        return "video";
      }
    }

    const titleEngine = getTitleEngine();
    if (titleEngine?.getTextClip(clipItem.id)) return "text";
    const graphicsEngine = getGraphicsEngine();
    if (graphicsEngine?.getShapeClip(clipItem.id)) return "shape";
    if (graphicsEngine?.getSVGClip(clipItem.id)) return "svg";
    if (graphicsEngine?.getStickerClip(clipItem.id)) return "sticker";

    return null;
  }, [selectedItems, project, getTitleEngine, getGraphicsEngine]);
}

interface SearchModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SearchModal: React.FC<SearchModalProps> = ({
  isOpen,
  onClose,
}) => {
  const [query, setQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const { setPanelVisible } = useUIStore();
  const clipType = useSelectedClipType();
  const t = useTranslations("featureSearch");
  const text = useFeatureText();
  const typeLabel = clipType
    ? t.has(`clipTypes.${clipType}` as never)
      ? t(`clipTypes.${clipType}` as never)
      : clipType
    : "";

  const availableEffects = useMemo(() => {
    if (!clipType) return [];

    return SECTION_REGISTRY.filter((item) => {
      if (item.visibleFor.includes("all")) return true;
      return item.visibleFor.includes(clipType);
    });
  }, [clipType]);

  const filteredEffects = useMemo(() => {
    let effects = availableEffects;

    if (selectedCategory !== "all") {
      effects = effects.filter((e) =>
        e.category.toLowerCase().includes(selectedCategory.toLowerCase()),
      );
    }

    if (query.trim()) {
      const searchTerms = query.toLowerCase().split(" ");
      effects = effects.filter((e) => {
        // Both languages: the English registry plus the reader's translation.
        const searchText = [
          e.name,
          e.description,
          ...e.keywords,
          e.category,
          text.name(e),
          text.description(e),
          text.category(e.category),
        ]
          .join(" ")
          .toLowerCase();
        return searchTerms.every((term) => searchText.includes(term));
      });
    }

    return effects;
  }, [query, selectedCategory, availableEffects, text]);

  const handleSelect = useCallback(
    (effect: SearchItem) => {
      setPanelVisible("inspector", true);
      onClose();

      setTimeout(() => {
        const sectionElement = document.querySelector(
          `[data-section-id="${effect.sectionId}"]`,
        );
        if (sectionElement) {
          const button = sectionElement.querySelector("button");
          const chevron = button?.querySelector("svg");
          const isCollapsed = chevron?.classList.contains("-rotate-90");
          if (isCollapsed && button) {
            button.click();
          }

          sectionElement.scrollIntoView({ behavior: "smooth", block: "start" });

          sectionElement.classList.add(
            "ring-2",
            "ring-primary",
            "ring-offset-2",
          );
          setTimeout(() => {
            sectionElement.classList.remove(
              "ring-2",
              "ring-primary",
              "ring-offset-2",
            );
          }, 2000);
        }
      }, 150);
    },
    [onClose, setPanelVisible],
  );

  useEffect(() => {
    if (isOpen && inputRef.current) {
      setQuery("");
      setSelectedCategory("all");
      inputRef.current.focus();
    }
  }, [isOpen]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, selectedCategory]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          Math.min(prev + 1, filteredEffects.length - 1),
        );
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
      } else if (e.key === "Enter" && filteredEffects[selectedIndex]) {
        e.preventDefault();
        handleSelect(filteredEffects[selectedIndex]);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, filteredEffects, selectedIndex, handleSelect]);

  useEffect(() => {
    if (listRef.current && filteredEffects[selectedIndex]) {
      const selectedEl = listRef.current.children[selectedIndex] as HTMLElement;
      if (selectedEl) {
        selectedEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }, [selectedIndex, filteredEffects]);

  if (!isOpen) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl p-0 gap-0 top-[15vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden">
        {/* Named for screen readers; the search box is what sighted people see first. */}
        <DialogTitle className="sr-only">{t("modal.title")}</DialogTitle>
        <div className="flex items-center gap-3 px-4 py-3 border-b border-border">
          <Search size={18} className="text-text-muted" />
          <Input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              clipType
                ? t("modal.placeholderForType", { type: typeLabel })
                : t("modal.placeholderNoClip")
            }
            className="flex-1 bg-transparent border-0 text-text-primary focus-visible:ring-0"
          />
          {query && (
            <button
              onClick={() => setQuery("")}
              aria-label={t("modal.clearSearch")}
              title={t("modal.clearSearch")}
              className="p-1 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors"
            >
              <X size={14} />
            </button>
          )}
          <div className="flex items-center gap-1 px-2 py-1 rounded bg-background-tertiary border border-border">
            <span className="text-10px text-text-muted">ESC</span>
          </div>
        </div>

        <div className="flex items-center gap-2 px-4 py-2 border-b border-border bg-background-tertiary/50">
          {SEARCH_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              onClick={() => setSelectedCategory(cat.id)}
              className={`px-3 py-1.5 rounded-lg text-11px font-medium transition-all ${
                selectedCategory === cat.id
                  ? "bg-primary text-primary-foreground"
                  : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
              }`}
            >
              {text.category(cat.name)}
            </button>
          ))}
        </div>

        <div ref={listRef} className="max-h-[50vh] overflow-y-auto">
          {!clipType ? (
            <div className="py-12 text-center">
              <Search
                size={32}
                className="mx-auto mb-3 text-text-muted opacity-50"
              />
              <p className="text-2 text-text-muted">{t("modal.noClipTitle")}</p>
              <p className="text-1 text-text-muted mt-1">
                {t("modal.noClipHint")}
              </p>
            </div>
          ) : filteredEffects.length === 0 ? (
            <div className="py-12 text-center">
              <Search
                size={32}
                className="mx-auto mb-3 text-text-muted opacity-50"
              />
              <p className="text-2 text-text-muted">{t("modal.noResultsTitle")}</p>
              <p className="text-1 text-text-muted mt-1">
                {t("modal.noResultsHint")}
              </p>
            </div>
          ) : (
            <div className="py-2">
              {filteredEffects.map((effect, index) => {
                const Icon = effect.icon;
                return (
                  <button
                    key={effect.id}
                    onClick={() => handleSelect(effect)}
                    className={`w-full flex items-center gap-4 px-4 py-3 text-left transition-all ${
                      index === selectedIndex
                        ? "bg-primary/10 border-l-2 border-primary"
                        : "hover:bg-background-tertiary border-l-2 border-transparent"
                    }`}
                  >
                    <div
                      className={`p-2 rounded-lg ${
                        index === selectedIndex
                          ? "bg-primary text-primary-foreground"
                          : "bg-background-tertiary text-text-secondary"
                      }`}
                    >
                      <Icon size={16} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`text-2 font-medium ${
                            index === selectedIndex
                              ? "text-primary"
                              : "text-text-primary"
                          }`}
                        >
                          {text.name(effect)}
                        </span>
                        <span className="text-10px text-text-muted px-1.5 py-0.5 rounded bg-background-tertiary">
                          {text.category(effect.category)}
                        </span>
                      </div>
                      <p className="text-1 text-text-muted mt-0.5 truncate">
                        {text.description(effect)}
                      </p>
                    </div>
                    <div className="text-10px text-text-muted">
                      {t("modal.toSelect")}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="px-4 py-2 border-t border-border bg-background-tertiary/50 flex items-center justify-between">
          <div className="text-10px text-text-muted">
            {clipType ? (
              t.rich("modal.countForType", {
                count: filteredEffects.length,
                type: typeLabel,
                b: (chunks) => (
                  <span className="text-text-secondary font-medium">
                    {chunks}
                  </span>
                ),
              })
            ) : (
              t("modal.noClipTitle")
            )}
          </div>
          <div className="flex items-center gap-3 text-10px text-text-muted">
            <span>{t("modal.navigate")}</span>
            <span>{t("modal.select")}</span>
            <span>{t("modal.close")}</span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default SearchModal;
