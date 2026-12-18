/**
 * Upsert builtin template component kinds + per-ratio variants.
 *
 *   pnpm seed:template-components
 */

import { createClient } from "@supabase/supabase-js";
import { seedTemplateComponents } from "../lib/template/components/seed";

const url = process.env.PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
	console.error("PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
	process.exit(1);
}

const supabase = createClient(url, key, { auth: { persistSession: false } });

seedTemplateComponents(supabase as never)
	.then((r) => {
		console.log(`Seeded ${r.kinds} kinds and ${r.variants} variants`);
	})
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
