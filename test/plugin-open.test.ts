/**
 * Opening an `.aeplugin` file from outside the app
 * (lib/desktop/plugin-open.ts): which of a start's arguments are plugin
 * files, and which dropped files are (packages/…/services/plugins/opened.ts).
 * Also that the packaging config registers the file type.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PLUGIN_PACKAGE_SUFFIX } from "../lib/desktop/plugin-manifest";
import { isPluginFilePath, PLUGIN_OPEN_MAX_FILES, pluginFilesFromArgv } from "../lib/desktop/plugin-open";
import { isPluginFileName, pluginFilesInDrop } from "../packages/actioneditor-editor/services/plugins/opened";

test("a plugin file is known by its ending", () => {
	for (const yes of ["/Users/a/Downloads/hello.aeplugin", "C:\\Users\\a\\hello.AEPLUGIN", "relative/x.aeplugin", "x.aeplugin"]) assert.ok(isPluginFilePath(yes), yes);
	for (const no of ["", ".aeplugin", "/tmp/.aeplugin", "hello.aeplugin.zip", "hello.zip", "aeplugin", "/tmp/x\0.aeplugin", 7, null, undefined, `${"x".repeat(5000)}.aeplugin`]) {
		assert.equal(isPluginFilePath(no), false, String(no).slice(0, 40));
	}
});

test("the plugin files among a start's arguments", () => {
	// A packaged start on Windows: the program, then the file.
	assert.deepEqual(pluginFilesFromArgv(["C:\\Users\\a\\Downloads\\hello.aeplugin"], "C:\\Windows"), ["C:\\Users\\a\\Downloads\\hello.aeplugin"]);
	// A run from source: `electron . file`, with switches around it.
	assert.deepEqual(pluginFilesFromArgv([".", "--inspect=9229", "/tmp/a.aeplugin", "--flag"], "/repo/desktop"), ["/tmp/a.aeplugin"]);
	// A path that is not whole is read from the folder the start was made in.
	assert.deepEqual(pluginFilesFromArgv(["plugins/a.aeplugin"], "/home/me", path.posix.resolve), ["/home/me/plugins/a.aeplugin"]);
	assert.deepEqual(pluginFilesFromArgv(["a.aeplugin"], ""), []);
	// The same file twice is one file.
	assert.deepEqual(pluginFilesFromArgv(["/tmp/a.aeplugin", "/tmp/a.aeplugin"], "/"), ["/tmp/a.aeplugin"]);
	// Never a switch, and never a link: a plugin is a file the person has (D28).
	assert.deepEqual(pluginFilesFromArgv(["--load=/tmp/a.aeplugin", "-x.aeplugin", "https://evil.example/a.aeplugin", "file:///tmp/a.aeplugin", "actioneditor://install/a.aeplugin"], "/"), []);
	// Anything else on the line is not the app's business.
	assert.deepEqual(pluginFilesFromArgv([".", "/tmp/video.mp4", "/tmp/notes.txt", 7, null], "/"), []);
	const many = Array.from({ length: 30 }, (_, i) => `/tmp/p${i}.aeplugin`);
	assert.equal(pluginFilesFromArgv(many, "/").length, PLUGIN_OPEN_MAX_FILES);
});

test("a drop on the window is a plugin's only when a file in it is one", () => {
	assert.ok(isPluginFileName("hello.aeplugin"));
	assert.ok(isPluginFileName("Hello.AePlugin"));
	assert.equal(isPluginFileName(".aeplugin"), false);
	assert.equal(isPluginFileName("clip.mp4"), false);
	assert.equal(isPluginFileName(undefined), false);
	assert.deepEqual(pluginFilesInDrop([{ name: "clip.mp4" }, { name: "photo.png" }]), [], "media stays the editor's");
	assert.deepEqual(pluginFilesInDrop([{ name: "clip.mp4" }, { name: "x.aeplugin" }]), [1]);
	assert.deepEqual(pluginFilesInDrop(null), []);
	assert.deepEqual(pluginFilesInDrop([]), []);
});

test("the installers register the file type, and the app listens for it", () => {
	const root = path.join(import.meta.dirname, "..");
	const builder = fs.readFileSync(path.join(root, "desktop", "electron-builder.yml"), "utf8");
	assert.match(builder, /^fileAssociations:\n\s+- ext: aeplugin$/m);
	assert.equal(`.${/- ext: (\w+)/.exec(builder)?.[1]}`, PLUGIN_PACKAGE_SUFFIX);
	const main = fs.readFileSync(path.join(root, "desktop", "src", "main.ts"), "utf8");
	// macOS hands the file to `open-file`; Windows and Linux to the start's arguments, and to the app already running.
	assert.match(main, /app\.on\("open-file"/);
	assert.match(main, /"second-instance", \(_event, argv, workingDirectory\)/);
	assert.match(main, /pluginFilesFromArgv\(process\.argv/);
	// The listener for macOS is set before the app is ready: a start by double-click hands the file over early.
	assert.ok(main.indexOf('app.on("open-file"') < main.indexOf("app.whenReady()"));
});
