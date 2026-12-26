/**
 * The shape of a clip made on a person's Hugging Face studio, and the record of a job that failed there.
 *
 * 2026-12-26: a talking scene asked for in 1:1 from a square still came back 832 × 480 with the top of the
 * head cut off. The call's shape was never sent, any still not taller than wide counted as landscape, and the
 * studio could only draw wide or tall. And a 3D model the studio refused stayed "running" in the person's
 * bucket, with 0 GPU seconds, for good.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HF_STUDIO_ORIGIN, studioClipFrame, studioRequestFor } from "../lib/compute/hf-studio";
import { WORKFLOW_MACHINE_ARG } from "../lib/fleet/workflow-stamp";
import { runToolOnMachine } from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { runStudioJob } from "../packages/actioneditor-editor/services/hf-studio-runner";
import { runStudioCode } from "./helpers/studio-space";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const square = { width: 1024, height: 1024 };

test("a clip is drawn in the shape asked for, else in its still's own", () => {
	const frame = (ask: Parameters<typeof studioClipFrame>[0], hd = false) => studioClipFrame(ask, hd, "Landscape");
	// Today's two frames go as they always did, by name alone.
	for (const ask of [{ ratio: "16:9" }, { orientation: "horizontal" }, { width: 832, height: 480 }, { picture: { width: 1344, height: 768 } }]) {
		assert.deepEqual(frame(ask), { name: "Landscape" });
	}
	for (const ask of [{ ratio: "9:16" }, { orientation: "portrait" }, { picture: { width: 1080, height: 1920 } }]) {
		assert.deepEqual(frame(ask), { name: "Portrait" });
	}
	assert.deepEqual(frame({}), { name: "Landscape" }, "nothing to go by");
	assert.deepEqual(studioClipFrame({}, false, "Portrait"), { name: "Portrait" });
	// The rest by exact size, near the same number of pixels.
	assert.deepEqual(frame({ picture: square }).exact, { width: 640, height: 640 });
	assert.deepEqual(frame({ ratio: "1:1" }, true).exact, { width: 960, height: 960 });
	assert.deepEqual(frame({ picture: { width: 1080, height: 1350 } }).exact, { width: 560, height: 704 });
	// What was asked wins over the still, and pixels over a ratio, as on our own machines.
	assert.deepEqual(frame({ ratio: "9:16", picture: square }), { name: "Portrait" });
	assert.deepEqual(frame({ width: 480, height: 480, ratio: "16:9" }).exact, { width: 640, height: 640 });
	assert.deepEqual(frame({ ratio: "1:1", orientation: "portrait" }).exact, { width: 640, height: 640 });
	assert.deepEqual(frame({ ratio: "nonsense", picture: square }).exact, { width: 640, height: 640 });
	for (const ratio of ["4:5", "3:4", "2:3", "3:2", "4:3", "21:9", "40:1"]) {
		for (const hd of [false, true]) {
			const { exact } = frame({ ratio }, hd);
			assert.ok(exact && exact.width % 16 === 0 && exact.height % 16 === 0, ratio);
			const share = (exact.width * exact.height) / (hd ? 1280 * 720 : 832 * 480);
			assert.ok(share > 0.95 && share < 1.03, `${ratio} costs what 16:9 does (${share.toFixed(2)})`);
		}
	}
	// A studio from before exact sizes reads only the name: the tall frame keeps a head the wide one cuts off.
	assert.equal(frame({ picture: square }).name, "Portrait");
});

test("scenes, talking scenes and interviews carry that frame", () => {
	const still = { images: ["upload:a"], motionPrompt: "x" };
	const talk = studioRequestFor("talking_scene", { ...still, audio: "upload:s", picture: square }).params;
	assert.deepEqual([talk.shape, talk.width, talk.height], ["portrait", 640, 640]);
	const wide = studioRequestFor("talking_scene", { ...still, audio: "upload:s", ratio: "16:9", picture: square }).params;
	assert.deepEqual([wide.shape, "width" in wide], ["landscape", false]);
	const hd = studioRequestFor("i2v", { ...still, hd: true, orientation: "square" }).params;
	assert.deepEqual([hd.size, hd.width, hd.height], ["Portrait 720p", 960, 960]);
	const people = { leftPrompt: "a", rightPrompt: "b", beats: [{ who: "left", text: "hi" }] };
	const interview = (args: object) => studioRequestFor("interview", { interview: { ...people, ...args } }).params;
	assert.deepEqual([interview({}).shape, "width" in interview({})], ["landscape", false]);
	assert.deepEqual([interview({ aspectRatio: "9:16" }).shape, "width" in interview({ aspectRatio: "9:16" })], ["portrait", false]);
	const four = interview({ aspectRatio: "4:5" });
	assert.deepEqual([four.shape, four.width, four.height], ["portrait", 560, 704]);
});

/** The studio behind our server's route: keeps what a job was started with, then refuses it. */
function spaceThatRefuses() {
	const started: Array<{ kind: string; params: Record<string, unknown> }> = [];
	const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
		if (init?.method === "PUT") return new Response(null, { status: 200 });
		if (url === "/api/compute/huggingface/studio") {
			const body = JSON.parse(String(init?.body)) as { op: string; types?: string[]; data?: [string, Record<string, unknown>] };
			if (body.op === "inputs") {
				return Response.json({ inputs: (body.types ?? []).map((_, i) => ({ name: `upload:${i}`, path: `p${i}`, uploadUrl: `https://put.test/${i}` })) });
			}
			if (body.op === "call" && body.data) {
				started.push({ kind: body.data[0], params: body.data[1] });
				return Response.json({ error: "Enough for the test." }, { status: 503 });
			}
			return Response.json({ ok: true });
		}
		if (url.startsWith("https://stills.test/")) return new Response(new Blob([url], { type: "image/png" }));
		return Response.json({});
	};
	return { started, fetchImpl };
}

