// Makes the two values a Space needs for direct mode, and a key for this
// computer to call it with. Until the editor has its "Your machines" panel (stage 4), this is how
// the owner sets up a Space by hand:
//
//   pnpm exec tsx scripts/node-link/space-keys.ts <file for this computer's key, outside the repo>
//
// Prints AE_NODE_KEY (paste as a Space *secret*) and AE_TRUSTED_KEYS (a Space variable), and writes
// this computer's own key to the file given (mode 600). Nothing is sent anywhere.
import fs from "node:fs";
import path from "node:path";
import { encodeNodeKey, formatTrustedKey } from "../../lib/node-link/env-keys";
import { generateIdentity } from "../../lib/node-link/identity";

async function main() {
	const file = process.argv[2];
	if (!file) throw new Error("Give a file for this computer's key, e.g. ~/.action-editor/device-key.txt");
	const out = path.resolve(file);
	if (out.startsWith(path.resolve(import.meta.dirname, "../.."))) throw new Error("Keep the key outside the repository.");
	if (fs.existsSync(out)) throw new Error(`${out} already exists; this never overwrites a key.`);
	const space = await generateIdentity({ extractable: true });
	const device = await generateIdentity({ extractable: true });
	fs.mkdirSync(path.dirname(out), { recursive: true });
	fs.writeFileSync(out, `${await encodeNodeKey(device)}\n`, { mode: 0o600 });
	console.log("Space settings → Variables and secrets:\n");
	console.log("  AE_NODE_MODE     = direct                    (variable)");
	console.log(`  AE_NODE_KEY      = ${await encodeNodeKey(space)}   (SECRET)`);
	console.log(`  AE_TRUSTED_KEYS  = ${formatTrustedKey(device.pubkey, "this-computer")}   (variable)\n`);
	console.log(`This computer's key: ${out}`);
	console.log(`The Space's node id will be ${space.nodeId}.`);
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
