process.env.EVM_PAYEE_ADDRESS ??= "0x2222222222222222222222222222222222222222";
process.env.CDP_API_KEY_ID ??= "placeholder";
process.env.CDP_API_KEY_SECRET ??= "placeholder";
process.env.BASE_URL ??= "http://localhost:3000";

const { createRouter, routerConfigFromEnv } = require("@agentcash/router");

const cfg = routerConfigFromEnv({
	title: "t",
	description: "d",
	guidance: "g",
});
const router = createRouter({ ...cfg, basePath: "api/agent" });
router
	.route({ path: "health", method: "GET" })
	.unprotected()
	.handler(async () => ({ ok: true }));

router
	.fetch(new Request("http://localhost:3000/api/agent/health"))
	.then(async (res) => {
		console.log("health", res.status, await res.text());
	})
	.catch((e) => {
		console.error(e);
		process.exit(1);
	});
