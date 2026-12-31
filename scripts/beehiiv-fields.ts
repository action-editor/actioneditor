/** Makes the fields the app fills in on the site's BeeHiiv publication (docs/marketing-fields.md). Lists what is missing; `--yes` makes it. `--publication <id>` names another. */
import { config } from "dotenv";
import { BEEHIIV_API, beehiivHeaders } from "../integrations/beehiiv/api";
import { PLAN_FIELDS } from "../lib/business/plan-mail";
import { PURCHASE_FIELDS } from "../lib/payments/purchase-email";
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
		return (await res.json()) as { data: Array<{ display: string }>; total_pages?: number };
	};
	const have = new Set<string>();
	for (let page = 1, pages = 1; page <= pages; page++) {
		const { data, total_pages } = await call({}, `?limit=100&page=${page}`);
		for (const field of data) have.add(field.display.toLowerCase());
		pages = total_pages ?? 1;
	}
	const missing = [...accountFields([]).map((f) => f.name), ...PLAN_FIELDS, ...PURCHASE_FIELDS].filter((name) => !have.has(name.toLowerCase()));
	console.log(missing.length ? `Missing: ${missing.join(", ")}` : "Every field is there.");
	if (!process.argv.includes("--yes")) return;
	for (const name of missing) {
		await call({ method: "POST", body: JSON.stringify({ kind: "string", display: name }) });
		console.log(`Made ${name}`);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exitCode = 1;
});
