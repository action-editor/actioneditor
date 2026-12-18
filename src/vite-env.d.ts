/// <reference types="vite/client" />

/** Every "use server" file, by its path from the repo root (src/web/vite-use-server.ts). */
declare module "virtual:repo-files" {
	const files: Record<string, string>;
	export default files;
}

declare module "virtual:server-actions" {
	export const serverActionModules: Record<string, () => Promise<Record<string, unknown>>>;
}
