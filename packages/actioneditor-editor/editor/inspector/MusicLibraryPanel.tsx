import React, { useState, useCallback, useMemo, useEffect } from "react";
import { useTranslations } from "use-intl";
import {
  ArrowLeftRight,
  Music,
  Zap,
  Play,
  Pause,
  Plus,
  Loader2,
  Search,
  Clock,
  Volume2,
} from "lucide-react";
import { Input } from "@actioneditor/ui";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
import { toast } from "../../stores/notification-store";
import { persistImportedMedia } from "../../services/local-media-persist";
import { soundCatalogRegistry } from "@actioneditor/core";
import { usePresetList } from "./usePresetList";
import {
  MUSIC_GENRES,
  SFX_CATEGORIES,
  MOOD_TAGS,
  type SoundItem,
  type MusicGenre,
  type SFXCategory,
  type MoodTag,
} from "@actioneditor/core";

type TabType = "music" | "sfx";

/** File extension for the audio types a preset-pack sound may be. */
const AUDIO_FILE_EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/webm": "webm",
  "audio/flac": "flac",
};

interface SoundCardProps {
  sound: SoundItem;
  isPlaying: boolean;
  busy: boolean;
  onPlay: () => void;
  onStop: () => void;
  onAdd: () => void;
  /** Set when the panel is pointed at a clip; becomes the primary action. */
  onUse?: () => void;
}

