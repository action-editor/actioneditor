import React, {
  useRef,
  useCallback,
  useEffect,
  useState,
  useMemo,
} from "react";
import { useTranslations } from "use-intl";
import { formatFromEndTimecode, formatTimecode } from "./utils";
import {
  getBeatSyncBridge,
  type BeatSyncState,
} from "../../bridges/beat-sync-bridge";
import { useTimelineBands } from "./use-timeline-bands";
import {
  layoutSplitRuler,
  seekTimeForPixel,
  splitRulerTicks,
} from "./split-ruler";

interface TimeRulerProps {
  duration: number;
  pixelsPerSecond: number;
  scrollX: number;
  viewportWidth: number;
  onSeek: (time: number) => void;
  onScrubStart?: () => void;
  onScrubEnd?: () => void;
}

export const TimeRuler: React.FC<TimeRulerProps> = ({
  pixelsPerSecond,
  scrollX,
  viewportWidth,
  onSeek,
  onScrubStart,
  onScrubEnd,
}) => {
  const t = useTranslations("timeline.ruler");
  const rulerRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [beatState, setBeatState] = useState<BeatSyncState>(() =>
    getBeatSyncBridge().getState(),
  );

  useEffect(() => {
    const bridge = getBeatSyncBridge();
    const unsubscribe = bridge.subscribe(setBeatState);
    return unsubscribe;
  }, []);

  const safePixelsPerSecond = pixelsPerSecond > 0 ? pixelsPerSecond : 100;
  const visibleStart = scrollX / safePixelsPerSecond;
  const visibleEnd = (scrollX + viewportWidth) / safePixelsPerSecond;

  const visibleBeatMarkers = useMemo(() => {
    if (beatState.beatMarkers.length === 0) return [];
    const buffer = 1;
    return beatState.beatMarkers.filter(
      (marker) =>
        marker.time >= visibleStart - buffer &&
        marker.time <= visibleEnd + buffer,
    );
  }, [beatState.beatMarkers, visibleStart, visibleEnd]);

  const getTickConfig = () => {
    if (safePixelsPerSecond > 500) {
      return { minor: 0.01, major: 0.1, labelEvery: 0.5 };
    }
    if (safePixelsPerSecond > 200) {
      return { minor: 0.05, major: 0.5, labelEvery: 1 };
    }
    if (safePixelsPerSecond > 100) {
      return { minor: 0.1, major: 1, labelEvery: 1 };
    }
    if (safePixelsPerSecond > 50) {
      return { minor: 0.5, major: 1, labelEvery: 5 };
    }
    if (safePixelsPerSecond > 20) {
      return { minor: 1, major: 5, labelEvery: 5 };
    }
    return { minor: 5, major: 10, labelEvery: 10 };
  };

  const tickConfig = getTickConfig();

  /**
   * When a clip's length is not yet known the clock is not one 0→T bar: it is
   * regions separated by `//` gutters, with the tail counting back from the end.
   * See split-ruler.ts.
   */
  const { bands, indeterminate } = useTimelineBands();
  const splitLayout = useMemo(
    () =>
      indeterminate ? layoutSplitRuler(bands, safePixelsPerSecond) : null,
    [indeterminate, bands, safePixelsPerSecond],
  );

  const splitTicks = useMemo(
    () =>
      splitLayout
        ? splitRulerTicks(
            splitLayout,
            safePixelsPerSecond,
            tickConfig,
            (s) => formatTimecode(s).slice(3),
            (s) => formatFromEndTimecode(s),
          )
        : [],
    // biome-ignore lint/correctness/useExhaustiveDependencies: tickConfig is
    // derived from safePixelsPerSecond on every render.
    [splitLayout, safePixelsPerSecond],
  );

  const rawStartTick = Math.floor(visibleStart / tickConfig.minor) * tickConfig.minor;
  const startTick = Math.max(0, rawStartTick);

  interface TickMark {
    time: number;
    isMajor: boolean;
    showLabel: boolean;
  }

  const ticks: TickMark[] = [];
  if (!splitLayout) {
    for (let t = startTick; t <= visibleEnd + tickConfig.minor; t += tickConfig.minor) {
      if (t < 0) continue;
      const roundedTime = Math.round(t * 10000) / 10000;
      if (!isFinite(roundedTime) || isNaN(roundedTime)) continue;
      const isMajor = roundedTime === 0 || Math.abs(roundedTime % tickConfig.major) < 0.0001;
      const showLabel = roundedTime === 0 || Math.abs(roundedTime % tickConfig.labelEvery) < 0.0001;
      ticks.push({ time: roundedTime, isMajor, showLabel });
    }
  }

  const scrollXRef = useRef(scrollX);
  scrollXRef.current = scrollX;
  const layoutRef = useRef(splitLayout);
  layoutRef.current = splitLayout;

  const getTimeFromEvent = useCallback(
    (e: MouseEvent | React.MouseEvent): number | null => {
      const grandparent = rulerRef.current?.parentElement?.parentElement;
      if (!grandparent) return 0;
      const rect = grandparent.getBoundingClientRect();
      const x = e.clientX - rect.left + scrollXRef.current;
      const layout = layoutRef.current;
      // Inside a gutter there is no time to seek to. Refusing is better than
      // jumping to a number invented from a fixed pixel width.
      if (layout) return seekTimeForPixel(layout, safePixelsPerSecond, x);
      return Math.max(0, x / safePixelsPerSecond);
    },
    [safePixelsPerSecond],
  );

  // The ruler scrubbed with mouse events only, so a finger on it did nothing.
  // It follows pointer events now and is `touch-action: none`: the ruler is
  // not a scroll surface, and a finger dragging along it scrubs the playhead
  // as the mouse does. A second finger is ignored.
  const scrubPointerId = useRef<number>(-1);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !e.isPrimary) return;
      scrubPointerId.current = e.pointerId;
      setIsDragging(true);
      onScrubStart?.();
      const time = getTimeFromEvent(e);
      if (time !== null) onSeek(time);
    },
    [getTimeFromEvent, onSeek, onScrubStart],
  );

  // The mouse event a press also sends: as before, it starts no text
  // selection and goes no further.
  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  useEffect(() => {
    if (!isDragging) return;
    const pointerId = scrubPointerId.current;

    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      e.preventDefault();
      const time = getTimeFromEvent(e);
      if (time !== null) onSeek(time);
    };

    // A press the browser takes away ends the scrub as a release does.
    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      e.preventDefault();
      setIsDragging(false);
      onScrubEnd?.();
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDragging, getTimeFromEvent, onSeek, onScrubEnd]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer scrub on the ruler; the keyboard moves the playhead with the PlayheadSlider (arrows, Shift+arrows, Home/End)
    <div
      ref={rulerRef}
      className={`h-8 border-b border-border flex items-end relative bg-background-secondary select-none touch-none ${
        isDragging ? "cursor-grabbing" : "cursor-pointer"
      }`}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
      style={{ cursor: isDragging ? "grabbing" : "pointer" }}
    >
      {ticks.map((tick) => (
        <div
          key={`tick-${tick.time}`}
          className={`absolute border-l pointer-events-none ${
            tick.isMajor
              ? "border-border h-4"
              : "border-border/50 h-2"
          }`}
          style={{ left: `${tick.time * safePixelsPerSecond}px` }}
        >
          {tick.showLabel && tick.time >= 0 && (
            <span className="block text-9px leading-[1.2] font-mono text-text-muted pl-1 whitespace-nowrap">
              {formatTimecode(Math.max(0, tick.time)).slice(3)}
            </span>
          )}
        </div>
      ))}

      {/* Elastic gutters: an indeterminate span, drawn at a fixed width because
          there is no duration to scale it by. */}
      {splitLayout?.segments
        .filter((segment) => segment.duration <= 0)
        .map((segment) => (
          <div
            key={`gutter-${segment.kind}-${segment.sourceClipId ?? segment.x}`}
            title={t("elasticGutter")}
            className="absolute inset-y-0 flex items-center justify-center bg-[repeating-linear-gradient(135deg,transparent,transparent_3px,var(--gray-a6)_3px,var(--gray-a6)_6px)] border-x border-dashed border-text-muted/50"
            style={{ left: `${segment.x}px`, width: `${segment.width}px` }}
          >
            <span className="text-10px font-mono font-bold text-text-muted/80">
              {"//"}
            </span>
          </div>
        ))}

      {splitTicks.map((tick, i) => (
        <div
          key={`split-tick-${i}`}
          className={`absolute border-l pointer-events-none ${
            tick.isMajor ? "border-border h-4" : "border-border/50 h-2"
          }`}
          style={{ left: `${tick.x}px` }}
        >
          {tick.label && (
            <span
              className={`block text-9px leading-[1.2] font-mono pl-1 whitespace-nowrap ${
                tick.fromEnd ? "text-amber-11/80" : "text-text-muted"
              }`}
            >
              {tick.label}
            </span>
          )}
        </div>
      ))}

      {visibleBeatMarkers.map((marker) => (
        <div
          key={`beat-ruler-${marker.index}`}
          className={`absolute bottom-0 pointer-events-none ${
            marker.isDownbeat
              ? "w-[2px] h-5 bg-orange-9"
              : "w-px h-3 bg-orange-9/50"
          }`}
          style={{ left: `${marker.time * safePixelsPerSecond}px` }}
        />
      ))}

      {beatState.beatAnalysis && (
        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5 bg-orange-9/20 px-2 py-0.5 rounded text-9px text-orange-11 font-medium pointer-events-none">
          <span className="opacity-70">♪</span>
          <span>{beatState.beatAnalysis.bpm} BPM</span>
        </div>
      )}
    </div>
  );
};
