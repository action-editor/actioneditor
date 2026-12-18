/**
 * deploy-salad.mjs — Point the SaladCloud container group at an image, and prove
 * it took.
 *
 * Salad's update endpoint has one behaviour that makes a naive PATCH actively
 * dangerous: while a deployment is already in flight it answers **200 and keeps
 * the old image**. The field is dropped, `pending_change` stays true, and nothing
 * in the response says so. A build that deploys this way goes green while the
 * group keeps serving the previous image — exactly how the group ran `sha-d56baaf`
 * for three commits, with each commit's summary claiming it had deployed.
 *
 * Send a fuller container object during that same window and the API does say
 * what is wrong — `400 pending_update_in_progress` — which is the signal this
 * script waits on instead of guessing.
 *
 * So: wait for the group to be quiet, patch, read the image back, and retry if it
 * did not stick. Failing loudly is the point; a silent no-op is the bug.
 *
 *   IMAGE_REF=ghcr.io/owner/image:tag node scripts/deploy-salad.mjs
 *
 * Env: SALAD_API_KEY (required), SALAD_ORG, SALAD_PROJECT, SALAD_CONTAINER_GROUP,
 * SALAD_DEPLOY_TIMEOUT_MS, SALAD_REPLICAS (default 2). The GHCR package is public,
 * so Salad pulls anonymously — GHCR_PULL_USERNAME + GHCR_PULL_TOKEN are optional
 * (only if you temporarily make the package private again).
 */

const API_KEY = process.env.SALAD_API_KEY;
const ORG = process.env.SALAD_ORG;
const PROJECT = process.env.SALAD_PROJECT || "default";
const GROUP = process.env.SALAD_CONTAINER_GROUP;
const IMAGE_REF = process.env.IMAGE_REF;

const SETTLE_TIMEOUT_MS = Number(
	process.env.SALAD_DEPLOY_TIMEOUT_MS || 900_000,
);
const POLL_MS = Number(process.env.SALAD_DEPLOY_POLL_MS || 15_000);
const MAX_ATTEMPTS = Number(process.env.SALAD_DEPLOY_ATTEMPTS || 4);