test("the still's size is read from the picture itself, and a call's own shape reaches the studio", async () => {
	const real = { bitmap: globalThis.createImageBitmap, fetch: globalThis.fetch };
	globalThis.createImageBitmap = (async () => ({ ...square, close() {} })) as unknown as typeof createImageBitmap;
	const space = spaceThatRefuses();
	globalThis.fetch = space.fetchImpl as typeof fetch;
	try {
		const file = (name: string, type: string) => new File(["x"], name, { type });
		const values = { image: file("a.png", "image/png"), audio: file("s.wav", "audio/wav"), durationSec: 2 };
		await assert.rejects(runStudioJob("talking_scene", values, { fetchImpl: space.fetchImpl, workflow: {} }), /Enough/);
		assert.equal(space.started[0].kind, "talk");
		assert.deepEqual([space.started[0].params.width, space.started[0].params.height], [640, 640]);

		// The tool an AI app calls, down to the studio.
		const scene = (args: object) =>
			runToolOnMachine({} as never, "editor_animate_scene", {
				image: "https://stills.test/a.png",
				motionPrompt: "waves",
				add: false,
				__ownMachineStudio: true,
				[WORKFLOW_MACHINE_ARG]: { instance: "wf-hfspace-test" },
				...args,
			}, () => {});
		await assert.rejects(scene({ ratio: "9:16" }), /Enough/);
		await assert.rejects(scene({ orientation: "landscape" }), /Enough/);
		await assert.rejects(scene({}), /Enough/);
		assert.deepEqual(space.started.slice(1).map(({ params: p }) => [p.size, p.width, p.height]), [
			["Portrait 480p", undefined, undefined],
			["Landscape 480p", undefined, undefined],
			["Portrait 480p", 640, 640],
		]);
	} finally {
		Object.assign(globalThis, { createImageBitmap: real.bitmap, fetch: real.fetch });
	}
	// A talking scene speaks its script in the page first, which Node cannot: its branch sends the shape the same way.
	const own = read("packages/actioneditor-editor/services/mcp-editor-ops/own-machine.ts");
	const talking = own.slice(own.indexOf('kind === "talking_scene") {'), own.indexOf('report({ phase: "prepare", message: "Reading the source image…"'));
	assert.match(talking, /Object\.assign\(values, askedShape\(args\)\)/);
});

