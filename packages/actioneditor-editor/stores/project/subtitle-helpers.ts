import {
  DEFAULT_SUBTITLE_STYLE,
  type Project,
  type Subtitle,
} from "@actioneditor/core";

// The default a new cue gets is core's (text/caption-style-presets.ts), the
// one every path that creates a caption uses. This folder had its own (Inter
// 24, no plate) and its own list of named styles; nothing read the list (the
// store applies a named style through SubtitleEngine), and both are gone.
export { DEFAULT_SUBTITLE_STYLE };

export function parseSRT(content: string): {
  subtitles: Subtitle[];
  errors: string[];
} {
  const subtitles: Subtitle[] = [];
  const errors: string[] = [];
  // A file saved on Windows ends its lines with \r\n (an old Mac one with \r).
  const blocks = content
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n\n+/);

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split("\n").filter((line) => line.trim());
    if (lines.length < 3) {
      errors.push(
        `Block ${i + 1}: Invalid format (needs index, timecode, and text)`,
      );
      continue;
    }

    const timecodeMatch = lines[1].match(
      /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/,
    );
    if (!timecodeMatch) {
      errors.push(`Block ${i + 1}: Invalid timecode format`);
      continue;
    }

    const startTime =
      parseInt(timecodeMatch[1]) * 3600 +
      parseInt(timecodeMatch[2]) * 60 +
      parseInt(timecodeMatch[3]) +
      parseInt(timecodeMatch[4]) / 1000;

    const endTime =
      parseInt(timecodeMatch[5]) * 3600 +
      parseInt(timecodeMatch[6]) * 60 +
      parseInt(timecodeMatch[7]) +
      parseInt(timecodeMatch[8]) / 1000;

    const text = lines.slice(2).join("\n");

    subtitles.push({
      id: `subtitle-${Date.now()}-${i}`,
      text,
      startTime,
      endTime,
      style: { ...DEFAULT_SUBTITLE_STYLE },
    });
  }

  return { subtitles, errors };
}

export function generateSRT(subtitles: Subtitle[]): string {
  const sortedSubtitles = [...subtitles].sort(
    (a, b) => a.startTime - b.startTime,
  );

  return sortedSubtitles
    .map((sub, index) => {
      const formatTime = (seconds: number): string => {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        const ms = Math.round((seconds % 1) * 1000);
        return `${h.toString().padStart(2, "0")}:${m
          .toString()
          .padStart(2, "0")}:${s.toString().padStart(2, "0")},${ms
          .toString()
          .padStart(3, "0")}`;
      };

      return `${index + 1}\n${formatTime(sub.startTime)} --> ${formatTime(
        sub.endTime,
      )}\n${sub.text}`;
    })
    .join("\n\n");
}

export function addSubtitleToProject(
  project: Project,
  subtitle: Subtitle,
): Project {
  // Auto-create a captions track if none exists
  const hasCaptionsTrack = project.timeline.tracks.some(
    (t) => t.type === "captions",
  );
  const tracks = hasCaptionsTrack
    ? project.timeline.tracks
    : [
        ...project.timeline.tracks,
        {
          id: `captions-track-${Date.now()}`,
          name: "Captions 1",
          type: "captions" as const,
          clips: [] as Project["timeline"]["tracks"][number]["clips"],
          transitions: [] as Project["timeline"]["tracks"][number]["transitions"],
          hidden: false,
          locked: false,
          muted: false,
          solo: false,
        },
      ];

  return {
    ...project,
    timeline: {
      ...project.timeline,
      tracks,
      subtitles: [...project.timeline.subtitles, subtitle],
    },
    modifiedAt: Date.now(),
  };
}

export function removeSubtitleFromProject(
  project: Project,
  subtitleId: string,
): Project {
  return {
    ...project,
    timeline: {
      ...project.timeline,
      subtitles: project.timeline.subtitles.filter((s) => s.id !== subtitleId),
    },
    modifiedAt: Date.now(),
  };
}

export function updateSubtitleInProject(
  project: Project,
  subtitleId: string,
  updates: Partial<Subtitle>,
): Project {
  return {
    ...project,
    timeline: {
      ...project.timeline,
      subtitles: project.timeline.subtitles.map((s) =>
        s.id === subtitleId ? { ...s, ...updates } : s,
      ),
    },
    modifiedAt: Date.now(),
  };
}
