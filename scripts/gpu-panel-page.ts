/**
 * The GPU studio page as the AWS panel serves it (gpu-panel.mjs page()), built without starting the panel: for
 * tests and the text scan. JOBS and VOICES are read from gpu-panel.mjs (both are plain literals there).
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { pageAssets, pageForHost, panelHost, withPageText } from "../workers/gpu-panel/panel-host.mjs";

function literal(source: string, name: string): unknown {
	const file = ts.createSourceFile("gpu-panel.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	let text = "";
	const visit = (node: ts.Node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) text = node.initializer.getText(file);
		else ts.forEachChild(node, visit);
	};
	visit(file);
	if (!text) throw new Error(`${name} not found in gpu-panel.mjs`);
	return new Function(`return (${text});`)();
}

export function awsPanelPage(pageText?: string, lang = "en", root = "."): string {
	const server = readFileSync(`${root}/workers/gpu-panel/gpu-panel.mjs`, "utf8");
	const host = panelHost({ EC_PANEL_HOST: "aws" });
	const scriptLang = readFileSync(`${root}/workers/gpu-panel/script-lang.mjs`, "utf8").replace(/^export /gm, "");
	return withPageText(pageAssets(pageForHost(readFileSync(`${root}/workers/gpu-panel/gpu-panel.html`, "utf8"), host), host), pageText ?? readFileSync(`${root}/workers/gpu-panel/page-text.json`, "utf8"), lang)
		.replaceAll("{{MACHINE}}", host.machine)
		.replaceAll("{{VOICES}}", JSON.stringify(literal(server, "VOICES")))
		.replaceAll("{{JOBS}}", JSON.stringify(literal(server, "JOBS")))
		.replaceAll("{{UPGRADE_URL}}", "")
		.replaceAll("{{SCRIPT_LANG}}", scriptLang);
}