test("the studio draws those frames as they are sent, and its named ones as before", () => {
	const sent = ["1:1", "4:5", "3:4", "2:3", "3:2", "4:3", "21:9"].flatMap((ratio) => {
		const { exact } = studioClipFrame({ ratio }, false, "Landscape");
		return exact ? [[exact.width, exact.height]] : [];
	});
	assert.equal(sent.length, 7);
	const got = runStudioCode<Record<string, unknown>>(
		["EXACT_SIDE", "EXACT_PIXELS", "exact_size", "VIDEO_PIXELS", "TALK_PIXELS", "clip_size", "same_shape", "piece_seconds", "fast_size"],
		"",
		`sent = ${JSON.stringify(sent)}
print(json.dumps({
  "talk": [clip_size(w, h, TALK_PIXELS) for w, h in sent],
  "video": [clip_size(w, h) for w, h in sent],
  "none": [clip_size(None, None), clip_size("x", 3), clip_size(0, 5)],
  "tooLarge": clip_size(1920, 1920, TALK_PIXELS),
  "fast": [fast_size(*s) for s in [(832, 480), (480, 832), (1280, 720), (720, 1280), (640, 640)]],
  "first": [same_shape(*s, 1248 * 720) for s in [(832, 480), (480, 832), (640, 640)]],
  "pieces": [piece_seconds(832, 480, "5 s pieces"), piece_seconds(1280, 720, "5 s pieces"), piece_seconds(720, 1280, "5 s pieces"), piece_seconds(640, 640, "2.5 s pieces"), piece_seconds(640, 640, "5 s pieces"), piece_seconds(960, 960, "5 s pieces")],
}))`,
	);
	assert.deepEqual(got.talk, sent);
	assert.deepEqual(got.video, sent);
	assert.deepEqual(got.none, [null, null, null]);
	assert.deepEqual(got.tooLarge, [640, 640], "a talking clip's frame is held to what one GPU call can make");
	assert.deepEqual(got.fast, [[1280, 704], [704, 1280], [1280, 704], [704, 1280], [960, 960]]);
	assert.deepEqual(got.first, [[1248, 720], [720, 1248], [944, 944]]);
	assert.deepEqual(got.pieces, [5, 2.5, 2.5, 2.5, 5, 2.5]);
	const app = read("workers/zerogpu-studio/app.py");
	assert.equal(app.match(/dims=clip_size\(p\.get\("width"\), p\.get\("height"\)(, TALK_PIXELS)?\)/g)?.length, 3, "video, talk and interview read it");
});

test("a still taller than the clip loses its bottom, not the head", () => {
	const cut = runStudioCode<Record<string, unknown>>(
		["head_room"],
		`
class Pic:
    def __init__(self, size): self.size = size
    def __enter__(self): return self
    def __exit__(self, *a): pass
    def convert(self, mode): return self
    def crop(self, box): cuts.append(box); return self
    def save(self, dest): pass
cuts = []
PIL = types.ModuleType("PIL")
PIL.Image = types.SimpleNamespace(open=lambda path: Pic(sizes[path]))
PIL.ImageOps = types.SimpleNamespace(exif_transpose=lambda im: im)
sys.modules["PIL"] = PIL
OUT = "/out"
sizes = {"square": (1000, 1000), "tall": (1080, 1920), "wide": (1920, 1080)}
`,
		`kept = [head_room("square", 640, 640), head_room("wide", 832, 480), head_room("wide", 480, 832)]
new = [head_room("square", 832, 480), head_room("tall", 832, 480)]
print(json.dumps({"kept": kept, "new": [n.startswith("/out/zg/still_") for n in new], "cuts": cuts}))`,
	);
	assert.deepEqual(cut.kept, ["square", "wide", "wide"], "nothing to take off the height: the picture goes as it is");
	assert.deepEqual(cut.new, [true, true]);
	// 832 × 480 out of a square keeps rows 63 to 640: the middle would start at 211, below a head's top.
	assert.deepEqual(cut.cuts, [[0, 63, 1000, 640], [0, 194, 1080, 817]]);
});

