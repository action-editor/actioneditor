import {
  Video,
  Captions,
  Cloud,
  FolderOpen,
  Wand2,
  Frame,
  Scissors,
  AudioLines,
  Move,
  Focus,
  Clock,
  AlignCenter,
  Layers,
  Zap,
  Sparkles,
  Route,
  Atom,
  Sliders,
  Eye,
  Square,
  Palette,
  Mic,
  Music2,
  Type,
} from "lucide-react";

export interface SearchItem {
  id: string;
  name: string;
  category: string;
  keywords: string[];
  icon: React.ElementType;
  description: string;
  sectionId: string;
  visibleFor: string[];
}

export const SECTION_REGISTRY: SearchItem[] = [
  { id: "auto-captions", name: "AI Auto-Captions", category: "AI", keywords: ["caption", "subtitle", "transcribe", "whisper", "speech", "text", "audio", "voiceover", "narration", "script", "karaoke"], icon: Captions, description: "Caption a video or audio clip — from its script when we wrote one, otherwise by transcribing it", sectionId: "auto-captions", visibleFor: ["video", "audio"] },
  { id: "background-removal", name: "Background Removal", category: "AI", keywords: ["background", "remove", "ai", "mask", "cutout", "person"], icon: Wand2, description: "AI-powered background removal", sectionId: "background-removal", visibleFor: ["video"] },
  { id: "auto-reframe", name: "Auto Reframe", category: "AI", keywords: ["reframe", "crop", "aspect", "ratio", "resize", "auto"], icon: Frame, description: "AI-powered aspect ratio reframing", sectionId: "auto-reframe", visibleFor: ["video"] },
  { id: "auto-cut-silence", name: "Auto Cut Silence", category: "AI", keywords: ["silence", "cut", "trim", "remove", "auto", "gaps"], icon: Scissors, description: "Automatically remove silent sections", sectionId: "auto-cut-silence", visibleFor: ["video", "audio"] },
  { id: "talking-portrait", name: "Local Talking Portrait", category: "AI", keywords: ["talking", "portrait", "avatar", "lipsync", "lip", "sync", "tts", "voice", "presenter", "still", "joyvasa", "liveportrait"], icon: Wand2, description: "Turn a still and a script into a talking clip in the browser", sectionId: "talking-portrait", visibleFor: ["video"] },
  { id: "presenter", name: "AI Presenter & Voice", category: "AI", keywords: ["presenter", "avatar", "voice", "language", "kokoro", "clone", "speaker", "narrate", "script", "tts", "expressiveness", "character", "vrm", "talking", "object"], icon: Wand2, description: "Edit a presenter's character, script and voice, then re-generate", sectionId: "presenter", visibleFor: ["video", "presenter"] },
  { id: "presenter-add", name: "Add AI Presenter", category: "AI", keywords: ["presenter", "add", "new", "avatar", "character", "vrm", "talking", "object", "narrate", "script", "host"], icon: Wand2, description: "Add a 3D avatar or talking character that speaks a script", sectionId: "presenter-add", visibleFor: ["all"] },
  { id: "voiceover", name: "AI Voiceover", category: "AI", keywords: ["voiceover", "voice", "over", "narration", "narrate", "tts", "text", "speech", "kokoro", "clone", "script", "speak", "read"], icon: Mic, description: "Write a script and pick the voice that reads it, then re-generate", sectionId: "voiceover", visibleFor: ["audio"] },
  { id: "beat-sync", name: "Beat Sync", category: "Audio", keywords: ["beat", "sync", "rhythm", "music", "tempo", "bpm"], icon: AudioLines, description: "Sync clips to audio beats", sectionId: "beat-sync", visibleFor: ["audio"] },
  { id: "beat-markers", name: "Beat Markers & Cuts", category: "Audio", keywords: ["beat", "marker", "cut", "montage", "bpm", "tempo", "downbeat", "ruler"], icon: Scissors, description: "Detect tempo, mark beats on the timeline, and cut on the beat", sectionId: "beat-markers", visibleFor: ["audio"] },
  { id: "music-library", name: "Music & Sound Effects", category: "Audio", keywords: ["music", "sound", "sfx", "effect", "song", "track", "library", "royalty-free", "score"], icon: Music2, description: "Browse royalty-free music and sound effects", sectionId: "music-library", visibleFor: ["audio"] },
  { id: "markers", name: "Markers", category: "Time", keywords: ["marker", "flag", "chapter", "cue", "bookmark", "note", "ruler"], icon: Clock, description: "Label points on the timeline and jump between them", sectionId: "markers", visibleFor: ["all"] },
  { id: "media-library", name: "Media Library", category: "Assets", keywords: ["media", "library", "import", "asset", "file", "upload", "footage", "relink", "missing", "swap"], icon: FolderOpen, description: "Import, search, and drag project assets onto the timeline", sectionId: "media-library", visibleFor: ["all"] },
  { id: "record", name: "Record", category: "Assets", keywords: ["record", "screen", "webcam", "camera", "microphone", "capture"], icon: Video, description: "Capture screen, webcam, or microphone into the library", sectionId: "record", visibleFor: ["all"] },
  { id: "cloud-sources", name: "Cloud Sources", category: "Assets", keywords: ["cloud", "ghl", "storage", "shared", "drive", "destination", "upload"], icon: Cloud, description: "Browse GHL and shared storage, and pick upload destinations", sectionId: "cloud-sources", visibleFor: ["all"] },
  { id: "project-folders", name: "Project Folders", category: "Assets", keywords: ["folder", "project", "media", "tree", "organise", "organize", "breadcrumb"], icon: FolderOpen, description: "Browse the project's media folders", sectionId: "project-folders", visibleFor: ["all"] },
  { id: "transform", name: "Transform", category: "Position & Size", keywords: ["position", "scale", "rotate", "move", "resize", "transform", "opacity"], icon: Move, description: "Position, scale, rotate, and opacity", sectionId: "transform", visibleFor: ["video", "image", "text", "shape", "svg", "sticker", "lottie", "plugin"] },
  { id: "crop", name: "Crop", category: "Position & Size", keywords: ["crop", "cut", "trim", "frame", "aspect"], icon: Focus, description: "Crop and frame the clip", sectionId: "crop", visibleFor: ["video", "image"] },
  { id: "speed", name: "Speed & Direction", category: "Time", keywords: ["speed", "slow", "fast", "time", "duration", "playback", "reverse"], icon: Clock, description: "Control playback speed and direction", sectionId: "speed", visibleFor: ["video", "image"] },
  { id: "alignment", name: "Alignment", category: "Position & Size", keywords: ["align", "center", "distribute", "snap", "position", "grid"], icon: AlignCenter, description: "Align and distribute elements on canvas", sectionId: "alignment", visibleFor: ["video", "image", "text", "shape", "svg", "sticker"] },
  { id: "blending", name: "Blend Mode", category: "Compositing", keywords: ["blend", "mode", "multiply", "screen", "overlay", "opacity"], icon: Layers, description: "Layer blend modes and compositing", sectionId: "blending", visibleFor: ["video", "image", "text", "shape", "svg", "sticker"] },
  { id: "transform-3d", name: "3D Transforms", category: "Compositing", keywords: ["3d", "perspective", "rotate", "flip", "tilt"], icon: Move, description: "3D rotation and perspective effects", sectionId: "transform-3d", visibleFor: ["video", "image", "text", "shape", "svg", "sticker"] },
  { id: "keyframes", name: "Keyframes", category: "Animation", keywords: ["keyframe", "animate", "animation", "ease", "interpolate"], icon: Zap, description: "Animate properties over time", sectionId: "keyframes", visibleFor: ["all"] },
  { id: "transitions", name: "Entry/Exit Transitions", category: "Animation", keywords: ["transition", "fade", "dissolve", "wipe", "slide", "entry", "exit"], icon: Zap, description: "Clip entry and exit transitions", sectionId: "transitions", visibleFor: ["video", "image", "text", "shape", "svg", "sticker"] },
  { id: "motion-presets", name: "Motion Presets", category: "Animation", keywords: ["motion", "preset", "zoom", "pan", "shake", "bounce"], icon: Sparkles, description: "Pre-built motion animations", sectionId: "motion-presets", visibleFor: ["video", "image", "shape", "svg", "sticker"] },
  { id: "motion-path", name: "Motion Path", category: "Animation", keywords: ["motion", "path", "route", "bezier", "curve", "animate"], icon: Route, description: "Animate position along a path", sectionId: "motion-path", visibleFor: ["video", "image", "text", "shape", "svg", "sticker"] },
  { id: "particle-effects", name: "Particle Effects", category: "Animation", keywords: ["particle", "confetti", "snow", "fire", "sparkle", "emitter"], icon: Atom, description: "Visual particle systems", sectionId: "particle-effects", visibleFor: ["video", "image", "text", "shape", "svg", "sticker"] },
  { id: "emphasis-animation", name: "Emphasis Animation", category: "Animation", keywords: ["emphasis", "pulse", "shake", "wiggle", "bounce", "loop"], icon: Sparkles, description: "Looping emphasis animations", sectionId: "emphasis-animation", visibleFor: ["video", "image", "text", "shape", "svg", "sticker", "lottie", "plugin"] },
  { id: "motion-tracking", name: "Motion Tracking", category: "Video", keywords: ["motion", "track", "follow", "pin", "stabilize"], icon: Move, description: "Track motion and attach elements", sectionId: "motion-tracking", visibleFor: ["video", "image"] },
  { id: "video-effects", name: "Video Effects", category: "Video", keywords: ["brightness", "contrast", "saturation", "blur", "sharpen", "vignette", "effects"], icon: Sliders, description: "Brightness, contrast, saturation, blur, sharpen", sectionId: "video-effects", visibleFor: ["video", "image"] },
  { id: "green-screen", name: "Green Screen", category: "Video", keywords: ["green", "screen", "chroma", "key", "background", "remove"], icon: Eye, description: "Chroma key for green/blue screen removal", sectionId: "green-screen", visibleFor: ["video", "image"] },
  { id: "pip", name: "Picture-in-Picture", category: "Video", keywords: ["pip", "picture", "overlay", "corner", "position"], icon: Square, description: "Position clips as picture-in-picture overlays", sectionId: "pip", visibleFor: ["video", "image"] },
  { id: "masking", name: "Masking", category: "Video", keywords: ["mask", "shape", "feather", "reveal", "hide", "vignette"], icon: Layers, description: "Shape masks to reveal or hide areas", sectionId: "masking", visibleFor: ["video", "image"] },
  { id: "color-grading", name: "Color Grading", category: "Video", keywords: ["color", "grade", "wheels", "curves", "lut", "hsl", "exposure", "temperature"], icon: Palette, description: "Color wheels, curves, LUTs, and HSL adjustments", sectionId: "color-grading", visibleFor: ["video", "image"] },
  { id: "audio-effects", name: "Audio Effects", category: "Audio", keywords: ["audio", "eq", "equalizer", "compressor", "reverb", "delay", "sound"], icon: Music2, description: "EQ, compressor, reverb, and more", sectionId: "audio-effects", visibleFor: ["audio", "video"] },
  { id: "audio-ducking", name: "Audio Ducking", category: "Audio", keywords: ["duck", "ducking", "voice", "music", "fade", "auto"], icon: Music2, description: "Auto-duck music under voice", sectionId: "audio-ducking", visibleFor: ["audio", "video"] },
  { id: "text-properties", name: "Text Properties", category: "Text", keywords: ["text", "title", "font", "size", "color", "style", "typography"], icon: Type, description: "Font, size, color, and text styling", sectionId: "text-properties", visibleFor: ["text"] },
  { id: "text-animation", name: "Text Animation", category: "Text", keywords: ["text", "title", "animate", "typewriter", "fade", "slide", "bounce"], icon: Type, description: "Animate text with presets", sectionId: "text-animation", visibleFor: ["text"] },
  { id: "clip-settings", name: "Clip Settings", category: "Animation", keywords: ["countdown", "timer", "count", "settings", "kind", "plugin", "clip"], icon: Clock, description: "The settings of a clip kind such as a countdown", sectionId: "clip-settings", visibleFor: ["plugin"] },
  { id: "lottie-playback", name: "Lottie Playback", category: "Animation", keywords: ["lottie", "bodymovin", "loop", "speed", "playback", "animation"], icon: Sparkles, description: "Loop and speed of a Lottie animation", sectionId: "lottie-playback", visibleFor: ["lottie"] },
  { id: "shape-properties", name: "Shape Properties", category: "Shapes", keywords: ["shape", "fill", "stroke", "corner", "radius", "shadow"], icon: Square, description: "Shape fill, stroke, and effects", sectionId: "shape-properties", visibleFor: ["shape"] },
];

export const SEARCH_CATEGORIES = [
  { id: "all", name: "All" },
  { id: "assets", name: "Assets", icon: FolderOpen },
  { id: "ai", name: "AI", icon: Wand2 },
  { id: "video", name: "Video", icon: Video },
  { id: "audio", name: "Audio", icon: Music2 },
  { id: "animation", name: "Animation", icon: Zap },
  { id: "text", name: "Text", icon: Type },
];