const SoundCard: React.FC<SoundCardProps> = ({
  sound,
  isPlaying,
  busy,
  onPlay,
  onStop,
  onAdd,
  onUse,
}) => {
  const t = useTranslations("inspectorSections.musicLibraryPanel");
  const formatDuration = (seconds: number): string => {
    if (seconds < 60) {
      return `${seconds.toFixed(1)}s`;
    }
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  return (
    <div className="p-2 rounded-lg border border-border bg-background-tertiary hover:border-primary/50 transition-colors">
      <div className="flex items-center gap-2">
        <button
          onClick={isPlaying ? onStop : onPlay}
          className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
            isPlaying
              ? "bg-primary text-primary-foreground"
              : "bg-background-secondary hover:bg-primary/20"
          }`}
        >
          {isPlaying ? (
            <Pause size={14} />
          ) : (
            <Play size={14} className="ml-0.5" />
          )}
        </button>
        <div className="flex-1 min-w-0">
          <div className="text-10px font-medium text-text-primary truncate">
            {sound.name}
          </div>
          <div className="flex items-center gap-2 mt-0.5">
            <div className="flex items-center gap-1 text-9px text-text-muted">
              <Clock size={10} />
              <span>{formatDuration(sound.duration)}</span>
            </div>
            {sound.bpm && (
              <span className="text-9px text-text-muted">
                {sound.bpm} BPM
              </span>
            )}
          </div>
        </div>
        {onUse && (
          <button
            onClick={onUse}
            disabled={busy}
            className="p-1.5 rounded-md bg-primary text-primary-foreground hover:bg-primary/80 transition-colors disabled:opacity-40"
            title={t("useForClip")}
          >
            {busy ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <ArrowLeftRight size={14} />
            )}
          </button>
        )}
        <button
          onClick={onAdd}
          disabled={busy}
          className="p-1.5 rounded-md bg-primary/20 hover:bg-primary text-primary hover:text-white transition-colors disabled:opacity-40"
          title={onUse ? t("addAsNewClip") : t("addToTimeline")}
        >
          {busy && !onUse ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <Plus size={14} />
          )}
        </button>
      </div>
      {sound.tags.length > 0 && (
        <div className="flex flex-wrap gap-1 mt-2">
          {sound.tags.slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="px-1.5 py-0.5 text-8px bg-background-secondary text-text-muted rounded"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

export interface MusicLibraryPanelProps {
  /**
   * An audio clip to point at the picked sound. Adds a "Use for this clip"
   * action, which is what the Inspector wants: the clip stays where it is on
   * the timeline and only its source changes.
   */
  clipId?: string;
  /** Track the add action lands on. Defaults to a new audio track. */
  trackId?: string;
  /** Timeline second the add action lands on. Defaults to the timeline end. */
  insertTime?: number;
  /** Fires once a sound is on the timeline, with the new clip's id when known. */
  onAdded?: (clipId: string | null) => void;
  /** The panel's own title badge, redundant when the host already has one. */
  showHeader?: boolean;
  /** Height of the scrolling results list. */
  listClassName?: string;
}

export const MusicLibraryPanel: React.FC<MusicLibraryPanelProps> = ({
  clipId,
  trackId,
  insertTime,
  onAdded,
  showHeader = true,
  listClassName = "max-h-64",
}) => {
  const t = useTranslations("inspectorSections.musicLibraryPanel");
  /** Catalog names come from core; show ours by id, theirs when we have none. */
  const catalogName = (group: string, id: string, fallback: string) =>
    t.has(`${group}.${id}` as never) ? t(`${group}.${id}` as never) : fallback;
  const getSoundLibraryEngine = useEngineStore(
    (state) => state.getSoundLibraryEngine,
  );
  const importMedia = useProjectStore((state) => state.importMedia);
  const project = useProjectStore((state) => state.project);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabType>("music");
  const [selectedGenre, setSelectedGenre] = useState<MusicGenre | "all">("all");
  const [selectedSfxCategory, setSelectedSfxCategory] = useState<
    SFXCategory | "all"
  >("all");
  const [selectedMoods, setSelectedMoods] = useState<MoodTag[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [allMusic, setAllMusic] = useState<SoundItem[]>([]);
  const [allSfx, setAllSfx] = useState<SoundItem[]>([]);

  // The engine lists preset-pack sounds after its own; re-read when a pack is
  // installed or removed.
  const packSounds = usePresetList(soundCatalogRegistry);

  useEffect(() => {
    let cancelled = false;
    const loadSounds = async () => {
      const engine = await getSoundLibraryEngine();
      await engine.ensureInitialized();
      if (!cancelled) {
        setAllMusic(engine.getMusic());
        setAllSfx(engine.getSFX());
      }
    };
    loadSounds();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getSoundLibraryEngine, packSounds]);

  const sounds = useMemo(() => {
    let results = activeTab === "music" ? allMusic : allSfx;
    if (results.length === 0) return [];

    if (activeTab === "music" && selectedGenre !== "all") {
      results = results.filter((s) => s.subcategory === selectedGenre);
    }

    if (activeTab === "sfx" && selectedSfxCategory !== "all") {
      results = results.filter((s) => s.subcategory === selectedSfxCategory);
    }

    if (selectedMoods.length > 0) {
      results = results.filter((s) =>
        s.mood?.some((m) => selectedMoods.includes(m)),
      );
    }

    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      results = results.filter(
        (s) =>
          s.name.toLowerCase().includes(query) ||
          s.tags.some((t) => t.toLowerCase().includes(query)),
      );
    }

    return results;
  }, [
    allMusic,
    allSfx,
    activeTab,
    selectedGenre,
    selectedSfxCategory,
    selectedMoods,
    searchQuery,
  ]);

  const handlePlay = useCallback(
    async (sound: SoundItem) => {
      const engine = await getSoundLibraryEngine();

      if (playingId === sound.id) {
        engine.stopPreview();
        setPlayingId(null);
      } else {
        engine.stopPreview();
        setPlayingId(sound.id);
        await engine.previewSound(sound);
      }
    },
    [getSoundLibraryEngine, playingId],
  );

  const handleStop = useCallback(async () => {
    const engine = await getSoundLibraryEngine();
    engine.stopPreview();
    setPlayingId(null);
  }, [getSoundLibraryEngine]);

  /** The generated sound as a media-library item, or null once it has failed. */
  const importSound = useCallback(
    async (sound: SoundItem): Promise<string | null> => {
      const engine = await getSoundLibraryEngine();
      const blob = engine.getSoundBlob(sound.id);
      if (!blob) {
        toast.error(t("loadFailed"), sound.name);
        return null;
      }

      // The engine's own sounds are generated WAVs. A preset-pack sound keeps
      // the type its pack gave it.
      const packType = AUDIO_FILE_EXTENSIONS[blob.type] ? blob.type : null;
      const file = packType
        ? new File([blob], `${sound.name}.${AUDIO_FILE_EXTENSIONS[packType]}`, { type: packType })
        : new File([blob], `${sound.name}.wav`, { type: "audio/wav" });
      const importResult = await importMedia(file);
      if (!importResult.success || !importResult.actionId) {
        toast.error(
          t("importFailed"),
          importResult.error?.message || sound.name,
        );
        return null;
      }
      // A generated sound is only bytes in this tab, and a saved template
      // wrote its clip with no src. Uploaded like a file from this computer,
      // the template keeps it (services/local-media-persist.ts).
      void persistImportedMedia(importResult.actionId, file);
      return importResult.actionId;
    },
    [getSoundLibraryEngine, importMedia, t],
  );

  const handleAddToTimeline = useCallback(
    async (sound: SoundItem) => {
      if (!project) return;
      setBusyId(sound.id);
      try {
        const mediaId = await importSound(sound);
        if (!mediaId) return;

        const store = useProjectStore.getState();
        if (!trackId) {
          await store.addClipToNewTrack(mediaId);
          toast.success(t("addedNewTrack"), sound.name);
          onAdded?.(null);
          return;
        }

        const before = new Set(
          store.project.timeline.tracks
            .find((t) => t.id === trackId)
            ?.clips.map((c) => c.id) ?? [],
        );
        const result = await store.addClip(trackId, mediaId, insertTime ?? 0);
        if (!result.success) {
          toast.error(
            t("addFailed"),
            result.error?.message || sound.name,
          );
          return;
        }
        const created = useProjectStore
          .getState()
          .project.timeline.tracks.find((t) => t.id === trackId)
          ?.clips.find((c) => !before.has(c.id));
        toast.success(t("addedToTimeline"), sound.name);
        onAdded?.(created?.id ?? null);
      } finally {
        setBusyId(null);
      }
    },
    [project, importSound, trackId, insertTime, onAdded, t],
  );

  const handleUseForClip = useCallback(
    async (sound: SoundItem) => {
      if (!project || !clipId) return;
      setBusyId(sound.id);
      try {
        const mediaId = await importSound(sound);
        if (!mediaId) return;

        const clip = useProjectStore.getState().getClip(clipId);
        if (!useProjectStore.getState().swapClipMedia(clipId, mediaId)) {
          toast.error(t("replaceFailed"), sound.name);
          return;
        }

        // Play the new sound from its start, and shorten the clip when the
        // sound runs out before the clip does. Never lengthen it — growing the
        // clip would run it into whatever sits next on the track.
        if (clip) {
          const outPoint = Math.min(clip.duration, sound.duration);
          const alreadyFits =
            clip.inPoint === 0 && Math.abs(clip.outPoint - outPoint) < 0.001;
          if (outPoint > 0 && !alreadyFits) {
            await useProjectStore.getState().trimClip(clipId, 0, outPoint);
          }
        }
        toast.success(t("replaced"), sound.name);
      } finally {
        setBusyId(null);
      }
    },
    [project, clipId, importSound, t],
  );

  const toggleMood = useCallback((mood: MoodTag) => {
    setSelectedMoods((prev) =>
      prev.includes(mood) ? prev.filter((m) => m !== mood) : [...prev, mood],
    );
  }, []);

  return (
    <div className="space-y-3">
      {showHeader && (
        <div className="flex items-center gap-2 p-2 bg-primary/10 rounded-lg border border-primary/30">
          <Music size={16} className="text-primary" />
          <div>
            <span className="text-11px font-medium text-text-primary">
              {t("header")}
            </span>
            <p className="text-9px text-text-muted">{t("royaltyFree")}</p>
          </div>
        </div>
      )}

      {clipId && (
        <p className="text-9px text-text-muted">
          <ArrowLeftRight size={9} className="inline -mt-0.5 mr-1" />
          {t("swapHint")}
          <Plus size={9} className="inline -mt-0.5 ml-2 mr-1" />
          {t("addHint")}
        </p>
      )}

      <div className="flex gap-1">
        <button
          onClick={() => setActiveTab("music")}
          className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-10px transition-colors ${
            activeTab === "music"
              ? "bg-primary text-primary-foreground font-medium"
              : "bg-background-tertiary text-text-secondary hover:text-text-primary"
          }`}
        >
          <Music size={12} />
          {t("music")}
        </button>
        <button
          onClick={() => setActiveTab("sfx")}
          className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-10px transition-colors ${
            activeTab === "sfx"
              ? "bg-primary text-primary-foreground font-medium"
              : "bg-background-tertiary text-text-secondary hover:text-text-primary"
          }`}
        >
          <Zap size={12} />
          {t("soundFx")}
        </button>
      </div>

      <div className="relative">
        <Search
          size={14}
          className="absolute left-2 top-1/2 -translate-y-1/2 text-text-muted z-10"
        />
        <Input
          type="text"
          placeholder={t("searchPlaceholder")}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="pl-8 text-10px bg-background-secondary border-border h-8"
        />
      </div>

      {activeTab === "music" && (
        <div className="flex gap-1 overflow-x-auto pb-1">
          <button
            onClick={() => setSelectedGenre("all")}
            className={`px-2 py-1 rounded text-9px whitespace-nowrap transition-colors ${
              selectedGenre === "all"
                ? "bg-primary text-primary-foreground"
                : "bg-background-tertiary text-text-muted hover:text-text-primary"
            }`}
          >
            {t("all")}
          </button>
          {MUSIC_GENRES.map((genre) => (
            <button
              key={genre.id}
              onClick={() => setSelectedGenre(genre.id)}
              className={`px-2 py-1 rounded text-9px whitespace-nowrap transition-colors ${
                selectedGenre === genre.id
                  ? "bg-primary text-primary-foreground"
                  : "bg-background-tertiary text-text-muted hover:text-text-primary"
              }`}
            >
              {catalogName("genres", genre.id, genre.name)}
            </button>
          ))}
        </div>
      )}

      {activeTab === "sfx" && (
        <div className="flex gap-1 overflow-x-auto pb-1">
          <button
            onClick={() => setSelectedSfxCategory("all")}
            className={`px-2 py-1 rounded text-9px whitespace-nowrap transition-colors ${
              selectedSfxCategory === "all"
                ? "bg-primary text-primary-foreground"
                : "bg-background-tertiary text-text-muted hover:text-text-primary"
            }`}
          >
            {t("all")}
          </button>
          {SFX_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              onClick={() => setSelectedSfxCategory(cat.id)}
              className={`px-2 py-1 rounded text-9px whitespace-nowrap transition-colors ${
                selectedSfxCategory === cat.id
                  ? "bg-primary text-primary-foreground"
                  : "bg-background-tertiary text-text-muted hover:text-text-primary"
              }`}
            >
              {catalogName("sfxCategories", cat.id, cat.name)}
            </button>
          ))}
        </div>
      )}

      {activeTab === "music" && (
        <div className="flex flex-wrap gap-1">
          {MOOD_TAGS.slice(0, 6).map((mood) => (
            <button
              key={mood.id}
              onClick={() => toggleMood(mood.id)}
              className={`px-2 py-0.5 rounded-full text-8px transition-colors ${
                selectedMoods.includes(mood.id)
                  ? "bg-primary text-primary-foreground"
                  : "bg-background-secondary text-text-muted hover:text-text-primary"
              }`}
            >
              {catalogName("moods", mood.id, mood.name)}
            </button>
          ))}
        </div>
      )}

      <div className={`space-y-2 overflow-y-auto ${listClassName}`}>
        {sounds.length === 0 ? (
          <div className="text-center py-6">
            <Volume2
              size={24}
              className="mx-auto mb-2 text-text-muted opacity-50"
            />
            <p className="text-10px text-text-muted">{t("noSounds")}</p>
            <p className="text-9px text-text-muted mt-1">
              {t("adjustFilters")}
            </p>
          </div>
        ) : (
          sounds.map((sound) => (
            <SoundCard
              key={sound.id}
              sound={sound}
              isPlaying={playingId === sound.id}
              busy={busyId === sound.id}
              onPlay={() => handlePlay(sound)}
              onStop={handleStop}
              onAdd={() => handleAddToTimeline(sound)}
              onUse={clipId ? () => handleUseForClip(sound) : undefined}
            />
          ))
        )}
      </div>

      <p className="text-9px text-text-muted text-center">
        {activeTab === "music"
          ? t("tracksAvailable", { count: sounds.length })
          : t("effectsAvailable", { count: sounds.length })}
      </p>
    </div>
  );
};

export default MusicLibraryPanel;
