import { useTranslations } from "use-intl";
import React, {
  useCallback,
  useMemo,
  useEffect,
  useState,
  useRef,
} from "react";
import { useProjectStore } from "../stores/project-store";
import { ChannelStrip } from "./ChannelStrip";
import type { ChannelStripState } from "./types";
import { volumeToDb, dbToVolume, formatDb } from "./types";
import { getRealtimeAudioGraph } from "@actioneditor/core";

export interface AudioMixerProps {
  /** Whether the mixer panel is visible */
  visible?: boolean;
  /** Callback when the mixer is closed */
  onClose?: () => void;
}

/**
 * Editable dB label for the master channel – click to type an exact dB value.
 */
const MasterDbLabel: React.FC<{
  volume: number;
  onChange: (volume: number) => void;
}> = ({ volume, onChange }) => {
  const t = useTranslations("editorMisc.audioMixer");
  const dbValue = volumeToDb(volume);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.select();
    }
  }, [editing]);

  const commitValue = useCallback(() => {
    setEditing(false);
    const parsed = parseFloat(draft);
    if (Number.isNaN(parsed)) return;
    const clamped = Math.max(-60, Math.min(12, parsed));
    onChange(dbToVolume(clamped));
  }, [draft, onChange]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        commitValue();
      } else if (e.key === "Escape") {
        setEditing(false);
      }
    },
    [commitValue],
  );

  if (editing) {
    return (
      <div className="flex items-center justify-center gap-0.5">
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitValue}
          onKeyDown={handleKeyDown}
          className="w-10 text-1 font-mono text-center bg-gray-2 text-gray-12
 border border-orange-8 rounded px-0.5 py-0 outline-none
 focus:ring-1 focus:ring-orange-8"
          aria-label={t("enterMasterDb")}
        />
        <span className="text-1 text-gray-11">dB</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => {
        setDraft(formatDb(dbValue).replace("+", ""));
        setEditing(true);
      }}
      className="text-1 text-gray-11 font-mono w-12 text-center cursor-text
 hover:text-gray-12 hover:bg-gray-4 rounded px-1 transition-colors"
      title={t("typeDb")}
      aria-label={t("masterVolumeEdit", { db: formatDb(dbValue) })}
    >
      {formatDb(dbValue)} dB
    </button>
  );
};

/**
 * Master channel component for overall output control
 */
const MasterChannel: React.FC<{
  volume: number;
  peakLevel: number;
  rmsLevel: number;
  onVolumeChange: (volume: number) => void;
}> = ({ volume, peakLevel, rmsLevel, onVolumeChange }) => {
  const t = useTranslations("editorMisc.audioMixer");
  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      onVolumeChange(parseFloat(e.target.value));
    },
    [onVolumeChange],
  );

  const levelPercent = Math.min(100, Math.max(0, rmsLevel * 100));
  const peakPercent = Math.min(100, Math.max(0, peakLevel * 100));

  const getColor = (percent: number) => {
    if (percent > 90) return "bg-red-9";
    if (percent > 75) return "bg-yellow-9";
    return "bg-green-9";
  };

  return (
    <div className="flex flex-col items-center gap-2 p-3 bg-gray-2 rounded-lg min-w-ui-100 border border-gray-6">
      <div className="text-1 text-gray-11 font-bold">{t("master")}</div>

      {/* Stereo level meter */}
      <div className="flex gap-1 h-32 w-6">
        <div className="flex-1 bg-gray-3 rounded-sm overflow-hidden relative">
          <div
            className={`absolute bottom-0 left-0 right-0 transition-all duration-75 ${getColor(
              levelPercent,
            )}`}
            style={{ height: `${levelPercent}%` }}
          />
          <div
            className="absolute left-0 right-0 h-0.5 bg-white"
            style={{ bottom: `${peakPercent}%` }}
          />
        </div>
        <div className="flex-1 bg-gray-3 rounded-sm overflow-hidden relative">
          <div
            className={`absolute bottom-0 left-0 right-0 transition-all duration-75 ${getColor(
              levelPercent,
            )}`}
            style={{ height: `${levelPercent}%` }}
          />
          <div
            className="absolute left-0 right-0 h-0.5 bg-white"
            style={{ bottom: `${peakPercent}%` }}
          />
        </div>
      </div>

      {/* Master fader */}
      <MasterDbLabel volume={volume} onChange={onVolumeChange} />
      <div className="flex flex-col items-center gap-1">
        <input
          type="range"
          min="0"
          max="4"
          step="0.01"
          value={volume}
          onChange={handleChange}
          className="h-24 w-2 appearance-none bg-gray-4 rounded-full cursor-pointer
 [writing-mode:vertical-lr] [direction:rtl]
 [&::-webkit-slider-thumb]:appearance-none
 [&::-webkit-slider-thumb]:w-4
 [&::-webkit-slider-thumb]:h-6
 [&::-webkit-slider-thumb]:bg-orange-9
 [&::-webkit-slider-thumb]:rounded
 [&::-webkit-slider-thumb]:cursor-pointer
 [&::-webkit-slider-thumb]:shadow-md
 [&::-moz-range-thumb]:w-4
 [&::-moz-range-thumb]:h-6
 [&::-moz-range-thumb]:bg-orange-9
 [&::-moz-range-thumb]:rounded
 [&::-moz-range-thumb]:cursor-pointer
 [&::-moz-range-thumb]:border-0"
          aria-label={t("masterFader")}
        />
      </div>
    </div>
  );
};

