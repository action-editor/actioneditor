/** Makes the social account fields on the site's BeeHiiv publication (docs/marketing-fields.md). Lists what is missing; `--yes` makes it. `--publication <id>` names another. */
import { config } from "dotenv";
import { BEEHIIV_API, beehiivHeaders } from "../integrations/beehiiv/api";
import { getBeehiivPublicationId } from "../lib/site/account-pages";
import { accountFields } from "../lib/social/account-fields";

config({ path: ".env.local", quiet: true });

async function main(): Promise<void> {
	const at = process.argv.indexOf("--publication");
	const publication = at > 0 ? process.argv[at + 1] : getBeehiivPublicationId();
	const key = process.env.BEEHIIV_API_KEY?.trim();
	if (!publication || !key) throw new Error("Set BEEHIIV_API_KEY in .env.local, and name the publication with --publication <id>.");
	const url = `${BEEHIIV_API}/publications/${publication}/custom_fields`;
	const call = async (init: RequestInit, query = "") => {
		const res = await fetch(url + query, { ...init, headers: beehiivHeaders(key) });
		if (!res.ok) throw new Error(`BeeHiiv answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
		return (await res.json()) as { data: Array<{ display: string }> };
	};
	const have = new Set((await call({}, "?limit=100")).data.map((f) => f.display.toLowerCase()));
	const missing = accountFields([]).filter((f) => !have.has(f.name.toLowerCase()));
	console.log(missing.length ? `Missing: ${missing.map((f) => f.name).join(", ")}` : "Every field is there.");
	if (!process.argv.includes("--yes")) return;
	for (const field of missing) {
		await call({ method: "POST", body: JSON.stringify({ kind: "string", display: field.name }) });
		console.log(`Made ${field.name}`);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exitCode = 1;
});
