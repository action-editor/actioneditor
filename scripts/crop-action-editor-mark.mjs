#!/usr/bin/env node
/**
 * Make public/action-editor-mark.png: the "A" with the film strip, cropped
 * from the left of public/action-editor-logo.png, for the compact toolbar.
 * Run once after the logo changes: node scripts/crop-action-editor-mark.mjs
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "public/action-editor-logo.png");
const out = path.join(root, "public/action-editor-mark.png");

const image = sharp(src);
const { width = 0, height = 0 } = await image.metadata();
// The mark spans the first ~19% of the logo's width.
const markWidth = Math.round(width * 0.19);
await image
	.extract({ left: 0, top: 0, width: markWidth, height })
	.trim()
	.png()
	.toFile(out);
console.log(`wrote ${path.relative(root, out)} (${markWidth}×${height} before trim)`);
