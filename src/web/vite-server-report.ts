/**
 * What the server build is made of, file by file, for
 * scripts/tanstack/server-modules.mjs: with `SERVER_REPORT=<file>` set, the
 * build of the `ssr` environment writes each source file's size in the
 * output and what it imports. Does nothing without the variable.
 */
import { writeFileSync } from "node:fs";
import type { Plugin } from "vite";

export function serverReport(): Plugin {
	const file = process.env.SERVER_REPORT;
	return {
		name: "compat:server-report",
		apply: "build",
		generateBundle(_options, bundle) {
			if (!file || this.environment.name !== "ssr") return;
			const modules: Record<string, { size: number; chunk: string; imports: string[]; dynamic: string[] }> = {};
			let entry = "";
			for (const chunk of Object.values(bundle)) {
				if (chunk.type !== "chunk") continue;
				if (chunk.isEntry && chunk.facadeModuleId) entry = chunk.facadeModuleId;
				for (const [id, rendered] of Object.entries(chunk.modules)) {
					const info = this.getModuleInfo(id);
					modules[id] = {
						size: rendered.renderedLength,
						chunk: chunk.fileName,
						imports: [...(info?.importedIds ?? [])],
						dynamic: [...(info?.dynamicallyImportedIds ?? [])],
					};
				}
			}
			writeFileSync(file, JSON.stringify({ entry, modules }));
		},
	};
}
