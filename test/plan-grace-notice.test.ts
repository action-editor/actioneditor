import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { graceNoticeFromRow } from "../lib/plan/grace-notice";

/**
 * The "your plan ended" banner. The server says what the account loses as keys,
 * and the banner names each one from the message files, so the list reads in
 * the person's language like the rest of the banner.
 */

const NOW = Date.parse("2026-12-24T00:00:00Z");
const row = (reason: string, features: string[] = []) => ({
	grace_tier: "starter",
	grace_until: "2027-01-10T00:00:00Z",
	grace_reason: reason,
	features,
	permanent_features: [],
});

test("a team that ended loses its features and the team's limits; a plan loses cloud processing and the larger storage", () => {
	assert.deepEqual(graceNoticeFromRow(row("team_ended"), NOW)?.losing, [
		{ feature: "cloud_compute" },
		{ feature: "comfy" },
		{ feature: "team_share" },
		{ limit: "teamStorage" },
		{ limit: "teamSocialAccounts" },
	]);
	// A feature the account keeps some other way is not listed.
	assert.deepEqual(graceNoticeFromRow(row("team_ended", ["comfy"]), NOW)?.losing, [
		{ feature: "cloud_compute" },
		{ feature: "team_share" },
		{ limit: "teamStorage" },
		{ limit: "teamSocialAccounts" },
	]);
	assert.deepEqual(graceNoticeFromRow(row("plan_ended"), NOW)?.losing, [
		{ feature: "cloud_compute" },
		{ limit: "storageBeyondFree" },
	]);
	assert.deepEqual(graceNoticeFromRow(row("plan_ended", ["cloud_compute"]), NOW)?.losing, []);
	assert.equal(graceNoticeFromRow({ ...row("plan_ended"), grace_until: "2026-12-01T00:00:00Z" }, NOW), null);
});

test("every loss the server can name has words in every language, and the banner reads them", () => {
	const root = join(import.meta.dirname, "..");
	const losses = [...(graceNoticeFromRow(row("team_ended"), NOW)?.losing ?? []), ...(graceNoticeFromRow(row("plan_ended"), NOW)?.losing ?? [])];
	for (const language of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const plans = JSON.parse(readFileSync(join(root, "lib/i18n/messages", language, "plans.json"), "utf8"));
		for (const loss of losses) {
			const words = "limit" in loss ? plans.graceBanner.losing[loss.limit] : plans.featureUpgrade.featureCopy[loss.feature]?.title;
			assert.equal(typeof words, "string", `${language}: ${JSON.stringify(loss)}`);
			assert.ok(words.length > 0);
		}
	}
	const banner = readFileSync(join(root, "components/plan-grace-banner.tsx"), "utf8");
	assert.match(banner, /t\(`losing\.\$\{loss\.limit\}`\)/);
	assert.match(banner, /featureCopy\.\$\{loss\.feature\}\.title/);
});
