/**
 * browser-model-base.test.ts — The browser has to find the weights too.
 *
 * The Salad worker got a mirror fallback; app users did not. Both generative tracks
 * resolved to same-origin `/models/browser-*`, the app vendors no weights there (only
 * a README and a manifest), and nothing else was ever tried — so `resolvePackKind`
 * missed, the panels reported "not configured", and image-to-video and talking
 * portraits silently degraded to geometric warp and a mouth-kit preview for every
 * real browser. Production confirmed it: neither PUBLIC_*_MODEL_BASE is set.
 *
 * These tests pin the resolution order, because both ends of it matter — a
 * self-hoster who does vendor weights must keep winning, and a deployment that
 * vendors nothing must reach the bucket without configuring anything.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  modelBaseCandidates,
  resolveModelBase,
  resetResolvedModelBases,
} from "../packages/actioneditor-editor/services/browser-ai/model-bases";

const SUPABASE = "https://ref.supabase.co";

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetResolvedModelBases();
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetResolvedModelBases();
  }
}

test("with nothing configured, the mirror is a candidate", () => {
  withEnv(
    {
      PUBLIC_SUPABASE_URL: SUPABASE,
      PUBLIC_TALKING_PORTRAIT_MODEL_BASE: undefined,
    },
    () => {
      for (const pack of ["browser-talking-portrait"] as const) {
        const bases = modelBaseCandidates(pack);
        assert.equal(bases.length, 2, `${pack} should offer origin and mirror`);
        // Same-origin first: it is the faster hop when weights are vendored there,
        // and an immediate 404 when they are not.
        assert.equal(bases[0], `/models/${pack}`);
        // The key layout has to match what mirror-models.mjs uploads, or the pack
        // resolves to a URL that will never exist.
        assert.equal(
          bases[1],
          `${SUPABASE}/storage/v1/object/public/models/_packs/${pack}`,
        );
      }
    },
  );
});

test("an explicit model base suppresses the fallbacks", () => {
  // A private CDN is an intentional choice; quietly resolving past a misconfigured
  // one would hide the mistake instead of surfacing it.
  withEnv(
    {
      PUBLIC_SUPABASE_URL: SUPABASE,
      PUBLIC_TALKING_PORTRAIT_MODEL_BASE: "https://cdn.example.com/tp/",
    },
    () => {
      assert.deepEqual(modelBaseCandidates("browser-talking-portrait"), [
        "https://cdn.example.com/tp",
      ]);
    },
  );
});

test("without a Supabase URL the old same-origin behaviour is unchanged", () => {
  withEnv(
    {
      PUBLIC_SUPABASE_URL: undefined,
      PUBLIC_TALKING_PORTRAIT_MODEL_BASE: undefined,
    },
    () => {
      assert.deepEqual(modelBaseCandidates("browser-talking-portrait"), [
        "/models/browser-talking-portrait",
      ]);
    },
  );
});

test("resolution picks the first usable base and remembers it", async () => {
  process.env.PUBLIC_SUPABASE_URL = SUPABASE;
  delete process.env.PUBLIC_TALKING_PORTRAIT_MODEL_BASE;
  resetResolvedModelBases();
  try {
    const asked: string[] = [];
    const onlyMirror = async (base: string) => {
      asked.push(base);
      return base.includes("supabase.co");
    };

    const first = await resolveModelBase("browser-talking-portrait", onlyMirror);
    assert.match(first, /supabase\.co/);
    assert.equal(asked.length, 2, "same-origin was tried before the mirror");

    // Memoised, so generate() does not re-probe what probe() just established.
    const second = await resolveModelBase("browser-talking-portrait", onlyMirror);
    assert.equal(second, first);
    assert.equal(asked.length, 2, "no second round of probes");
  } finally {
    resetResolvedModelBases();
  }
});

test("a self-hosted origin still wins over the mirror", async () => {
  process.env.PUBLIC_SUPABASE_URL = SUPABASE;
  delete process.env.PUBLIC_TALKING_PORTRAIT_MODEL_BASE;
  resetResolvedModelBases();
  try {
    const asked: string[] = [];
    const base = await resolveModelBase(
      "browser-talking-portrait",
      async (candidate) => {
        asked.push(candidate);
        return true; // vendored weights: the first candidate satisfies the probe
      },
    );
    assert.equal(base, "/models/browser-talking-portrait");
    assert.equal(asked.length, 1, "the mirror is not even probed");
  } finally {
    resetResolvedModelBases();
  }
});

test("nothing usable is not cached, and reports the mirror", async () => {
  process.env.PUBLIC_SUPABASE_URL = SUPABASE;
  delete process.env.PUBLIC_TALKING_PORTRAIT_MODEL_BASE;
  resetResolvedModelBases();
  try {
    let calls = 0;
    const never = async () => {
      calls += 1;
      return false;
    };
    // The last candidate, so the caller's "missing files" list names the mirror
    // rather than an origin that was never going to hold weights.
    const base = await resolveModelBase("browser-talking-portrait", never);
    assert.match(base, /supabase\.co/);

    // A negative result must not be cached: the mirror is populated by a workflow
    // that may well run after the page was loaded.
    await resolveModelBase("browser-talking-portrait", never);
    assert.equal(calls, 4, "both candidates re-probed on the second call");
  } finally {
    resetResolvedModelBases();
  }
});

test("a probe that throws is treated as a miss, not an error", async () => {
  // probeAllModels does network I/O; an offline origin must not abort resolution
  // before the mirror is tried.
  process.env.PUBLIC_SUPABASE_URL = SUPABASE;
  delete process.env.PUBLIC_TALKING_PORTRAIT_MODEL_BASE;
  resetResolvedModelBases();
  try {
    const base = await resolveModelBase("browser-talking-portrait", async (candidate) => {
      if (!candidate.includes("supabase.co")) throw new Error("network down");
      return true;
    });
    assert.match(base, /supabase\.co/);
  } finally {
    resetResolvedModelBases();
  }
});

test("client env reads are static so Next.js inlines them", async () => {
  // The Node tests above still pass with process.env[name] — that is a real object
  // in tsx. The browser bundle is not: the build only replaces the literal identifier
  // process.env.PUBLIC_*, so a dynamic lookup never sees the Supabase URL and
  // the talking-portrait panel reports "Neural models unavailable" even when
  // the pack is sitting in the public models bucket.
  const src = await readFile(
    new URL("../packages/actioneditor-editor/services/browser-ai/model-bases.ts", import.meta.url),
    "utf8",
  );
  assert.ok(
    !/process\.env\[/.test(src),
    "dynamic process.env[name] is invisible to Next.js client inlining",
  );
  assert.match(src, /process\.env\.PUBLIC_SUPABASE_URL/);
  assert.doesNotMatch(src, /PUBLIC_I2V_MODEL_BASE|browser-i2v/);
  assert.match(src, /process\.env\.PUBLIC_TALKING_PORTRAIT_MODEL_BASE/);
});

test("the mirror publishes the flat packs the browser asks for", async () => {
  // The worker reads either layout via the manifest; the browser can only read flat
  // filenames. Skipping _packs was correct for the worker and is what left every app
  // user without these two features.
  const mirror = await readFile(
    new URL("../workers/ai-image-video/scripts/mirror-models.mjs", import.meta.url),
    "utf8",
  );
  assert.ok(
    !/if \(entry\.name === "_packs"\) continue;/.test(mirror),
    "_packs must be uploaded, not skipped",
  );
  assert.match(
    mirror,
    /_packs\/\$\{pack\}\/manifest\.json/,
    "each pack needs its app manifest beside the weights for SPADE size and SHA",
  );

  // The pruned wasm variant has to exist somewhere, and the image is not it.
  const fetchModels = await readFile(
    new URL("../workers/ai-image-video/scripts/fetch-models.mjs", import.meta.url),
    "utf8",
  );
  const stackPlan = await readFile(
    new URL("../workers/ai-image-video/src/stack-plan.mjs", import.meta.url),
    "utf8",
  );
  assert.match(stackPlan, /MIRROR_EXTRAS !== "1"/);
  assert.match(stackPlan, /language_model_q4\.onnx/);
  assert.match(fetchModels, /mirrorExtraModels/);
  // Walked, and never filtered by the bake tier: MIRROR_EXTRAS is how the mirror
  // workflow asks for the variants the image prunes, so a tier that dropped them
  // would empty the bucket of exactly the files a lean image depends on.
  const plan = /const plan = \[([\s\S]*?)\];/.exec(fetchModels);
  assert.ok(plan, "the bake must build its list explicitly");
  assert.match(plan![1], /\.\.\.MIRROR_EXTRAS/, "the extras must actually be walked");
  assert.ok(
    !/MIRROR_EXTRAS\.filter/.test(fetchModels),
    "the extras are an explicit request; filtering them by tier makes the mirror workflow silently incomplete",
  );

  const workflow = await readFile(
    new URL("../.github/workflows/mirror-models.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /MIRROR_EXTRAS: "1"/);

  // The project URL is not secret and is already exposed as PUBLIC_SUPABASE_URL,
  // so both spellings have to work — the alternative is a run that skips every real
  // step and still reports success, which is how the first configuration attempt went.
  const urlRefs = [...workflow.matchAll(/secrets\.SUPABASE_URL[^\n]*/g)];
  assert.ok(urlRefs.length >= 2, "both the check and the publish step read the URL");
  for (const ref of urlRefs) {
    assert.match(
      ref[0],
      /secrets\.SUPABASE_URL \|\| secrets\.PUBLIC_SUPABASE_URL/,
      "every read of the project URL must accept either secret name",
    );
  }

  // A bucket keeps the limit it was created with, and ours was created before any
  // large file existed.
  assert.match(
    mirror,
    /clearBucketLimit/,
    "an existing bucket's per-file limit must be loosened, or the first big ONNX fails mid-run",
  );
  const clear = mirror.slice(
    mirror.indexOf("async function clearBucketLimit"),
    mirror.indexOf("async function ensureBucket"),
  );
  // Only an absent limit is left alone. An earlier version also skipped a limit equal
  // to MAX_FILE_BYTES as "already sufficient", which meant the 2GB cap this script used
  // to create was never removed and a hand-cleared limit was silently restored on the
  // next run. Clearing is always a loosening: a bucket limit cannot exceed the
  // project's, so the inherited ceiling is at least as large.
  assert.match(
    clear,
    /if \(current === null\) return;/,
    "an absent limit is left alone, but any actual limit is cleared",
  );
  assert.ok(
    !/current >= MAX_FILE_BYTES/.test(clear),
    "a limit equal to the single-request ceiling must not count as sufficient",
  );
  assert.ok(
    clear.indexOf("method: \"PUT\"") > clear.indexOf("file_size_limit"),
    "the current limit must be read before anything is written",
  );

  // And the bucket must not be *created* with one either — that is where the 2GB cap
  // came from, and creating it capped just moves the bug to the next fresh project.
  const ensure = mirror.slice(
    mirror.indexOf("async function ensureBucket"),
    mirror.indexOf("async function alreadyUploaded"),
  );
  assert.match(
    ensure,
    /file_size_limit: null/,
    "a new bucket inherits the project limit rather than this script's ceiling",
  );

  // And the image build must not set it, or the prune is undone.
  const dockerfile = await readFile(
    new URL("../workers/ai-image-video/Dockerfile", import.meta.url),
    "utf8",
  );
  assert.ok(
    !/MIRROR_EXTRAS/.test(dockerfile),
    "MIRROR_EXTRAS in the Dockerfile would put the pruned variant back in the image",
  );
});

console.log("browser-model-base: all assertions passed");
