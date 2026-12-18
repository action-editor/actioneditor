#!/usr/bin/env node
/**
 * Makes the desktop app's two icons, each from its SVG in desktop/build:
 *
 *   icon.svg       the app itself (Dock, taskbar, the installer)
 *   aeplugin.svg   a plugin file (.aeplugin) in Finder and Explorer
 *
 * and for each <name>:
 *
 *   desktop/build/<name>.icns   macOS (iconutil, every size from 16 to 1024)
 *   desktop/build/<name>.ico    Windows (PNG entries, 16 to 256)
 *   desktop/build/icon.png      Linux, the app's icon only (1024)
 *
 * electron-builder takes them by name from its build resources folder:
 * `icon.*` is the app's icon with nothing written in desktop/electron-builder.yml,
 * and `fileAssociations[].icon: aeplugin` names the plugin file's.
 * The files are committed; run this again after changing an SVG.
 *
 *   node scripts/desktop/make-plugin-icon.mjs
 *
 * Each size is drawn from the SVG by Chromium (Playwright), not scaled down
 * from the largest, so the small ones stay sharp. macOS only (iconutil).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILD = path.join(ROOT, "desktop", "build");
const NAMES = ["icon", "aeplugin"];

/** The iconset macOS wants: name → pixels. */
const ICONSET = {
	"icon_16x16.png": 16,
	"icon_16x16@2x.png": 32,
	"icon_32x32.png": 32,
	"icon_32x32@2x.png": 64,
	"icon_128x128.png": 128,
	"icon_128x128@2x.png": 256,
	"icon_256x256.png": 256,
	"icon_256x256@2x.png": 512,
	"icon_512x512.png": 512,
	"icon_512x512@2x.png": 1024,
};
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/** An .ico that holds PNGs (Windows Vista and later read these). */
function icoFromPngs(pngs) {
	const header = Buffer.alloc(6);
	header.writeUInt16LE(0, 0);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(pngs.length, 4);
	const entries = [];
	let offset = 6 + 16 * pngs.length;
	for (const { size, data } of pngs) {
		const entry = Buffer.alloc(16);
		entry.writeUInt8(size >= 256 ? 0 : size, 0);
		entry.writeUInt8(size >= 256 ? 0 : size, 1);
		entry.writeUInt8(0, 2);
		entry.writeUInt8(0, 3);
		entry.writeUInt16LE(1, 4);
		entry.writeUInt16LE(32, 6);
		entry.writeUInt32LE(data.length, 8);
		entry.writeUInt32LE(offset, 12);
		entries.push(entry);
		offset += data.length;
	}
	return Buffer.concat([header, ...entries, ...pngs.map((png) => png.data)]);
}

const browser = await chromium.launch();
const page = await browser.newPage();
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ae-desktop-icon-"));
try {
	for (const name of NAMES) {
		const svg = fs.readFileSync(path.join(BUILD, `${name}.svg`), "utf8");
		const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
		const rendered = new Map();
		const render = async (size) => {
			if (rendered.has(size)) return rendered.get(size);
			await page.setViewportSize({ width: size, height: size });
			await page.setContent(`<html><body style="margin:0;background:transparent"><img src="${src}" width="${size}" height="${size}" style="display:block"></body></html>`);
			await page.locator("img").evaluate((img) => img.decode());
			const data = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
			rendered.set(size, data);
			return data;
		};
		const iconset = path.join(work, `${name}.iconset`);
		fs.mkdirSync(iconset);
		for (const [file, size] of Object.entries(ICONSET)) fs.writeFileSync(path.join(iconset, file), await render(size));
		execFileSync("iconutil", ["-c", "icns", iconset, "-o", path.join(BUILD, `${name}.icns`)]);
		const pngs = [];
		for (const size of ICO_SIZES) pngs.push({ size, data: await render(size) });
		fs.writeFileSync(path.join(BUILD, `${name}.ico`), icoFromPngs(pngs));
		if (name === "icon") fs.writeFileSync(path.join(BUILD, "icon.png"), await render(1024));
		// A look at the result without opening the icon files.
		const preview = path.join(work, `${name}-preview-512.png`);
		fs.writeFileSync(preview, await render(512));
		console.log(`[make-plugin-icon] wrote desktop/build/${name}.icns and ${name}.ico; preview at ${preview}`);
	}
} finally {
	await browser.close();
}
