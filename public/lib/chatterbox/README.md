# Chatterbox / Transformers.js v4

Vendored `@huggingface/transformers` web build (`transformers.web.js`) for the
Chatterbox ONNX voice-cloning worker. Kept separate from Kokoro’s Transformers
v3 bundle under `/lib/transformers/`.

Also vendored: ONNX Runtime Web itself (`ort.webgpu.bundle.min.mjs` + the
matching `ort-wasm-simd-threaded.asyncify.{mjs,wasm}`). The worker points
`env.backends.onnx.wasm.wasmPaths` at those two files by name, so ORT does
**not** fall back to jsDelivr at runtime and cannot guess a filename that isn't
here.

Two things about this bundle are load-bearing, and both were broken:

- `transformers.web.js` is the *unbundled* build: it imports ORT by package
  name (`onnxruntime-web/webgpu`, `onnxruntime-common`), expecting a bundler to
  resolve it. The worker loads it directly as a module worker, and a module
  worker has no import map, so those specifiers threw
  `Failed to resolve module specifier "onnxruntime-web/webgpu"` and voice
  cloning failed everywhere — including on the SaladCloud worker. Both imports
  are rewritten to the local ORT file below. `ort.webgpu.bundle.min.mjs` is what
  the package’s own `exports` map resolves `onnxruntime-web/webgpu` to, and it
  re-exports `Tensor` too, so one file covers both imports.
- The ORT JS and the ORT `.wasm` must come from the **same** ORT build.
  `@huggingface/transformers@4.2.0` pins
  `onnxruntime-web@1.26.0-dev.20260416-b7804b056c`; the `.wasm` here used to be
  copied from `/lib/transformers/` (Kokoro’s much older ORT), which would have
  failed to instantiate the moment the import above was fixed.

Refresh with (`TF_VERSION` from the app, `ORT_VERSION` from the transformers
package’s own `dependencies`, not from our `package.json`):

```bash
TF_VERSION=4.2.0
npm pack "@huggingface/transformers@$TF_VERSION"
tar -xOf "huggingface-transformers-$TF_VERSION.tgz" package/dist/transformers.web.js \
  > public/lib/chatterbox/transformers.web.js

ORT_VERSION=$(tar -xOf "huggingface-transformers-$TF_VERSION.tgz" package/package.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).dependencies["onnxruntime-web"]))')
npm pack "onnxruntime-web@$ORT_VERSION"
tar -xOf "onnxruntime-web-$ORT_VERSION.tgz" package/dist/ort.webgpu.bundle.min.mjs \
  > public/lib/chatterbox/ort.webgpu.bundle.min.mjs
for f in ort-wasm-simd-threaded.asyncify.mjs ort-wasm-simd-threaded.asyncify.wasm; do
  tar -xOf "onnxruntime-web-$ORT_VERSION.tgz" "package/dist/$f" > "public/lib/chatterbox/$f"
done

# Re-apply the rewrite, or the worker cannot load the file at all.
perl -pi -e 's{"onnxruntime-web/webgpu"}{"./ort.webgpu.bundle.min.mjs"}; s{"onnxruntime-common"}{"./ort.webgpu.bundle.min.mjs"}' \
  public/lib/chatterbox/transformers.web.js
```

`test/chatterbox-voice-clone.test.ts` fails if a refresh reintroduces a bare
specifier or drops the ORT file, so the rewrite cannot be silently lost.

`scripts/sync-extension-assets.mjs` re-fetches the asyncify pair on every build,
reading the version out of `ort.webgpu.bundle.min.mjs`'s own banner — so a
refresh of the bundle alone cannot leave a mismatched `.wasm` behind.

The JSEP pair (`ort-wasm-simd-threaded.jsep.*`) is deliberately **not** vendored:
the `.bundle.` build inlines that glue. It does **not** inline the asyncify
loader, which it dynamically imports when a WebGPU session starts — vendoring
jsep instead of asyncify is what made every clone fail with `no available
backend found. ERR: [webgpu] TypeError: Failed to fetch dynamically imported
module: .../ort-wasm-simd-threaded.asyncify.mjs`.

Model weights (`onnx-community/chatterbox-ONNX`, ~1.5 GB) download at runtime
and are cached by the browser / Salad HF cache proxy.
