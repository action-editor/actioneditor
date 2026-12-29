/** The pipeline made from what a person answered when they signed up, and what becomes of its accounts. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { pageSteerId } from "../lib/business/client-plan";
import { firstPipeline, firstPipelineName } from "../lib/onboarding/first-pipeline";
import { pipelineAccountIds } from "../lib/posting/pipeline-settings";
import { dropTypedTwins, saveTypedAccounts } from "../lib/social/typed-accounts-store";
import type { FakeTables } from "./helpers/fake-tables";
import { OTHER, OTHERS_PIPELINE, planWorld, useSite } from "./helpers/plan-world";

let db: FakeTables;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	Object.assign(db.tables, { business_profiles: [], site_industries: [{ id: "gardening", label: "Gardening" }], places: [], pipeline_website_sources: [], pipeline_website_pages: [], device_sessions: [] });
	restore = useSite(() => db);
});
afterEach(() => restore());

const garden = { platform: "youtube", handle: "indoorgarden", profileUrl: "https://www.youtube.com/@indoorgarden" };
const answered = async (over: { website?: string; account?: boolean } = {}) => {
	if (over.website !== "") db.tables.business_profiles.push({ user_id: OTHER, website: over.website ?? "https://indoorgarden.com", industries: ["gardening"], reach: "international", places: [], filled_by: "claude" });
	if (over.account !== false) await saveTypedAccounts(db.client, OTHER, [garden]);
	Object.assign(db.tables.users.find((u) => u.id === OTHER) as object, { goals: ["get-leads"] });
};
const pipelines = () => db.tables.pipeline_configs.filter((p) => p.user_id === OTHER && p.id !== OTHERS_PIPELINE) as Array<{ id: string; name: string; sort_order: number; generation_settings: Record<string, never> }>;

test("it has their account, website and a plan that knows their answers, and asking again changes nothing", async () => {
	await answered();
	const made = await firstPipeline(db.client, OTHER);
	assert.ok(made);
	assert.match(made.plan, /^indoorgarden-[a-z2-9]{5}$/);
	const [pipeline] = pipelines();
	assert.deepEqual([pipeline.id, pipeline.name, pipeline.sort_order], [made.pipelineId, "indoorgarden", 1]);
	const account = db.tables.user_social_connections.find((a) => a.user_id === OTHER) as { id: string };
	assert.deepEqual(pipelineAccountIds(pipeline.generation_settings), [account.id]);
	// Nothing goes out until someone switches it on.
	assert.equal((pipeline.generation_settings.publishingProfiles as Array<{ post: boolean }>)[0].post, false);
	assert.deepEqual(db.tables.pipeline_website_sources.map((s) => [s.pipeline_id, s.user_id, new URL(s.url as string).hostname]), [[pipeline.id, OTHER, "indoorgarden.com"]]);
	const page = db.tables.pages.find((p) => p.slug === made.plan) as { id: string; pipeline_id: string; created_by: string };
	assert.deepEqual([page.pipeline_id, page.created_by], [pipeline.id, OTHER]);
	const research = db.tables.plan_research.find((r) => r.page_id === page.id) as Record<string, unknown>;
	assert.deepEqual([research.website, (research.accounts as Array<{ handle: string }>).map((a) => a.handle), research.goals, research.industry, research.area], ["https://indoorgarden.com", ["indoorgarden"], ["get-leads"], "gardening", "world"]);
	assert.deepEqual(pipeline.generation_settings.agent, { steerList: { where: "account", listId: pageSteerId(page.id) } });
	const before = JSON.stringify(db.tables);
	assert.deepEqual(await firstPipeline(db.client, OTHER), made);
	assert.equal(JSON.stringify(db.tables), before);
});

test("a website or an account alone is enough, and with neither there is no pipeline", async () => {
	assert.equal(await firstPipeline(db.client, OTHER), null);
	assert.equal(pipelines().length, 0);
	await answered({ account: false, website: "https://www.indoorgarden.com/shop" });
	assert.equal((await firstPipeline(db.client, OTHER))?.name, "indoorgarden.com");
	assert.equal(firstPipelineName([{ display_name: "Jane Homes", profile_url: null }], "https://a.example"), "Jane Homes");
});

test("one that stopped half way is finished, not made twice", async () => {
	await answered();
	db.failInsert.add("pages");
	await assert.rejects(firstPipeline(db.client, OTHER));
	const made = await firstPipeline(db.client, OTHER);
	assert.equal(pipelines().length, 1);
	const page = db.tables.pages.find((p) => p.slug === made?.plan) as { id: string };
	assert.equal(db.tables.plan_research.find((r) => r.page_id === page.id)?.website, "https://indoorgarden.com");
	assert.ok(pipelines()[0].generation_settings.agent);
});

test("the same website and account can be on more pipelines, and connecting the account moves every card to it", async () => {
	await answered();
	await firstPipeline(db.client, OTHER);
	const typed = db.tables.user_social_connections.find((a) => a.user_id === OTHER) as { id: string };
	const other = db.tables.pipeline_configs.find((p) => p.id === OTHERS_PIPELINE) as { generation_settings: Record<string, unknown> };
	other.generation_settings = { note: "kept", publishingProfiles: [{ scope: "all" }, { scope: "account", accountId: typed.id, post: true }] };
	db.tables.user_social_connections.push({ id: "connected", user_id: OTHER, platform: "youtube", display_name: "Indoor Garden", profile_url: garden.profileUrl, external_account_id: "UC1", ghl_location_id: "loc" });
	await dropTypedTwins(db.client, OTHER);
	assert.equal(db.tables.user_social_connections.some((a) => a.id === typed.id), false);
	assert.deepEqual(pipelineAccountIds(pipelines()[0].generation_settings), ["connected"]);
	assert.deepEqual(other.generation_settings, { note: "kept", publishingProfiles: [{ scope: "all" }, { scope: "account", accountId: "connected", post: true }] });
});