test("a job that fails or is refused is recorded as failed, with the GPU time it took", () => {
	const names = ["Saver", "BUCKET", "_with_status", "_saved", "_failed", "api_step", "stepper", "API_JOBS", "JOBS", "VIDEOS"];
	const got = runStudioCode<Record<string, { state: string; gpu_seconds: number; ended?: string }>>(
		names,
		`
class GrError(Exception):
    def __init__(self, message):
        super().__init__(message)
        self.message = message
class Hub:
    def __init__(self, token=None): pass
    def bucket_info(self, bucket): pass
    def batch_bucket_files(self, bucket, add):
        for data, path in add:
            if path.endswith("job.json"): records[path.split("-")[-1].split("/")[0]] = json.loads(data)
records = {}
class NeedBucket(Exception): pass
HfApi = Hub
gr = types.SimpleNamespace(Error=GrError, Request=object, Warning=lambda text: None, update=lambda **k: None)
hear = lambda request: None
_sweep = lambda: None
_who = lambda request: ("ada", "t")
_files_in = lambda out: []
_file_url = lambda path: path
_api_job_ended = lambda *a: None
OUT = "/out"
def _advance(job):
    job["run"].used = 41.3
    raise GrError("The 3D model came out flat.")
`,
		`
def job(table, id, state="running"):
    saver = Saver("ada", "t", "product_mesh", id)
    saver.start([], None)
    saver.meta["state"] = state
    table[id] = {"run": types.SimpleNamespace(id=id, used=0, stop=False), "saver": saver, "last": ("Building…",), "lock": threading.Lock(), "paused": False, "t": 0}
job(API_JOBS, "api")
try:
    api_step("api")
    told = "nothing"
except GrError as err:
    told = str(err)
job(JOBS, "page")
page = stepper(1)("page", 0)
job(JOBS, "more", "done")
stepper(1)("more", 0)
JOBS["unsaved"] = {"run": types.SimpleNamespace(id="unsaved", used=0, stop=False), "saver": None, "last": ("x",), "lock": threading.Lock(), "paused": False, "t": 0}
unsaved = stepper(1)("unsaved", 0)
print(json.dumps({**records, "told": told, "page_says": page[0], "unsaved_says": unsaved[0], "left": [len(API_JOBS), len(JOBS)]}))`,
	);
	const record = ({ state, gpu_seconds, ended }: { state: string; gpu_seconds: number; ended?: string }) => [state, gpu_seconds, Boolean(ended)];
	assert.deepEqual(record(got.api), ["failed", 41.3, true]);
	assert.deepEqual(record(got.page), ["failed", 41.3, true]);
	assert.deepEqual(record(got.more), ["done", 41.3, true], "seconds that could not be added leave the finished video finished");
	// The reason is still what the caller and the page are told.
	assert.equal(got.told as unknown, "The 3D model came out flat.");
	assert.match(got.page_says as unknown as string, /came out flat/);
	assert.match(got.unsaved_says as unknown as string, /came out flat/);
	assert.deepEqual(got.left as unknown, [0, 0]);
	assert.match(read("workers/zerogpu-studio/app.py"), /"failed": say\("Failed"\)/, "Past jobs says so");
});
