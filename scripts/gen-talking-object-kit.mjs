// One-off generator for the default talking-object mouth + eye kit.
// Produces per-Oculus-viseme mouth SVGs, eye-open/closed SVGs, and a manifest.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = join(__dirname, "..", "public", "talking-objects", "default");
mkdirSync(outDir, { recursive: true });

// viewBox 0 0 100 60 mouth shapes. Each viseme = {openV (0..1), wide (0..1), round}
const VISEMES = {
  sil: { open: 0.05, wide: 0.5, round: 0 },
  PP: { open: 0.02, wide: 0.45, round: 0 },
  FF: { open: 0.12, wide: 0.55, round: 0 },
  TH: { open: 0.22, wide: 0.5, round: 0 },
  DD: { open: 0.28, wide: 0.5, round: 0 },
  kk: { open: 0.3, wide: 0.55, round: 0 },
  CH: { open: 0.25, wide: 0.4, round: 0.3 },
  SS: { open: 0.1, wide: 0.6, round: 0 },
  nn: { open: 0.15, wide: 0.5, round: 0 },
  RR: { open: 0.3, wide: 0.45, round: 0.4 },
  aa: { open: 0.8, wide: 0.7, round: 0 },
  E: { open: 0.45, wide: 0.8, round: 0 },
  I: { open: 0.35, wide: 0.85, round: 0 },
  O: { open: 0.7, wide: 0.45, round: 0.7 },
  U: { open: 0.5, wide: 0.3, round: 0.9 },
};

function mouthSvg({ open, wide, round }) {
  const cx = 50, cy = 30;
  const w = 20 + wide * 26; // half-width
  const h = 2 + open * 24; // half-height
  // Rounded lips: an ellipse-ish lip outline with a darker inner mouth.
  const lip = "#b0413e";
  const inner = "#5b1a1a";
  const teeth = "#f7f7f5";
  const rx = w;
  const ry = h;
  const innerRy = Math.max(1, ry - 2);
  const showTeeth = open > 0.3 && round < 0.5;
  return `<svg viewBox="0 0 100 60" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${lip}"/>
  <ellipse cx="${cx}" cy="${cy}" rx="${rx - 3}" ry="${innerRy}" fill="${inner}"/>
  ${showTeeth ? `<rect x="${cx - (rx - 6)}" y="${cy - innerRy}" width="${(rx - 6) * 2}" height="${Math.min(6, innerRy)}" rx="2" fill="${teeth}"/>` : ""}
</svg>`;
}

const overlays = [];
for (const [id, params] of Object.entries(VISEMES)) {
  const file = `mouth-${id}.svg`;
  writeFileSync(join(outDir, file), mouthSvg(params));
  overlays.push(id);
}

// Eyes (open / closed) viewBox 0 0 100 40
const eyeOpen = `<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="28" cy="20" rx="14" ry="16" fill="#ffffff" stroke="#222" stroke-width="2"/>
  <circle cx="30" cy="21" r="6" fill="#2a2a2a"/>
  <ellipse cx="72" cy="20" rx="14" ry="16" fill="#ffffff" stroke="#222" stroke-width="2"/>
  <circle cx="70" cy="21" r="6" fill="#2a2a2a"/>
</svg>`;
const eyeClosed = `<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg">
  <path d="M14 20 Q28 30 42 20" fill="none" stroke="#222" stroke-width="3" stroke-linecap="round"/>
  <path d="M58 20 Q72 30 86 20" fill="none" stroke="#222" stroke-width="3" stroke-linecap="round"/>
</svg>`;
writeFileSync(join(outDir, "eye-open.svg"), eyeOpen);
writeFileSync(join(outDir, "eye-closed.svg"), eyeClosed);

const manifest = {
  $comment:
    "Default talking-object face kit. One mouth SVG per Oculus viseme + eye open/closed frames. Add more kits as sibling folders with their own manifest entry; the renderer is data-driven so no code change is needed.",
  version: 1,
  kits: [
    {
      id: "default",
      label: "Default Cartoon Face",
      thumbnail: null,
      basePath: "/talking-objects/default",
      mouths: Object.fromEntries(overlays.map((id) => [id, `mouth-${id}.svg`])),
      eyes: { open: "eye-open.svg", closed: "eye-closed.svg" },
    },
  ],
};
writeFileSync(
  join(__dirname, "..", "public", "talking-objects", "manifest.json"),
  JSON.stringify(manifest, null, 2),
);

console.log(`Generated ${overlays.length} mouths + 2 eyes + manifest in ${outDir}`);
