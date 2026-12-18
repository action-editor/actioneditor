import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { nvidiaVramGb } from "../workers/aws/editor/hardware";

test("nvidia-smi's answer becomes the card's memory in GB", () => {
	assert.equal(nvidiaVramGb(() => "15360\n"), 15);
	assert.equal(nvidiaVramGb(() => "23034\n23034\n"), 22.5);
});

test("no nvidia-smi means no card; a slow or failed nvidia-smi is asked again", () => {
	const missing = Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" });
	assert.equal(nvidiaVramGb(() => { throw missing; }), null);
	const timeout = Object.assign(new Error("spawnSync nvidia-smi ETIMEDOUT"), { code: "ETIMEDOUT" });
	assert.equal(nvidiaVramGb(() => { throw timeout; }), undefined);
	assert.equal(nvidiaVramGb(() => "No devices were found"), null);
	const src = readFileSync("workers/aws/editor/hardware.ts", "utf8");
	assert.match(src, /timeout: 30_000/);
	assert.match(src, /if \(answer !== undefined\) cached = report;/);
	const shim = readFileSync("workers/aws/editor/electron-shim.ts", "utf8");
	assert.match(shim, /timeout: 30_000/);
	assert.match(shim, /code === "ENOENT"\) gpuVendors = \[\]/);
});

test("the editor image warms its models once per instance and waits longer for the first load", () => {
	const warm = readFileSync(new URL("../workers/aws/editor/ae-warm.service", import.meta.url), "utf8");
	assert.match(warm, /ConditionPathExists=!\/var\/lib\/ae-warm\.done/);
	assert.match(warm, /ExecStart=\/bin\/sh \/opt\/ae-editor\/ae-warm\.sh/);
	assert.doesNotMatch(warm, /After=ae-editor/);
	const script = readFileSync(new URL("../workers/aws/editor/ae-warm.sh", import.meta.url), "utf8");
	assert.match(script, /first="Qwen3\.5-9B"/);
	assert.match(script, /dd if="\$f" of=\/dev\/null bs=16M/);
	const build = readFileSync(new URL("../workers/aws/editor/build-editor-ami.sh", import.meta.url), "utf8");
	assert.match(build, /systemctl enable ae-editor ae-editor-first-password ae-warm/);
	assert.match(build, /rm -f \/var\/lib\/ae-warm\.done/);
	assert.match(build, /install -m 0755 workers\/aws\/editor\/ae-warm\.sh/);
	const unit = readFileSync(new URL("../workers/aws/editor/ae-editor.service", import.meta.url), "utf8");
	assert.match(unit, /AE_LLM_START_TIMEOUT_MS=900000/);
	assert.match(unit, /AE_LLM_NO_MMAP=1/);
	const helpers = readFileSync(new URL("../desktop/src/native/helpers.ts", import.meta.url), "utf8");
	assert.match(helpers, /NO_MMAP \? \["--load-mode", "none"\]/);
	assert.match(script, /__ae\/login/);
});