/**
 * AudioMixer component
 *
 * Displays a mixing console with channel strips for each audio track.
 * Implements audio mixing functionality.
 */
export const AudioMixer: React.FC<AudioMixerProps> = ({
  visible = true,
  onClose,
}) => {
  const t = useTranslations("editorMisc.audioMixer");
  const project = useProjectStore((state) => state.project);
  const muteTrack = useProjectStore((state) => state.muteTrack);
  const soloTrack = useProjectStore((state) => state.soloTrack);
  const setTrackVolume = useProjectStore((state) => state.setTrackVolume);
  const setTrackPan = useProjectStore((state) => state.setTrackPan);

  // Use the same graph as playback so mixer volume affects preview/playback
  const audioGraphRef = useRef<ReturnType<typeof getRealtimeAudioGraph> | null>(null);

  // Local state for master volume and levels
  const [masterVolume, setMasterVolume] = useState(1);
  const [masterPeakLevel, setMasterPeakLevel] = useState(0);
  const [masterRmsLevel, setMasterRmsLevel] = useState(0);

  const [trackLevels, setTrackLevels] = useState<
    Record<string, { peak: number; rms: number }>
  >({});

  // Get audio tracks from the timeline (Requirement 20.1) – safe if project/timeline not ready
  const audioTracks = useMemo(() => {
    const tracks = project?.timeline?.tracks ?? [];
    return tracks.filter(
      (track) => track.type === "audio" || track.type === "video",
    );
  }, [project?.timeline?.tracks]);

  useEffect(() => {
    try {
      audioGraphRef.current = getRealtimeAudioGraph();
    } catch {
      audioGraphRef.current = null;
    }
  }, []);

  // Push the project's saved faders into the playback graph when the mixer
  // opens. The project is the source of truth now, so this runs in the opposite
  // direction to the old code, which read the graph into local state and
  // therefore reset every fader to unity on reload. Master volume has no project
  // field, so it still comes from the graph.
  useEffect(() => {
    if (!visible || !audioGraphRef.current) return;
    const graph = audioGraphRef.current;
    try {
      if (typeof graph.getMasterVolume === "function") {
        setMasterVolume(graph.getMasterVolume());
      }
      for (const track of audioTracks) {
        graph.updateTrackVolume(track.id, track.volume ?? 1);
        graph.updateTrackPan(track.id, track.pan ?? 0);
      }
    } catch {
      // Graph not ready yet
    }
  }, [visible, audioTracks]);

  // Check if any track has solo enabled (for Requirement 20.4)
  const hasSoloedTracks = useMemo(() => {
    return audioTracks.some((track) => track.solo);
  }, [audioTracks]);

  // Build channel strip states (Requirement 20.1)
  const channels: ChannelStripState[] = useMemo(() => {
    return audioTracks.map((track) => ({
      trackId: track.id,
      trackName: track.name,
      trackType: track.type,
      volume: track.volume ?? 1,
      pan: track.pan ?? 0,
      muted: track.muted,
      solo: track.solo,
      peakLevel: trackLevels[track.id]?.peak ?? 0,
      rmsLevel: trackLevels[track.id]?.rms ?? 0,
    }));
  }, [audioTracks, trackLevels]);

  // Fader and pan live on the track, so they persist with the project and reach
  // the export. The graph update keeps playback in sync without a re-schedule.
  const handleVolumeChange = useCallback(
    (trackId: string, volume: number) => {
      setTrackVolume(trackId, volume);
      audioGraphRef.current?.updateTrackVolume(trackId, volume);
    },
    [setTrackVolume],
  );

  const handlePanChange = useCallback(
    (trackId: string, pan: number) => {
      setTrackPan(trackId, pan);
      audioGraphRef.current?.updateTrackPan(trackId, pan);
    },
    [setTrackPan],
  );

  // Handle mute toggle (Requirement 20.5)
  const handleMuteToggle = useCallback(
    async (trackId: string) => {
      const track = audioTracks.find((t) => t.id === trackId);
      if (track) {
        await muteTrack(trackId, !track.muted);
      }
    },
    [audioTracks, muteTrack],
  );

  // Handle solo toggle (Requirement 20.4)
  const handleSoloToggle = useCallback(
    async (trackId: string) => {
      const track = audioTracks.find((t) => t.id === trackId);
      if (track) {
        await soloTrack(trackId, !track.solo);
      }
    },
    [audioTracks, soloTrack],
  );

  // Handle master volume change
  const handleMasterVolumeChange = useCallback((volume: number) => {
    setMasterVolume(volume);
    audioGraphRef.current?.setMasterVolume(volume);
  }, []);

  // Level metering – based on track volume and mute/solo
  useEffect(() => {
    if (!visible) return;

    const interval = setInterval(() => {
      const newLevels: Record<string, { peak: number; rms: number }> = {};

      audioTracks.forEach((track) => {
        const isAudible =
          !track.muted && (!hasSoloedTracks || track.solo);
        const trackVolume = track.volume ?? 1;

        if (isAudible && trackVolume > 0) {
          // Calculate levels based on track volume
          const baseLevel = trackVolume * 0.4;
          newLevels[track.id] = {
            peak: Math.min(1, baseLevel * 1.2),
            rms: baseLevel,
          };
        } else {
          newLevels[track.id] = { peak: 0, rms: 0 };
        }
      });

      setTrackLevels(newLevels);

      // Update master levels from active tracks
      const activeLevels = Object.values(newLevels).filter((l) => l.rms > 0);
      if (activeLevels.length > 0) {
        const avgRms =
          activeLevels.reduce((sum, l) => sum + l.rms, 0) / activeLevels.length;
        const maxPeak = Math.max(...activeLevels.map((l) => l.peak));
        setMasterRmsLevel(Math.min(1, avgRms * masterVolume));
        setMasterPeakLevel(Math.min(1, maxPeak * masterVolume));
      } else {
        setMasterRmsLevel(0);
        setMasterPeakLevel(0);
      }
    }, 100);

    return () => clearInterval(interval);
  }, [visible, audioTracks, hasSoloedTracks, masterVolume]);

  if (!visible) return null;

  return (
    <div
      className="bg-gray-2 border-t border-gray-6 p-4"
      data-testid="audio-mixer"
      role="region"
      aria-label={t("console")}
    >
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-4 font-semibold text-gray-12">{t("title")}</h2>
        {onClose && (
          <button
            onClick={onClose}
            className="text-gray-11 hover:text-gray-12 transition-colors"
            aria-label={t("close")}
          >
            ✕
          </button>
        )}
      </div>

      {/* Channel strips container */}
      <div className="flex gap-2 overflow-x-auto pb-2">
        {/* Track channel strips (Requirement 20.1) */}
        {channels.length > 0 ? (
          channels.map((channel) => (
            <ChannelStrip
              key={channel.trackId}
              channel={channel}
              onVolumeChange={handleVolumeChange}
              onPanChange={handlePanChange}
              onMuteToggle={handleMuteToggle}
              onSoloToggle={handleSoloToggle}
              hasSoloedTracks={hasSoloedTracks}
            />
          ))
        ) : (
          <div className="text-gray-11 text-2 py-8 px-4">
            {t("empty")}
          </div>
        )}

        {/* Separator */}
        {channels.length > 0 && (
          <div className="w-px bg-gray-4 mx-2 self-stretch" />
        )}

        {/* Master channel */}
        <MasterChannel
          volume={masterVolume}
          peakLevel={masterPeakLevel}
          rmsLevel={masterRmsLevel}
          onVolumeChange={handleMasterVolumeChange}
        />
      </div>

      {/* Status bar */}
      <div className="mt-3 pt-3 border-t border-gray-6 flex items-center justify-between text-1 text-gray-11">
        <span>
          {t("channelCount", { count: channels.length })}
          {hasSoloedTracks && (
            <span className="ml-2 text-yellow-11">{t("soloActive")}</span>
          )}
        </span>
        <span>
          {t("format", {
            rate: project.settings.sampleRate,
            channels: project.settings.channels,
          })}
        </span>
      </div>
    </div>
  );
};

export default AudioMixer;
