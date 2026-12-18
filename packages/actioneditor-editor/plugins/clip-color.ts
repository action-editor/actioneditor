/**
 * Colours in a clip kind's settings. The browser's
 * colour picker only knows `#rrggbb`, so the inspector keeps the opacity
 * apart and joins the two back on every change.
 */

/**
 * A stored colour as the picker's `#rrggbb` and an opacity from 0 to 1.
 * `#rgb`, `#rgba`, `#rrggbb` and `#rrggbbaa` are all read; anything else is black.
 */
export function splitColor(value: unknown): { hex: string; alpha: number } {
  if (typeof value !== "string") return { hex: "#000000", alpha: 1 };
  let v = value.trim().replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]+$/.test(v)) return { hex: "#000000", alpha: 1 };
  if (v.length === 3 || v.length === 4) v = [...v].map((c) => c + c).join("");
  if (v.length !== 6 && v.length !== 8) return { hex: "#000000", alpha: 1 };
  const alpha = v.length === 8 ? Number.parseInt(v.slice(6), 16) / 255 : 1;
  return { hex: `#${v.slice(0, 6)}`, alpha };
}

/** `#rrggbb` when opaque, else `#rrggbbaa`, so a picker change keeps the see-through. */
export function joinColor(hex: string, alpha: number): string {
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255);
  return a === 255 ? hex : `${hex}${a.toString(16).padStart(2, "0")}`;
}
