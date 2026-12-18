/**
 * Translate from the command line, for scripts/tts-synth.py (a script is
 * translated into the Kokoro voice's language before it is spoken).
 * Reads {"text","source","target"} on stdin and writes the translation to
 * stdout; a failure exits 1 with the reason on stderr. Same path as the box's
 * /control/translate (translate-box.mjs): the app's browser models, or Argos
 * on an image from before them. In src/ so the runtime pack carries it.
 *
 *   echo '{"text":"Hello.","source":"en","target":"es"}' | node src/translate-cli.mjs
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { translateOnBox, translateRequest } from "./translate-box.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
try {
	const input = translateRequest(JSON.parse(raw || "{}"));
	if (!input) throw new Error("text, source, and target are required");
	const out = await translateOnBox(input, { legacyScript: join(ROOT, "scripts", "translate-script.py") });
	process.stdout.write(out.text);
} catch (err) {
	process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
}
