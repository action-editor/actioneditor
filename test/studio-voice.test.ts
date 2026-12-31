/**
 * A cloned voice on the Studio Space (workers/zerogpu-studio/voice_clone.py and voice_worker.py, the API's kind
 * "voice"): the set-up, one narration, and what goes wrong, against a stand-in engine. The real one is about 3.5 GB and
 * needs the lent card, so its speech is only ever heard on the Space.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const SPACE = "workers/zerogpu-studio";
const read = (p: string) => fs.readFileSync(p, "utf8");

/** Runs a Python script with the Space's folder and an empty folder of its own; it prints "ok" when all of it held. */
function python(script: string): void {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "studio-voice-"));
	try {
		const harness = path.join(work, "harness.py");
		fs.writeFileSync(harness, script);
		const done = spawnSync("python3", ["-B", harness, path.resolve(SPACE), work], { encoding: "utf8", timeout: 120_000 });
		assert.equal(done.status, 0, `${done.stdout}\n${done.stderr}`);
		assert.match(done.stdout, /^ok$/m);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

/** The packages voice_worker.py calls, as small as they can be, in a folder like voice-libs. */
const STAND_INS = String.raw`
import importlib.util, json, os, signal, subprocess, sys, threading, time, types, wave
space, work = sys.argv[1], sys.argv[2]
LOG = os.path.join(work, "log.jsonl")
os.environ["VOICE_LOG"] = LOG

PACKAGES = {
    # Two modules the engine's packages ask for are missing here on every computer, also where Python has them.
    "missing.py": """
import sys
class Missing:
    def find_spec(self, name, path=None, target=None):
        if name in ("onnx", "pkg_resources"):
            raise ModuleNotFoundError(name)
sys.meta_path.insert(0, Missing())
""",
    "torch.py": "import missing\ndef manual_seed(n):\n    global seed\n    seed = n\n",
    # The real one asks for onnx at import, which only its converters use.
    "s3tokenizer/__init__.py": "import onnx\n",
    # The real one hides that it found no pkg_resources: it then has no watermark.
    "perth/__init__.py": "try:\n    from .marker import PerthImplicitWatermarker\nexcept ImportError:\n    PerthImplicitWatermarker = None\n",
    "perth/marker.py": """
from pkg_resources import resource_filename
WEIGHTS = resource_filename("perth", "weights")
class PerthImplicitWatermarker:
    def apply_watermark(self, sound, sample_rate):
        assert open(WEIGHTS).read() == "marks"
        return sound
""",
    "perth/weights": "marks",
    "librosa/__init__.py": """
import missing, types, wave
def load(path, sr):
    with wave.open(path) as f:
        return [0.0] * f.getnframes(), sr
def resample(sound, orig_sr, target_sr):
    return sound[: len(sound) * target_sr // orig_sr]
effects = types.SimpleNamespace(trim=lambda sound, top_db: sound)
feature = types.SimpleNamespace(melspectrogram=lambda y, sr: y)
""",
    "chatterbox/__init__.py": "",
    "chatterbox/tts.py": """
import json, os, sys, time
import torch
def note(**what):
    with open(os.environ["VOICE_LOG"], "a") as f:
        f.write(json.dumps({"pid": os.getpid(), "card": os.environ.get("CUDA_VISIBLE_DEVICES"), "offline": os.environ.get("HF_HUB_OFFLINE"), **what}) + chr(10))
note(imported=True, blender=any(os.path.isfile(os.path.join(p, "blender.py")) for p in sys.path), left=[n for n in ("onnx", "pkg_resources") if n in sys.modules])
class Samples(list):
    def reshape(self, _n):
        return self
    def tolist(self):
        return list(self)
class ChatterboxTTS:
    @classmethod
    def from_local(cls, weights, device):
        self = cls()
        self.at = {"weights": weights, "device": device, "seed": torch.seed}
        return self
    def prepare_conditionals(self, reference, exaggeration):
        self.at.update(reference=reference, voice_exaggeration=exaggeration)
    def generate(self, text, exaggeration):
        note(text=text, exaggeration=exaggeration, **self.at)
        if text == "slow":
            time.sleep(60)
        if text == "fail":
            raise RuntimeError("CUDA out of memory")
        return Samples([] if text == "mute" else [2.0] * (240 * len(text)))
""",
}

def packages(into, **instead):
    for name, text in {**PACKAGES, **instead}.items():
        path = os.path.join(into, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)
    return into

def logged():
    if not os.path.exists(LOG):
        return []
    lines = [json.loads(x) for x in open(LOG)]
    os.remove(LOG)
    return lines

# What only the Space has.
def GPU(duration):
    def lent(fn):
        fn.duration = duration
        return fn
    return lent
sys.modules["spaces"] = types.SimpleNamespace(GPU=GPU)
fetched = []
def hf_hub_download(repo_id, filename, revision, local_dir):
    fetched.append((repo_id, filename, revision))
    os.makedirs(local_dir, exist_ok=True)
    with open(os.path.join(local_dir, filename), "wb") as f:
        f.write(b"weights")
sys.modules["huggingface_hub"] = types.SimpleNamespace(hf_hub_download=hf_hub_download)

def voice_clone(name):
    spec = importlib.util.spec_from_file_location("voice_clone", os.path.join(space, "voice_clone.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.LIBS = os.path.join(work, name, "libs")
    module.WEIGHTS = os.path.join(work, name, "weights")
    return module

def raises(kind, words, fn, *args):
    try:
        fn(*args)
    except kind as err:
        assert words in str(err), err
        return
    raise SystemExit("nothing was raised: " + words)
`;

test("the engine is set up once, on the processor, and speaks each line in the recording's voice on the lent card", () => {
	python(`${STAND_INS}
V = voice_clone("one")
packages(V.LIBS)
os.environ["CUDA_VISIBLE_DEVICES"] = "GPU-of-the-call"
V.start_setup()
assert V.ready(60) is True
assert V.STATE["ready"] and V.STATE["error"] is None, V.STATE
assert [f[1] for f in fetched] == ["ve.safetensors", "t3_cfg.safetensors", "s3gen.safetensors", "tokenizer.json"], fetched
assert {(f[0], f[2]) for f in fetched} == {("ResembleAI/chatterbox", V.WEIGHTS_SHA)}, fetched
(check,) = logged()
# The set-up looks at the packages without a card, and what stood in for the missing ones is gone again.
assert check["card"] == "" and check["left"] == [] and check["blender"] is False, check
V.warm()

out = os.path.join(work, "out.wav")
job = {"texts": ["Hello there.", "And again!"], "reference": "heard.wav", "exaggeration": 0.7, "seed": 41, "out": out}
answer, took = V.gpu_speak(job, 60)
assert "error" not in answer and took < 60, answer
_, first, second = logged()
assert first["card"] == "GPU-of-the-call" and first["offline"] == "1", first
assert first["pid"] == second["pid"] != os.getpid(), "the engine speaks in one process of its own"
for line, text in ((first, "Hello there."), (second, "And again!")):
    assert line["text"] == text and line["device"] == "cuda" and line["weights"] == V.WEIGHTS and line["seed"] == 41, line
    assert line["reference"] == "heard.wav" and line["exaggeration"] == line["voice_exaggeration"] == 0.7, line
with wave.open(out) as f:
    assert (f.getnchannels(), f.getsampwidth(), f.getframerate()) == (1, 2, 24000)
    sound = memoryview(f.readframes(f.getnframes())).cast("h")
# 12 and 10 characters of 240 samples, with 0.12 s of silence between them; too loud a sound is held at its limit.
assert len(sound) == 240 * 22 + 2880, len(sound)
assert set(sound[:2880]) == {32767} and set(sound[2880:5760]) == {0} and set(sound[5760:]) == {32767}
assert answer["seconds"] == round(len(sound) / 24000, 2) and answer["parts"] == 2, answer

# How long the card is asked for: never under 20 seconds, never over the Space's longest call.
assert [V.gpu_speak.duration(job, s) for s in (5, 90.4, 900)] == [20, 90, 240]
print("ok")
`);
});

test("what goes wrong comes back in words, and no sound leaves without the watermark", () => {
	python(`${STAND_INS}
V = voice_clone("one")
packages(V.LIBS)
out = os.path.join(work, "out.wav")
def says(text, timeout_s=60, engine=V):
    return engine._ask({"texts": [text], "reference": "heard.wav", "exaggeration": 0.5, "seed": 1, "out": out, "weights": V.WEIGHTS, "device": "cuda"}, timeout_s)
assert says("fail") == {"error": "RuntimeError: CUDA out of memory"}
assert says("mute") == {"error": "RuntimeError: the engine made no sound"}
logged()
t = time.time()
assert says("slow", 3) == {"error": "it was not done after 3 seconds"}
assert time.time() - t < 30

# perth without its weights' finder offers no watermark, and says nothing.
bare = voice_clone("bare")
packages(bare.LIBS, **{"perth/__init__.py": "PerthImplicitWatermarker = None\\n"})
assert says("Hello.", engine=bare) == {"error": "RuntimeError: the watermark could not be loaded"}
assert not os.path.exists(out)
bare._setup()
# Why is for the Space's log. A person is told when it may work.
assert bare.STATE["error"] == "RuntimeError: RuntimeError: the watermark could not be loaded"
raises(RuntimeError, "The voice engine could not be set up on this Space. Try again in about ten minutes.", bare.ready, 1)

# Where Python does have the two modules, they are used as they are, and stay.
own = voice_clone("own")
packages(own.LIBS, **{"missing.py": "", "onnx.py": "", "perth/weights": "not these", "perth/own": "marks",
    "pkg_resources.py": "import os, sys\\ndef resource_filename(package, name):\\n    return os.path.join(os.path.dirname(sys.modules[package].__file__), 'own')\\n"})
logged()
assert own._ask({"check": True}, 60, card=False) == {"ok": True}
assert [x["left"] for x in logged()] == [["onnx", "pkg_resources"]]

# A helper that cannot even start answers too.
gone = voice_clone("gone")
gone.WORKER = os.path.join(work, "nowhere.py")
assert "nowhere.py" in gone._ask({"check": True}, 30)["error"]
assert gone.ready(0.01) is False
print("ok")
`);
});

test("a set-up that failed is tried again by a job that comes ten minutes later, and by one of them", () => {
	python(`${STAND_INS}
V = voice_clone("one")
tries = []
def install():
    tries.append(1)
    if len(tries) == 1:
        raise RuntimeError("its libraries could not be installed: ERROR: the package index is away")
    packages(V.LIBS)
V._install = install
V.start_setup()
for _ in range(2):
    raises(RuntimeError, "Try again in about ten minutes.", V.ready, 60)
assert len(tries) == 1 and "the package index is away" in V.STATE["error"], V.STATE
V._ENDED[0] -= V.RETRY_S
# Each looks at a slow clock, so that all three look at once.
V.time = types.SimpleNamespace(time=lambda: time.sleep(0.05) or time.time())
got = []
jobs = [threading.Thread(target=lambda: got.append(V.ready(60))) for _ in range(3)]
for j in jobs:
    j.start()
for j in jobs:
    j.join()
assert got == [True] * 3 and len(tries) == 2, (got, tries)
assert V.STATE["ready"] and V.STATE["error"] is None, V.STATE
# Ready is ready, however long ago.
V._ENDED[0] -= V.RETRY_S
assert V.ready(0) is True and len(tries) == 2
print("ok")
`);
});

test("its libraries go into a folder of their own, whole or not at all", () => {
	python(`${STAND_INS}
V = voice_clone("one")
asked = []
def pip(code, words=""):
    def run(command, **options):
        asked.append(command)
        packages(command[command.index("--target") + 1])
        return types.SimpleNamespace(returncode=code, stdout="", stderr=words)
    return types.SimpleNamespace(run=run)
V.subprocess = pip(1, "ERROR: no such version")
raises(RuntimeError, "its libraries could not be installed: ERROR: no such version", V._install)
assert not os.path.isdir(V.LIBS), "a failed installation is not taken for a whole one"
V.subprocess = pip(0)
V._install()
assert os.path.isdir(V.LIBS) and not os.path.isdir(V.LIBS + ".part")
V._install()
assert len(asked) == 2, "installed once"
command = asked[-1]
assert command[:4] == [sys.executable, "-m", "pip", "install"], command
# Ready-made files of the versions named, and nothing they would bring along: the Space keeps its own torch.
assert "--no-deps" in command and "--only-binary=:all:" in command, command
pins = [x for x in command if "==" in x]
assert pins == list(V.PINS) and command[-len(pins):] == pins, command
names = [p.split("==")[0] for p in pins]
assert len(set(names)) == len(names) and not {"torch", "torchaudio", "gradio"} & set(names), names
print("ok")
`);
});

test("what one job may ask for", () => {
	python(`${STAND_INS}
V = voice_clone("one")
assert V.lines_of("  Hello\\n there. ") == ["Hello there."]
assert V.lines_of(["One.", None, "  ", "Two."]) == ["One.", "Two."]
raises(ValueError, "give text", V.lines_of, None)
raises(ValueError, "give text", V.lines_of, ["", " "])
assert len(V.lines_of(["x" * 100] * 12)) == 12
for much in (["x"] * 13, "x" * 301, ["x" * 300] * 5):
    raises(ValueError, "a list of up to 12, each up to 300 characters, 1200 in all", V.lines_of, much)
# A workflow's longest narration fits, whichever way the app cuts it, and in one call.
assert V.estimate_s(V.lines_of(["x" * 180, "x" * 180, "x" * 40])) * 1.3 + 75 < V.MAX_CALL_S
assert V.estimate_s(V.lines_of(["x" * 300] * 4)) * 1.3 + 75 < V.MAX_CALL_S
print("ok")
`);
});

test("the helper ends with the process the card is lent to", { skip: process.platform === "linux" ? false : "Linux only" }, () => {
	python(`${STAND_INS}
V = voice_clone("one")
packages(V.LIBS)
parent = os.fork()
if parent == 0:
    V._ask({"texts": ["slow"], "reference": "heard.wav", "exaggeration": 0.5, "seed": 1, "out": os.path.join(work, "out.wav"), "weights": V.WEIGHTS, "device": "cuda"}, 60)
    os._exit(0)
helper = None
for _ in range(300):
    lines = [json.loads(x) for x in open(LOG)] if os.path.exists(LOG) else []
    helper = next((x["pid"] for x in lines if x.get("text") == "slow"), None)
    if helper:
        break
    time.sleep(0.1)
assert helper, "the helper did not start"
os.kill(parent, signal.SIGKILL)
os.waitpid(parent, 0)
def alive(pid):
    try:
        with open("/proc/%d/stat" % pid) as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return False
for _ in range(100):
    if not alive(helper):
        break
    time.sleep(0.1)
assert not alive(helper), "the helper went on after its parent was gone"
print("ok")
`);
});

/** clone_voice and the step it is run by, cut out of app.py: the rest of that file needs ComfyUI to be imported. */
const APP_PARTS = String.raw`
import os, sys, time, types, uuid
space, work = sys.argv[1], sys.argv[2]
app = open(os.path.join(space, "app.py"), encoding="utf-8").read()
def cut(start, end):
    a = app.index(start)
    return app[a:app.index(end, a)]
class Error(Exception):
    pass
class Lines(list):
    def info(self, *a):
        self.append(a)
OUT = os.path.join(work, "output")
os.makedirs(os.path.join(OUT, "zg"))
ffmpeg = []
def run_program(command, **_options):
    ffmpeg.append(command)
    with open(command[-1], "wb") as f:
        f.write(b"wav")
    return types.SimpleNamespace(returncode=0)
V = types.SimpleNamespace(REFERENCE_S=(1.0, 15.0), WAITS=30, setup=[], waited=0, warmed=0, asked=[], answer={"seconds": 3.2})
def lines_of(text):
    if not text:
        raise ValueError("give text, the words to say.")
    return [text] if isinstance(text, str) else text
def ready():
    V.waited += 1
    return V.setup.pop(0) if V.setup else True
def warm():
    V.warmed += 1
def gpu_speak(job, reserve):
    V.asked.append((dict(job), reserve, os.path.exists(job["reference"])))
    if "error" not in V.answer:
        with open(job["out"], "wb") as f:
            f.write(b"sound")
    return dict(V.answer), 31.0
V.lines_of, V.ready, V.warm, V.gpu_speak, V.estimate_s = lines_of, ready, warm, gpu_speak, lambda lines: 40
api = {"os": os, "time": time, "uuid": uuid, "OUT": OUT, "VOICE": V, "log": Lines(), "HAS_GPU": True, "MAX_CALL_S": 240, "KEEP_WAITING_S": 1,
       "gr": types.SimpleNamespace(Error=Error), "subprocess": types.SimpleNamespace(run=run_program), "audio_seconds": lambda path: heard_s[0],
       "say": lambda text, **values: text.format(**values), "NOT_SIGNED_IN": "not signed in", "OUT_OF_MINUTES": "out of minutes", "_with_status": lambda last, status: (*last[:-1], status)}
heard_s = [9.0]
for start, end in (("class Stopped(", "def files("), ("def _advance(", "BUCKET = "), ("def _drop(", "def _scratch_input("), ("def _reference_wav(", "def _files_in(")):
    exec(compile(cut(start, end), "app.py", "exec"), api)
def job(text, reference, exaggeration=None, seed=5, budget=4):
    run = api["Run"](budget)
    return {"run": run, "gen": api["clone_voice"](text, reference, exaggeration, seed, run), "last": ()}
step = api["_advance"]
def raises(words, fn, *args):
    try:
        fn(*args)
    except Error as err:
        assert words in str(err), err
        return
    raise SystemExit("nothing was raised: " + words)
kept = lambda: sorted(os.listdir(os.path.join(OUT, "zg")))
`;

test("a voice job prepares in one request, uses the card in the next, and keeps no recording", () => {
	python(`${APP_PARTS}
j = job(["Hello.", "Again."], "/in/voice.mp3", 0.8)
# The token that says whose minutes pay is the request's: getting ready takes one of its own.
assert step(j) == "more" and j["run"].calls == 0 and not V.asked, j
assert V.waited == 1 and V.warmed == 1 and j["last"][-1] == "Getting the voice ready…", j["last"]
assert ffmpeg[-1][:5] == ["ffmpeg", "-y", "-v", "error", "-i"] and ffmpeg[-1][5:11] == ["/in/voice.mp3", "-t", "15.0", "-ac", "1", "-ar"], ffmpeg
assert step(j) == "more" and j["run"].calls == 1, j
(asked, reserve, there), = V.asked
assert asked["texts"] == ["Hello.", "Again."] and asked["exaggeration"] == 0.8 and asked["seed"] == 5 and there, asked
assert reserve == int(40 * 1.3 + 75), reserve
sound = os.path.join(OUT, "zg", j["run"].id + "_voice.wav")
assert j["last"] == (sound, "3.2 s of speech in the recording's voice. GPU used: 31 s (0.5 min) in 1 calls"), j["last"]
assert step(j) == "done"
assert kept() == [os.path.basename(sound)], "the converted recording is deleted"
os.remove(sound)

# What it says when the engine did not speak; the exaggeration is kept within its bounds.
V.answer = {"error": "RuntimeError: CUDA out of memory"}
j = job("Hello.", "/in/voice.mp3", 9)
assert step(j) == "more"
raises("The voice was not made: RuntimeError: CUDA out of memory", step, j)
assert V.asked[-1][0]["exaggeration"] == 1.5 and kept() == []

# Out of minutes: the job waits, with what it prepared, and the same call is tried again.
def refused(job, reserve):
    raise RuntimeError("You have exceeded your GPU quota")
V.gpu_speak, V.answer = refused, {"seconds": 1}
j = job("Hello.", "/in/voice.mp3")
assert step(j) == "more" and step(j) == "waiting" and len(kept()) == 1, kept()
V.gpu_speak = gpu_speak
assert step(j) == "more" and step(j) == "done" and V.asked[-1][0]["exaggeration"] == 0.5 and V.asked[-1][2]

# Refused before anything is prepared.
waited = V.waited
raises("voice: give text", job, "", "/in/voice.mp3")
raises("voice: could not convert", job, "Hello.", "/in/voice.mp3", "loud")
raises("voice: give reference", job, "Hello.", None)
heard_s[0] = 0.4
raises("voice: the recording could not be read, or is shorter than a second.", step, job("Hello.", "/in/voice.mp3"))
heard_s[0] = 9.0
stopped = job("Hello.", "/in/voice.mp3")
stopped["run"].stop = True
assert step(stopped) == "stopped" and V.waited == waited + 1
def failed():
    raise RuntimeError("The voice engine could not be set up on this Space. Try again in about ten minutes.")
V.ready = failed
raises("Try again in about ten minutes.", step, job("Hello.", "/in/voice.mp3"))
print("ok")
`);
});

test("a voice job that comes while the engine is being set up waits a request at a time, for fifteen minutes at most", () => {
	python(`${APP_PARTS}
j, V.setup = job("Hello.", "/in/voice.mp3"), [False, False]
for waited in (1, 2):
    assert step(j) == "more" and V.waited == waited and not ffmpeg and j["last"][-1] == "Getting the voice ready…", (V.waited, j["last"])
assert step(j) == "more" and V.waited == 3 and len(ffmpeg) == 1 and not V.asked
assert step(j) == "more" and len(V.asked) == 1 and step(j) == "done"
# Stopped in the middle: at once, with nothing prepared.
j, V.setup = job("Hello.", "/in/voice.mp3"), [False] * 5
assert step(j) == "more"
j["run"].stop = True
assert step(j) == "stopped" and V.waited == 4 and len(ffmpeg) == 1
j, V.setup = job("Hello.", "/in/voice.mp3"), [False] * 50
assert [step(j) for _ in range(30)] == ["more"] * 30
raises("The voice engine is still being set up on this Space. Try again in a few minutes.", step, j)
assert len(ffmpeg) == 1 and len(V.asked) == 1
print("ok")
`);
	const number = (file: string, name: string) => Number(new RegExp(`^(?:const )?${name} = (\\d+)`, "m").exec(read(file))?.[1]);
	const [waits, share, steps] = [number(`${SPACE}/voice_clone.py`, "WAITS"), number(`${SPACE}/voice_clone.py`, "WAIT_S"), number("packages/actioneditor-editor/services/hf-studio-runner.ts", "MAX_STEPS")];
	assert.deepEqual([waits, waits * share], [30, 15 * 60]);
	assert.ok(waits + 8 <= steps, "the app asks often enough to wait that long, and to go on with another account after it");
});

test("voice is an API kind that needs a card, and is set up beside the models", () => {
	const app = read(`${SPACE}/app.py`);
	assert.match(app, /if kind == "voice":\s*return clone_voice\(p\.get\("text"\), _fetch_for\(run, p\.get\("reference"\), "audio"\), p\.get\("exaggeration"\), seed, run\)/);
	assert.doesNotMatch(/CPU_KINDS = \{[^}]*\}/.exec(app)?.[0] ?? "voice", /voice/);
	// Before the models' own download, which takes minutes, and only where a card can run it.
	assert.match(app, /if HAS_GPU:\n {4}VOICE\.start_setup\(\)\n {4}BOOT\["voice"\] = VOICE\.STATE\nsetup\(\)/);
	assert.match(app, /kind: One of image, edit, video, talk, interview, upscale, room, object_bake, product_mesh, voice\./);
	assert.match(app, /\| `voice` \| `text` [^\n]*Use only a voice whose owner said yes\./);
	// `spaces` comes before torch in every file that names it.
	assert.match(read(`${SPACE}/voice_clone.py`), /"""\n\nimport spaces /);
});
