/**
 * Prints what to enter in the HighLevel marketplace app (Modules → Workflow)
 * for every trigger and action of integrations/highlevel-workflows, from the
 * same catalog the routes use.
 *
 *   pnpm exec tsx scripts/highlevel-workflow-modules.ts [https://your.site] [--json]
 *
 * The site defaults to PUBLIC_APP_URL.
 * Admin → Webhooks shows the same list. Every module gets the header X-AE-Workflow-Secret with the value of the
 * site's GHL_WORKFLOW_ACTION_SECRET (not printed: paste it yourself).
 */

import { workflowModules } from "@/integrations/highlevel-workflows/modules";

const args = process.argv.slice(2);
const json = args.includes("--json");
const address = args.find((a) => a.startsWith("http")) ?? process.env.PUBLIC_APP_URL;
if (!address) {
	console.error("Name your site: pnpm exec tsx scripts/highlevel-workflow-modules.ts https://your.site");
	process.exit(1);
}
const modules = workflowModules(address);
const site = modules.site;
const header = `${modules.header}: <GHL_WORKFLOW_ACTION_SECRET>`;

if (json) {
	console.log(JSON.stringify({ ...modules, header }, null, 2));
} else {
	console.log(`Workflow modules for ${site}\nEvery module: header ${header}\n`);
	console.log(`TRIGGERS (${modules.triggers.length}) — subscription URL ${site}/api/highlevel-workflows/subscriptions\n`);
	for (const t of modules.triggers) {
		console.log(`■ ${t.name}  [key: ${t.key}]\n  ${t.description}`);
		for (const f of t.filters) console.log(`  filter ${f.field} (${f.type})${"optionsUrl" in f ? ` ← ${f.optionsUrl}` : ""}`);
		console.log(`  sample payload: ${JSON.stringify(t.samplePayload)}\n`);
	}
	console.log(`ACTIONS (${modules.actions.length})\n`);
	for (const a of modules.actions) {
		console.log(`■ ${a.name}  [key: ${a.key}]${a.pauseExecution ? "  (Pause Execution on, branches done / limit_reached / failed)" : "  (branches done / limit_reached / failed)"}`);
		console.log(`  ${a.description}\n  POST ${a.url}`);
		for (const f of a.fields) console.log(`  field ${f.referenceKey} (${f.type}${f.required ? ", required" : ""}) "${f.label}"${"optionsUrl" in f ? ` ← ${f.optionsUrl}` : ""}`);
		console.log(`  sample response: ${JSON.stringify(a.sampleResponse)}\n`);
	}
}
