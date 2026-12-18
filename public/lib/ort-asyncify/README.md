# ORT WebGPU wasm

The wasm half of `onnxruntime-web/webgpu`, for every WebGPU track —
LivePortrait and the other WebGPU ONNX workers. Since 1.23
the old JSEP glue is folded into the Asyncify build, so this one pair serves all
of them:

- `ort-wasm-simd-threaded.asyncify.mjs`
- `ort-wasm-simd-threaded.asyncify.wasm`

Synced by `scripts/sync-extension-assets.mjs` from the installed
`onnxruntime-web`, and byte-compared against `node_modules` in
`test/salad-model-bake.test.ts`: the bundled JS calls into these exports by name,
so a stale copy fails session init with something like
`A.getValue is not a function`.

Callers must point ORT here explicitly (`ortWebGpuWasmPrefix` /
`configureOrtAsyncify` in `packages/openreel-ui/services/browser-ai/ort-asyncify.ts`).
Left to itself ORT resolves these filenames relative to the importing chunk, which
in a bundled worker resolves nowhere and ends in a jsDelivr fetch that fails with
`Invalid URL`.

Distinct from `/lib/transformers/`, which holds the older JSEP pair pinned to the
ORT that Transformers.js embeds. Don't mix them.
