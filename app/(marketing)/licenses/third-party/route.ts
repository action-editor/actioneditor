import { readRepoFile } from "@/lib/build/repo-files";

/** THIRD-PARTY-LICENSES.txt as plain text, read from the files built into the server (RUNTIME_FILES in vite.config.mts). */

export function GET() {
	return new Response(readRepoFile("THIRD-PARTY-LICENSES.txt"), {
		headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
	});
}
