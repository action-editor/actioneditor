/**
 * The GPU panel on AWS: the host switch, the panel's jobs as the app's worker
 * jobs, the open-models-only image, and the AMI build.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { appInterviewArgs, asJobUrl, localFilePath, localFileUrl, partFileName } from "../workers/gpu-panel/app-jobs.mjs";
import { dropHostBlocks, ec2InstanceId, instanceIdSignIn, isInstanceId, MODEL_VIEWER_CDN, MODEL_VIEWER_LOCAL, pageAssets, pageForHost, panelHost } from "../workers/gpu-panel/panel-host.mjs";
import { AWS_BUNDLES, forbiddenOnDisk, linkToStore, planCheck, STORE_FOLDERS } from "../workers/aws/ai-image-video/prefetch-models.mjs";

const read = (path: string) => readFileSync(path, "utf8");

test("the panel is Lightning unless EC_PANEL_HOST says aws, and AWS has no outside sign-in or sale", () => {
	assert.equal(panelHost({}).id, "lightning");
	assert.equal(panelHost({ EC_PANEL_HOST: "nope" }).id, "lightning");
	const lightning = panelHost({ EC_PANEL_HOST: "lightning" });
	assert.equal(lightning.contentRewards && lightning.upgrade && lightning.workflowUpdate, true);
	assert.equal(lightning.mesh, false);
	const aws = panelHost({ EC_PANEL_HOST: " AWS " });
	assert.equal(aws.id, "aws");
	assert.deepEqual(
		[aws.contentRewards, aws.upgrade, aws.workflowUpdate, aws.templateIgnore],
		[false, false, false, false],
	);
	assert.equal(aws.tls, true);
	assert.equal(aws.mesh, true);
	assert.equal(aws.mcpName, "aws-gpu");
});

test("the panel container gets the Vulkan driver (NVIDIA runtime, all capabilities)", () => {
	const unit = read("workers/aws/ai-image-video/ec-panel.service");
	assert.match(unit, /--runtime=nvidia -e NVIDIA_VISIBLE_DEVICES=all -e NVIDIA_DRIVER_CAPABILITIES=all/);
	assert.doesNotMatch(unit, /--gpus all/);
	assert.match(read("workers/aws/ai-image-video/build-ami.sh"), /realesrgan-ncnn-vulkan -i v\.png -o v4\.png/);
});

test("AWS leaves Lightning's blocks out of the page; Lightning hides AWS's", () => {
	const html = '<p data-host="lightning">Studio</p><p data-host="aws" hidden>Instance ID</p>';
	assert.equal(pageForHost(html, panelHost({ EC_PANEL_HOST: "aws" })), '<p data-host="aws">Instance ID</p>');
	assert.equal(pageForHost(html, panelHost({})), '<p data-host="lightning">Studio</p><p data-host="aws" hidden>Instance ID</p>');
	const nested = '<div data-host="lightning"><div><p>a</p></div><span>b</span></div><div id="keep"></div>';
	assert.equal(dropHostBlocks(nested, "lightning"), '<div id="keep"></div>');
	const awsPage = pageForHost(read("workers/gpu-panel/gpu-panel.html"), panelHost({ EC_PANEL_HOST: "aws" }));
	for (const gone of ['id="account-app"', 'id="update-wf"', "Update workflows from GitHub", 'data-host="lightning"']) {
		assert.ok(!awsPage.includes(gone), gone);
	}
	assert.ok(awsPage.includes('id="password-login"') && awsPage.includes('id="first-password"') && awsPage.includes('id="jobs"'));
	// The script copes with those elements being absent.
	assert.match(awsPage, /if \(\$\("account-link"\)\) \$\("account-link"\)\.onclick/);
	// The optional Action Editor key box stays, worded as a question, with no sale.
	assert.ok(awsPage.includes('id="account-key"') && awsPage.includes("Already use Action Editor?"));
	assert.match(awsPage, /any plan, Free included/);
	assert.doesNotMatch(awsPage, /UPGRADE_URL|Content Rewards API key/);
	assert.match(awsPage, /if \(\$\("update-wf"\)\) \$\("update-wf"\)\.onclick/);
	const page = read("workers/gpu-panel/gpu-panel.html");
	// The Content Rewards key, the workflow update and the upgrade card are Lightning's.
	for (const marker of [
		'<p data-host="lightning"><button id="update-wf"',
		'<p data-host="lightning"><button id="update-wf"',
		'<div id="cra-upsell" data-host="lightning">',
	]) {
		assert.ok(page.includes(marker), marker);
	}
	assert.match(page, /data-host="aws" hidden>The first time, sign in with this machine's <strong>instance ID<\/strong>/);
	// The studio password is the only sign-in, on every host.
	assert.ok(page.includes('<div id="password-login">'));
	assert.doesNotMatch(page, /whop/i);
	assert.match(page, /\[data-host\]\[hidden\] \{ display: none !important; \}/);
});

test("on AWS the panel's server drops the account link and workflow updates, and speaks HTTPS", () => {
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.doesNotMatch(panel, /\/api\/whop\//);
	// The account link is its own switch, on for both hosts; AWS links through /api/worker/aws-gpu-link.
	assert.match(panel, /if \(HOST\.accountLink && req\.method === "POST" && path === "\/api\/account-link"\)/);
	assert.match(panel, /if \(!HOST\.accountLink \|\| !readWorkerEnv\(\)\) return;/);
	assert.match(panel, /const route = HOST\.id === "aws" \? "aws-gpu-link" : "lightning-gpu-link";/);
	assert.match(panel, /return HOST\.id === "aws" \? join\(DATA, "ec-link"\) : join\(HOME, "ec-link"\);/);
	assert.equal(panelHost({ EC_PANEL_HOST: "aws" }).accountLink, true);
	assert.match(panel, /if \(!HOST\.workflowUpdate\) return send\(res, 400/);
	assert.match(panel, /HOST\.tls \? \(handler\) => createTlsServer\(panelTls\(\), handler\) : createServer/);
	// The first AWS password is random per instance (AWS Marketplace), must be changed, and is printed on the serial console.
	assert.match(panel, /if \(HOST\.id === "aws" && !existsSync\(join\(DATA, "panel-password\.txt"\)\)\) \{\n\tmkdirSync\(DATA, \{ recursive: true \}\);\n\twriteFileSync\(join\(DATA, "panel-password\.txt"\), `\$\{randomBytes\(15\)\.toString\("base64url"\)\}/);
	assert.doesNotMatch(panel, /panel-password\.txt"\), `\$\{instanceId\}/);
	const firstPassword = read("workers/aws/ai-image-video/ec-panel-first-password.service");
	assert.match(firstPassword, /password-must-change/);
	assert.match(firstPassword, />\s*\/dev\/console/);
	// A slow first boot took over 3 minutes to write the password; both wait up to 30.
	assert.match(firstPassword, /seq 1 900/);
	assert.match(read("workers/aws/editor/ae-editor-first-password.service"), /seq 1 900/);
	assert.match(read("workers/aws/ai-image-video/build-ami.sh"), /systemctl enable ec-panel ec-warm ec-panel-first-password/);
	// The studio's disk clean-up deletes the TRELLIS weights; AWS keeps them.
	assert.match(panel, /if \(HOST\.id === "lightning"\) \{\n\t\t\tfreeOmnisvgDisk\(\);\n\t\t\tfreeCloreMeshDisk\(\);/);
	assert.match(panel, /serverInfo: \{ name: HOST\.mcpName, version: "1\.0\.0" \}/);
});

test("the instance ID comes from IMDSv2, a token first", async () => {
	assert.equal(isInstanceId("i-0123456789abcdef0"), true);
	assert.equal(isInstanceId("i-xyz"), false);
	const calls: string[] = [];
	const fetchImpl = async (url: string, init: { method?: string; headers?: Record<string, string> }) => {
		calls.push(`${init?.method || "GET"} ${url}`);
		if (url.endsWith("/api/token")) return new Response("tok");
		assert.equal(init.headers?.["X-aws-ec2-metadata-token"], "tok");
		return new Response("i-0123456789abcdef0\n");
	};
	assert.equal(await ec2InstanceId(fetchImpl as unknown as typeof fetch), "i-0123456789abcdef0");
	assert.deepEqual(calls, ["PUT http://169.254.169.254/latest/api/token", "GET http://169.254.169.254/latest/meta-data/instance-id"]);
	const offEc2 = async () => {
		throw new Error("no route");
	};
	assert.equal(await ec2InstanceId(offEc2 as unknown as typeof fetch), null);
});

test("the first sign-in takes this instance's ID, and nothing else that looks like one", () => {
	const id = "i-0123456789abcdef0";
	assert.equal(instanceIdSignIn(id, id), true);
	assert.equal(instanceIdSignIn("  I-0123456789ABCDEF0 ", id), true);
	assert.equal(instanceIdSignIn("i-0123456789abcdef1", id), false);
	assert.equal(instanceIdSignIn("", id), false);
	assert.equal(instanceIdSignIn(id, null), false);
	assert.equal(instanceIdSignIn("not-an-id", "not-an-id"), false);
});

test("the AWS sign-in page asks for the instance ID first, and the editor's too", async () => {
	const html = readFileSync(new URL("../workers/gpu-panel/gpu-panel.html", import.meta.url), "utf8");
	const aws = pageForHost(html, panelHost({ EC_PANEL_HOST: "aws" }));
	assert.match(aws, /sign in with this machine's <strong>instance ID<\/strong>/);
	assert.match(aws, /Password, or the instance ID the first time/);
	const { loginPage, settingsPage } = await import("../workers/aws/editor/pages");
	assert.match(loginPage({ lang: "en", error: "", firstPasswordFile: true }), /Instance ID \(first sign-in\) or password/);
	assert.doesNotMatch(loginPage({ lang: "en", error: "", firstPasswordFile: false }), /Instance ID/);
	const first = settingsPage({
		lang: "en",
		mustChange: true,
		tls: { trusted: false, staging: false, ip: "", daysLeft: 0, busy: false, error: "", terms: "" },
		address: "https://1.2.3.4",
		message: "",
		connections: [],
	});
	assert.doesNotMatch(first, /name="current"/);
});

test("a file on the machine passes through the worker's jobs as a local URL and back", () => {
	const url = localFileUrl("/var/lib/ec-panel/jobs/ab12/left photo.png");
	assert.equal(url, "http://panel.local/file/var/lib/ec-panel/jobs/ab12/left%20photo.png");
	assert.equal(localFilePath(url), "/var/lib/ec-panel/jobs/ab12/left photo.png");
	assert.equal(localFilePath("https://cdn.example/x.png"), null);
	assert.equal(localFilePath("http://panel.local/file/var/../etc/passwd"), null);
	assert.equal(localFileUrl("relative.png"), "");
	assert.equal(asJobUrl("https://cdn.example/x.png"), "https://cdn.example/x.png");
	assert.equal(asJobUrl("/tmp/a.png"), "http://panel.local/file/tmp/a.png");
	assert.equal(asJobUrl("a.png"), "");
	assert.equal(partFileName("interview-left", "png"), "interview-left.png");
	assert.equal(partFileName("../line 2/0", "mp4"), "line-2-0.mp4");
});

test("the panel's Street Interview form becomes the editor_interview args the app sends", () => {
	const args = appInterviewArgs({
		left: { prompt: "a woman in a red coat", voice: "af_bella", engine: "kokoro", imagePath: "/jobs/1/left.png" },
		right: { prompt: "", voice: "am_adam", engine: "chatterbox", imagePath: "/jobs/1/right.png", refAudio: "/jobs/1/right.wav" },
		background: { prompt: "a busy market", imagePath: "" },
		beats: [
			{ who: "left", text: "What brings you here?", start: "plate" },
			{ who: "right", text: "Flowers.", start: "background", backgroundPath: "/jobs/1/bg2.png" },
		],
		aspectRatio: "16:9",
		width: 832,
		height: 480,
		openingSec: 1.5,
		stillCache: false,
		lines: [2],
		priorLines: [{ index: 0, clips: [{ path: "/jobs/1/line-0-0.mp4", kind: "speech" }] }],
		plateUrl: "/jobs/1/plate-0.png",
		openingUrl: "/jobs/1/opening.mp4",
	});
	assert.equal(args.leftPrompt, "a woman in a red coat");
	assert.equal(args.leftVoice, "af_bella");
	assert.equal(args.leftImageUrl, "http://panel.local/file/jobs/1/left.png");
	assert.equal(args.rightEngine, "chatterbox");
	assert.equal(args.rightRefAudioUrl, "http://panel.local/file/jobs/1/right.wav");
	assert.equal(args.backgroundPrompt, "a busy market");
	assert.equal("backgroundUrl" in args, false);
	assert.deepEqual(args.beats[1], { who: "right", text: "Flowers.", start: "background", backgroundUrl: "http://panel.local/file/jobs/1/bg2.png" });
	assert.equal("backgroundPath" in args.beats[1], false);
	assert.deepEqual([args.aspectRatio, args.width, args.height, args.openingSec, args.stillCache], ["16:9", 832, 480, 1.5, false]);
	// One machine: no lines handed to other boxes.
	assert.equal(args.parallel, false);
	assert.deepEqual(args.lines, [2]);
	assert.equal(args.priorLines[0].clips[0].url, "http://panel.local/file/jobs/1/line-0-0.mp4");
	assert.equal(args.plateUrl, "http://panel.local/file/jobs/1/plate-0.png");
	assert.equal(args.openingUrl, "http://panel.local/file/jobs/1/opening.mp4");
});

test("the panel runs the app's interview, scene and packshot jobs, not copies of them", () => {
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /import \{ runInterviewJob \} from "\.\.\/ai-image-video\/src\/interview-job\.mjs";/);
	assert.match(panel, /uploadPart: async \(part, bytes, _type, ext\) => localFileUrl\(keep\(part, bytes, ext\)\)/);
	assert.match(panel, /const local = localFilePath\(url\);\n\tif \(local\) return readFileSync\(assertAllowedLocalRef\(local\)\);/);
	// Image to Video and the talking still are the scene job, segment by segment too.
	assert.match(panel, /if \(job\.kind === "scene" \|\| job\.kind === "i2v" \|\| job\.kind === "talk"\) \{/);
	assert.match(panel, /const clip = await runSceneClip\(job, segInputs, i, total\);/);
	assert.doesNotMatch(panel, /function (runTalkClip|runMotionClip|bestInterviewPlate|joinInterviewClips)\b/);
	assert.doesNotMatch(panel, /runComfy\("(talking_s2v|i2v)"/);
	// The packshot on a host that keeps the TRELLIS weights.
	assert.match(panel, /if \(job\.kind === "product_mesh" && HOST\.mesh\) \{\n\t\tawait runDropdownProduct\(job, inputs\);/);
	assert.match(panel, /if \(HOST\.mesh\) \{\n\tJOBS\.product_mesh = \{/);
});

test("no image fetches or reads the research-only pose models (D17)", () => {
	for (const gone of ["src/pose-models.mjs", "src/open-models.mjs", "scripts/bake-pose-models.sh"]) {
		assert.ok(!existsSync(`workers/ai-image-video/${gone}`), gone);
	}
	const dockerfile = read("workers/ai-image-video/Dockerfile");
	assert.match(dockerfile, /RUN mkdir -p \/opt\/ec && touch \/opt\/ec\/open-models-only && rm -rf \/opt\/pose\n/);
	assert.doesNotMatch(read("workers/browser-editor/Dockerfile"), /bake-pose-models/);
	assert.match(read("workers/ai-image-video/src/comfy-jobs.mjs"), /const noSkeleton = async \(\) => null;/);
});

test("the AWS model plan is the app's bundles, and none of its files is on the restricted list", () => {
	const rows = planCheck();
	assert.deepEqual(rows.filter((row) => row.problem), []);
	for (const bundle of AWS_BUNDLES) assert.ok(rows.some((row) => row.bundle === bundle && row.id), bundle);
	assert.ok(rows.some((row) => row.id === "wan-s2v-14b"));
	assert.ok(rows.some((row) => row.id === "flux2-klein-unet"));
	assert.ok(rows.some((row) => row.bundle === "face"));
	assert.ok(!AWS_BUNDLES.includes("musetalk"), "MuseTalk is removed (HDTF)");
	// The app's browser translation models, in place of Argos.
	assert.equal(rows.filter((row) => row.bundle === "translate").length, 14);
	assert.ok(rows.some((row) => row.bundle === "translate" && row.id === "Xenova/m2m100_418M"));
	// A restricted entry is caught before anything downloads.
	const caught = planCheck(["fake"], () => [{ id: "bisenet", repo: "zllrunning/face-parsing.PyTorch", hfPath: "79999_iter.pth" }]);
	assert.ok(caught.find((row) => row.id === "bisenet")?.problem);
	const missing = planCheck(["nope"], () => []);
	assert.match(String(missing[0].problem), /not in the plan/);
});

test("the image is searched for files that must not ship", () => {
	const tree: Record<string, string[] | null> = {
		"/opt": ["musetalk", "pose", "nsfw", "argos-translate", "translate-models"],
		"/opt/argos-translate": ["packages"],
		"/opt/translate-models": ["Xenova"],
		"/opt/translate-models/Xenova": ["opus-mt-en-es"],
		"/opt/translate-models/Xenova/opus-mt-en-es": ["config.json"],
		"/opt/musetalk": ["models"],
		"/opt/musetalk/models": ["face-parse-bisent"],
		"/opt/musetalk/models/face-parse-bisent": ["79999_iter.pth", "resnet18.pth"],
		"/opt/pose": ["yolox.onnx"],
		"/opt/nsfw": ["marqo-nsfw-384.onnx"],
	};
	const fs = {
		existsSync: (p: string) => p in tree || Object.values(tree).some(() => false),
		readdirSync: (p: string) => tree[p] ?? [],
		statSync: (p: string) => ({ isDirectory: () => Array.isArray(tree[p]) }),
	};
	const found = forbiddenOnDisk(["/opt"], fs as never).map((row) => row.path);
	assert.deepEqual(found.sort(), ["/opt/argos-translate", "/opt/musetalk", "/opt/pose"]);
});

test("the AMI builds the app's image without the pose models and runs the panel from it", () => {
	const build = read("workers/aws/ai-image-video/build-ami.sh");
	for (const arg of ["INCLUDE_COMFY=1", "INSTALL_COMFY_RIG=0", "OPEN_MODELS_ONLY=1", "MODEL_BAKE=none"]) {
		assert.match(build, new RegExp(`--build-arg ${arg}`), arg);
	}
	assert.match(build, /-f workers\/ai-image-video\/Dockerfile -t "\$BASE_TAG" workers\/ai-image-video$/m);
	assert.match(build, /node \/opt\/ec-panel\/workers\/aws\/ai-image-video\/prefetch-models\.mjs/);
	assert.match(build, /test ! -e \/opt\/argos-translate/);
	// ComfyUI is installed while the AMI is built, as a box does on first boot, and without Argos.
	const prefetch = read("workers/aws/ai-image-video/prefetch-models.mjs");
	assert.match(prefetch, /INCLUDE_COMFY: "1", INSTALL_COMFY_RIG: "0", COMFY_FETCH_WEIGHTS: "0", OPEN_MODELS_ONLY: "1"/);
	assert.match(prefetch, /run\("bash", \["scripts\/install-comfy\.sh"\]/);
	assert.match(prefetch, /prefetchTranslateModels\(translateModels\(\), \{ \.\.\.process\.env, EC_TRANSLATE_OFFLINE: "0" \}\)/);
	const panelImage = read("workers/aws/ai-image-video/panel.Dockerfile");
	assert.match(panelImage, /test -f \/opt\/ec\/open-models-only/);
	assert.match(panelImage, /ln -sfn \/app \/opt\/ec-panel\/workers\/ai-image-video/);
	assert.match(panelImage, /EC_PANEL_HOST=aws/);
	// Translation comes with the base image (its models baked, read offline).
	assert.match(read("workers/ai-image-video/Dockerfile"), /EC_TRANSLATE_MODELS=\/opt\/translate-models \\\n\tEC_TRANSLATE_OFFLINE=1/);
	assert.match(panelImage, /CMD \["node", "\/opt\/ec-panel\/workers\/gpu-panel\/gpu-panel\.mjs"\]/);
	const unit = read("workers/aws/ai-image-video/ec-panel.service");
	assert.match(unit, /--network host/);
	assert.match(unit, /-v \/var\/lib\/ec-panel:\/var\/lib\/ec-panel/);
	assert.match(unit, /ec-panel:ready/);
	// The weights stay on the host, mounted where the image's links point.
	assert.match(unit, /-v \/var\/lib\/ec-models:\/mnt\/ec-models/);
	assert.match(build, /-v "\$MODEL_STORE:\$STORE_MOUNT" -e EC_MODEL_STORE="\$STORE_MOUNT"/);
	assert.match(build, /MODEL_STORE="\/var\/lib\/ec-models"/);
	assert.match(build, /STORE_MOUNT="\/mnt\/ec-models"/);
	const seal = read("workers/aws/ai-image-video/seal-instance.sh");
	assert.match(seal, /authorized_keys/);
	assert.match(seal, /PasswordAuthentication no/);
	assert.match(seal, /cloud-init clean/);
});

test("the AWS page loads nothing from outside the instance; Lightning keeps its card and CDNs", () => {
	const aws = panelHost({ EC_PANEL_HOST: "aws" });
	const lightning = panelHost({});
	const sample = `<head>\n<!-- lightning-only: x -->\n<script src="https://cdn.tailwindcss.com"></script>\n<!-- /lightning-only -->\n<script type="module" src="${MODEL_VIEWER_CDN}"></script>\n</head>`;
	assert.equal(pageAssets(sample, aws), `<head>\n<script type="module" src="${MODEL_VIEWER_LOCAL}"></script>\n</head>`);
	assert.equal(pageAssets(sample, lightning), sample);
	const html = read("workers/gpu-panel/gpu-panel.html");
	const page = pageAssets(pageForHost(html, aws), aws);
	// No script, stylesheet or preconnect pointing off the machine, and no upsell card or its script.
	assert.deepEqual(page.match(/<(script|link)\b[^>]*\b(src|href)="https?:\/\/[^"]*"/g) ?? [], []);
	assert.doesNotMatch(page, /id="cra-upsell"|revenueTabData|tailwind\.config|lucide@/);
	assert.ok(page.includes(`<script type="module" src="${MODEL_VIEWER_LOCAL}"></script>`));
	// Every marker closes, so nothing after the card is lost.
	assert.equal((html.match(/<!-- lightning-only/g) ?? []).length, (html.match(/<!-- \/lightning-only -->/g) ?? []).length);
	assert.match(page, /<div id="jobs"><\/div>/);
	assert.match(page, /const VOICES = \{\{VOICES\}\};/);
	// Lightning's page is as it was.
	const studio = pageAssets(pageForHost(html, lightning), lightning);
	assert.match(studio, /id="cra-upsell"/);
	assert.ok(studio.includes(MODEL_VIEWER_CDN));
	// The image carries the viewer and the panel serves it; the build patches Ubuntu.
	const image = read("workers/aws/ai-image-video/panel.Dockerfile");
	assert.match(image, /npm pack --silent @google\/model-viewer@3\.5\.0/);
	assert.match(image, /cp package\/dist\/model-viewer\.min\.js \/opt\/ec-panel\/workers\/gpu-panel\/vendor\//);
	assert.match(image, /apt-get -y -o Dpkg::Options::=--force-confold upgrade/);
	assert.match(read("workers/aws/ai-image-video/build-ami.sh"), /apt-get -y -o Dpkg::Options::=--force-confold full-upgrade/);
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /if \(!Object\.hasOwn\(VENDOR_FILES, name\) \|\| !existsSync\(file\)\) return send\(res, 404/);
	assert.match(panel, /return withPageText\(pageAssets\(pageForHost\(readFileSync\(join\(HERE, "gpu-panel\.html"\), "utf8"\), HOST\), HOST\), words, lang\)/);
});

test("the big model folders become links into the host store, keeping what is in them", () => {
	assert.deepEqual(STORE_FOLDERS.map((f) => f.path), ["/app/comfy/ComfyUI/models", "/root/.cache/huggingface"]);
	const calls: string[] = [];
	const fs = {
		mkdirSync: (p: string) => calls.push(`mkdir ${p}`),
		lstatSync: (p: string) => {
			if (p === "/app/comfy/ComfyUI/models") return { isSymbolicLink: () => false };
			throw new Error("ENOENT");
		},
		cpSync: (from: string, to: string) => calls.push(`cp ${from} ${to}`),
		rmSync: (p: string) => calls.push(`rm ${p}`),
		symlinkSync: (target: string, p: string) => calls.push(`ln ${target} ${p}`),
		existsSync: () => true,
	};
	assert.equal(linkToStore("/app/comfy/ComfyUI/models", "comfy-models", "/mnt/ec-models", fs as never), true);
	assert.deepEqual(calls, [
		"mkdir /mnt/ec-models/comfy-models",
		"cp /app/comfy/ComfyUI/models /mnt/ec-models/comfy-models",
		"rm /app/comfy/ComfyUI/models",
		"mkdir /app/comfy/ComfyUI",
		"ln /mnt/ec-models/comfy-models /app/comfy/ComfyUI/models",
	]);
	calls.length = 0;
	// A folder that is not there yet is just linked; no store, nothing changes.
	assert.equal(linkToStore("/root/.cache/huggingface", "hf-cache", "/mnt/ec-models", fs as never), true);
	assert.deepEqual(calls, ["mkdir /mnt/ec-models/hf-cache", "mkdir /root/.cache", "ln /mnt/ec-models/hf-cache /root/.cache/huggingface"]);
	assert.equal(linkToStore("/root/.cache/huggingface", "hf-cache", "", fs as never), false);
});

test("on AWS the instance-ID password must be replaced before the panel does anything else", () => {
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	// The marker is written with the instance-ID password and removed by any password change.
	assert.match(panel, /writeFileSync\(MUST_CHANGE_FILE/);
	assert.match(panel, /panelPasswordValue = next;\n\trmSync\(MUST_CHANGE_FILE, \{ force: true \}\);/);
	// Every other API route, and MCP, answers 403 until then; sign-in says so.
	assert.match(panel, /path !== "\/api\/login" && path !== "\/api\/password" && mustChangePassword\(\)\) \{\n\t\t\treturn send\(res, 403/);
	assert.match(panel, /mcpKey\(req, url\)\) return send\(res, 401[^\n]*\n\t\t\tif \(mustChangePassword\(\)\) return send\(res, 403/);
	assert.match(panel, /\{ ok: true, mustChangePassword: mustChangePassword\(\) \}/);
	assert.match(panel, /if \(passwordMatches\(next\)\) return send\(res, 400/);
	const html = read("workers/gpu-panel/gpu-panel.html");
	assert.match(html, /id="first-password"/);
	assert.match(html, /if \(result\.mustChangePassword\) return showFirstPassword\(\);/);
	assert.match(html, /res\.status === 403 && data\.mustChangePassword/);
});

test("a new instance warms its disk once in the background, and ComfyUI gets longer to start on AWS", () => {
	const warm = read("workers/aws/ai-image-video/ec-warm.service");
	assert.match(warm, /ConditionPathExists=!\/var\/lib\/ec-warm\.done/);
	assert.match(warm, /IOSchedulingClass=idle/);
	assert.match(warm, /dirs="\/var\/lib\/ec-models \$dirs"/);
	// The Fast Start image warms only the container: ec-models writes the weights fresh.
	assert.match(warm, /\[ -f \/opt\/ec-panel\/models-s3\.json \] \|\|/);
	assert.match(warm, /! -name "\*\.part"/);
	// It waits for the panel, and reads with few enough readers that the panel stays quick.
	assert.match(warm, /After=local-fs\.target ec-panel\.service/);
	assert.match(warm, /ExecStartPre=.*curl -sk -m 3 -o \/dev\/null https:\/\/127\.0\.0\.1\//);
	assert.match(warm, /xargs -0 -r -P 4 /);
	const build = read("workers/aws/ai-image-video/build-ami.sh");
	assert.match(build, /systemctl enable ec-panel ec-warm/);
	assert.match(build, /rm -f \/var\/lib\/ec-warm\.done/);
	assert.equal(panelHost({ EC_PANEL_HOST: "aws" }).comfyStartMinutes, 45);
	assert.equal(panelHost({}).comfyStartMinutes, 8);
	assert.match(read("workers/gpu-panel/gpu-panel.mjs"), /\(HOST\.comfyStartMinutes \|\| 8\) \* 60_000/);
});