const base = () =>
	`https://api.salad.com/api/public/organizations/${ORG}/projects/${PROJECT}/containers/${GROUP}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @returns {Promise<Record<string, any>>} */
export async function getGroup(fetchImpl = fetch) {
	const res = await fetchImpl(base(), {
		headers: { "Salad-Api-Key": API_KEY },
	});
	if (!res.ok) throw new Error(`GET group failed: HTTP ${res.status}`);
	return res.json();
}

/**
 * The patch, as a value, so a test can assert on it without a network call.
 *
 * `image` — a pushed image nothing repoints is not a deploy.
 *
 * `priority: low` — one step above Lowest (`batch`). Still interruptible, but
 * less likely to get snatched mid-pull; we keep two replicas for redundancy.
 *
 * `image_caching` — without it Salad keeps pulled layers briefly and every
 * reallocation re-downloads the whole image.
 *
 * `replicas` — defaults to 2. Override with `SALAD_REPLICAS` (or an explicit
 * arg). Scaling is a non-versioned field, so it does not restart a healthy
 * group by itself.
 */
export function buildPatch(
	/** @type {{ image: string; username?: string; password?: string; replicas?: number }} */ {
		image,
		username,
		password,
		replicas = 2,
	},
) {
	/** @type {Record<string, any>} */
	const container = { image, priority: "low", image_caching: true };
	if (password) {
		container.registry_authentication = { basic: { username, password } };
	}
	/** @type {Record<string, any>} */
	const patch = { container };
	if (typeof replicas === "number" && Number.isFinite(replicas) && replicas >= 1) {
		patch.replicas = Math.floor(replicas);
	}
	return patch;
}

/**
 * Block until the group has no update in flight.
 *
 * `pending_change` is the field to trust. Instance counts are not: a group can
 * read "1 running" while a second instance is still pulling, and a patch sent
 * then is the one that gets silently dropped.
 */
export async function waitForQuiet({
	timeoutMs = SETTLE_TIMEOUT_MS,
	pollMs = POLL_MS,
	getGroupImpl = getGroup,
	log = console.log,
} = {}) {
	const deadline = Date.now() + timeoutMs;
	let group = await getGroupImpl();
	while (group.pending_change && Date.now() < deadline) {
		const state = group.current_state ?? {};
		log(
			`  waiting for the group to settle: ${state.status ?? "?"} — ${state.description ?? "no detail"}`,
		);
		await sleep(pollMs);
		group = await getGroupImpl();
	}
	if (group.pending_change) {
		throw new Error(
			`group still had an update in flight after ${Math.round(timeoutMs / 1000)}s ` +
				`(${group.current_state?.description ?? "no detail"}). Not patching over it.`,
		);
	}
	return group;
}

async function patchOnce(patch) {
	const res = await fetch(base(), {
		method: "PATCH",
		headers: {
			"Salad-Api-Key": API_KEY,
			"Content-Type": "application/merge-patch+json",
		},
		body: JSON.stringify(patch),
	});
	const text = await res.text();
	return { status: res.status, text };
}

function fail(message) {
	console.error(`::error::${message}`);
	process.exit(1);
}

async function main() {
	for (const [name, value] of [
		["SALAD_API_KEY", API_KEY],
		["SALAD_ORG", ORG],
		["SALAD_CONTAINER_GROUP", GROUP],
		["IMAGE_REF", IMAGE_REF],
	]) {
		if (!value) fail(`${name} is required`);
	}

	const replicasEnv = process.env.SALAD_REPLICAS?.trim();
	const replicas = replicasEnv ? Number(replicasEnv) : 2;
	if (!Number.isFinite(replicas) || replicas < 1) {
		fail(`SALAD_REPLICAS must be an integer >= 1 (got ${replicasEnv})`);
	}

	const patch = buildPatch({
		image: IMAGE_REF,
		username: process.env.GHCR_PULL_USERNAME,
		password: process.env.GHCR_PULL_TOKEN,
		replicas,
	});
	const credentialed = Boolean(patch.container.registry_authentication);
	console.log(`Pointing ${GROUP} at ${IMAGE_REF}`);
	console.log(`  pull credentials: ${credentialed ? "sent" : "none"}`);
	console.log(`  priority: ${patch.container.priority}`);
	console.log(`  replicas: ${patch.replicas}`);

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		const quiet = await waitForQuiet();
		if (
			process.env.FLEET_ENABLE_COMFY === "1" ||
			process.env.FLEET_ENABLE_COMFY === "0"
		) {
			patch.container.environment_variables = {
				...(quiet.container?.environment_variables ?? {}),
				FLEET_ENABLE_COMFY: process.env.FLEET_ENABLE_COMFY,
			};
		}

		const { status, text } = await patchOnce(patch);
		// The one error worth retrying rather than reporting: a deploy started
		// between the settle check and the patch.
		if (status === 400 && text.includes("pending_update_in_progress")) {
			console.log(`  attempt ${attempt}: an update started underneath us`);
			continue;
		}
		if (status !== 200)
			fail(`Salad rejected the update (HTTP ${status}): ${text}`);

		const applied = await getGroup();
		if (applied.container?.image === IMAGE_REF) {
			const state = applied.current_state?.status ?? "unknown";
			const sizeGb = applied.container.size
				? `${(applied.container.size / 1e9).toFixed(2)}GB`
				: "size unknown";
			console.log(
				`  applied on attempt ${attempt} — ${sizeGb}, group is ${state}`,
			);

			// A group whose autostart policy is off stays stopped through a config
			// change, so an image update alone would leave the fix unpulled.
			if (state === "stopped") {
				console.log("  starting the group");
				await fetch(`${base()}/start`, {
					method: "POST",
					headers: { "Salad-Api-Key": API_KEY, "Content-Length": "0" },
				});
			}

			const summary = process.env.GITHUB_STEP_SUMMARY;
			if (summary) {
				const { appendFile } = await import("node:fs/promises");
				await appendFile(
					summary,
					`### Deployed to SaladCloud\n\n\`${IMAGE_REF}\` (${sizeGb}) — group \`${GROUP}\` was \`${state}\` after the update.\n\n`,
				);
			}
			return;
		}

		console.log(
			`  attempt ${attempt}: 200 but the group still points at ${applied.container?.image}`,
		);
	}

	fail(
		`Salad accepted the update but never applied ${IMAGE_REF}. ` +
			(credentialed
				? "Credentials were sent, so check the token has read:packages and can see this package."
				: "The GHCR package should be public so Salad can pull anonymously — confirm visibility, or set GHCR_PULL_TOKEN for a private package."),
	);
}

// Importable for tests; only deploys when run directly.
if (process.argv[1]?.endsWith("deploy-salad.mjs")) {
	main().catch((error) => fail(error.message));
}
