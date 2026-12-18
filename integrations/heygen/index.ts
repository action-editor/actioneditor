/**
 * HeyGen's public surface: the adapter core calls with a person's own key (lib/generators/types.ts).
 * Built on HeyGen's v3 API only (v1 and v2 were retired on 2026-10-31). See README.md.
 *
 *   client.ts    one fetch wrapper, one error mapping; the key only in the X-Api-Key header
 *   account.ts   who the key belongs to and what it has left
 *   browse.ts    the account's lists, and a fresh download for an entry
 *   models.ts    what can be made, as forms
 *   requests.ts  pure: the check, the request bodies, the status mapping, the price
 *   generate.ts  submit and poll
 */
import type { GeneratorProvider } from "@/lib/generators/types";
import { verifyAccount } from "./account";
import { browse, resolveImport } from "./browse";
import { poll, submit } from "./generate";
import { listModels } from "./models";
import { estimateFor, validateRequest } from "./requests";

export const generator: GeneratorProvider = {
	id: "heygen",
	verify: verifyAccount,
	browse,
	resolveImport,
	models: listModels,
	validate: validateRequest,
	estimateCost: async (req) => estimateFor(req),
	submit,
	poll,
	// No cancel: HeyGen has no way to stop a job once it is submitted.
};
