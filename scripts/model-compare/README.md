# Model comparison

Runs the app's own Director, clip and social prompts on local language models, one after another, in a real Chrome tab. The models are loaded by the app's own wllama backend and worker. The editor is a simulation and nothing is posted or saved to an account.

## Run it

```bash
node scripts/model-compare/server.mjs
```

Open the address it prints in Chrome and leave the tab open. Models download from Hugging Face into that page's own storage, about 23 GB for all six. A full run takes hours: a small model needs about an hour on an M2 Pro, a 9B model several. On a laptop, plug it in: below 30% charge the run waits. It also waits when macOS reports that memory is critically short, or when less than 5 GB of disk is free, and a model is downloaded only when 8 GB would be left; when space is short, a finished model's file is deleted from the page's storage.

Try one model from a link to its `.gguf` file:

```bash
node scripts/model-compare/server.mjs --url https://huggingface.co/OWNER/REPO/resolve/main/FILE.gguf
```

## Choose what runs

`.tmp/model-compare/plan.json` is read again before every test, so it can be changed while the page is open.

| Field | What it does |
|---|---|
| `models` | Ids from `models.mjs`, in the order to run them |
| `suites` | Any of `speed`, `director`, `intent`, `storyboard`, `clips`, `social`, `hindi`, or `own`: the app's quality test of a person's own model (`lib/browser-ai/own-model-test.ts`), one language a case |
| | `steps` (left out unless named): requests of several steps, where an early step moves what the later ones name |
| | `next` (left out unless named): the right first step of a request is given, and the model says what is left: one question a case, where a whole request takes four |
| | `language` (left out unless named): posts from talks in other languages, with no language set |
| | `reuse` (left out unless named) times one turn with the tool list moved to the front of the prompt |
| | `try` (left out unless named): the questions in `tries`, as they are, to find words that every model reads rightly |
| `tries` | Those questions, by name: `{ "short-list": { "systemPrompt": "…", "prompt": "…", "schema": {}, "maxTokens": 100 } }` |
| `repeats` | How often each test runs |
| `only` | Test ids to run alone; empty runs all |
| `rounds` | First the most telling tests on every model, then the rest |
| `firstRoundOnly` | Ids of models that skip the second round |
| `load` | Runtime settings to try, put over the app's own (`n_batch`, 512 at most, is the size of one piece of reading; `n_ubatch` is ignored by wllama 3.4.1) |
| `loads` | The same for one model: `{ "granite-4.2-8b": { "n_batch": 128 } }` |
| `engine` | Another build of `wllama.wasm` to run, as a path in this repository |
| `leastCharge` | On battery the run waits below this charge; 30 unless set, 101 for only while plugged in |
| `keepPrompts` | Save each full prompt with its answer |
| `paused` | Stop after the current test and free the memory |

A test that has a result is not run again: a reload goes on where it stopped. Delete its line in `.tmp/model-compare/results.jsonl` to repeat it, or start the server with `--results after-the-change.jsonl` to keep a second set of answers beside the first. `report.ts` takes the same words.

## When the engine breaks

wllama 3.4.1 keeps the prompts it was asked in its own memory, which holds 4,096 MB at most. When that was full, every question failed with "Invalid magic number", which is how this version reports any error inside the engine: with Qwen 3.5 4B after 17 questions, on 2026-12-27. The app's worker (`public/wllama/llm-worker.js`) now loads the model again before that. When the engine broke anyway, or stands still, the page (`lib/llm/backends/wllama-backend.ts`) starts a new worker and asks once more. Each time is saved with its question (`reloads`) and left out of the time the answer took. Every answer is saved with the size of the memory after it (`heapMb`).

The engine also stops itself when the graphics chip needs more than 30 seconds for one piece of reading: the page then sees only "(ABORT)". With pieces of 512 tokens that was any computer that reads fewer than 17 tokens a second. The app asks for 128, which cost 3 to 7% of the reading speed here; `load` with an `n_batch` of 512 brings the old size back.

If a question breaks the engine twice, that is saved as a `breakdown` with the last lines the engine wrote, and the test runs once more on a new engine.

## Read the results

```bash
pnpm exec tsx scripts/model-compare/report.ts
```

`misses`, `cases`, `copy`, `clips` and `replies` show the detail; the top of `report.ts` lists them. Every saved answer is scored again with the current rules, so a fix to the scoring needs no new run.

## Check the scoring

```bash
pnpm exec tsx scripts/model-compare/self-check.ts
```

The right answer to every case must pass, doing nothing must fail, and an edit nobody asked for must fail. Run it after changing a case.

## Files

- `models.mjs`: the models and their links.
- `page/cases-*.ts`: the requests, talks and posts, and how each is scored.
- `page/editor-sim.ts`: the simulated editor, which answers like the real tools.
- `page/engine.ts`: loads a model and records every question and answer.
