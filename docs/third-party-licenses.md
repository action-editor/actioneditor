# Third-party software inventory

Inventory of software, model weights, and media this repo distributes, installs, or tells a browser to download. Read on 20 November 2026, with the removals and the MIT section below added on 21 November 2026, from the lockfiles, Dockerfiles, install scripts, model catalogs, vendored files, and the upstream license metadata those pins point at (GitHub, npm, PyPI, Hugging Face, Wikimedia Commons). It is a list of what is included and which license each source publishes. It is not a legal opinion.

Our own application source is MIT under the root `LICENSE` (added 22 November 2026; copyright John Cook). The notices for what it includes are generated into `THIRD-PARTY-LICENSES.txt`, served at `/licenses` in the web and desktop apps; `third-party/policy.json` and `third-party/assets.json` drive the CI check described in `CONTRIBUTING.md`. Files copied from `contentrewardsai/ExtensibleContentExtension` at commit `03292705b91d7ae9984f274a28f11cc503775ac8` (`scripts/sync-extension-assets.mjs`) are our extension tree, except where that copy is itself a third-party blob (the FFmpeg wasm below).

A package is named with the version that is pinned or, where the tree is installed, the version in `node_modules`. Unpinned `git clone --depth 1` and unpinned `pip install` are whatever upstream HEAD or PyPI serves on the day a box installs them; for those, the license given is the one the current release publishes. A Hugging Face license is the tag on the model card unless a row says the text was read. Anything not read is marked.

## Upstream source copied into this repository

Found on 22 November 2026 by walking the tree rather than the lockfile. These are not npm dependencies, so `pnpm licenses list` cannot see them.

| Item | Upstream and terms | Where it is | Status |
| --- | --- | --- | --- |
| OpenReel video editor (`@actioneditor/core`, `@actioneditor/ui`) | `github.com/Augani/openreel-video`, MIT, "Copyright (c) 2024-2026 Augustus Otu and Contributors"; upstream has the same `packages/core` and `packages/ui` layout and package names | `packages/actioneditor-core`, `packages/actioneditor-editor`, `packages/actioneditor-ui`; bundled into the app | Upstream `LICENSE` added to each of the three directories on 22 November 2026, and `"license": "MIT"` set in both package manifests. The upstream commit the copy came from is not recorded (history was squashed on 20 November 2026). The notice must also travel with the built app, for example on a public notices page |
| Radix Colors 3.0.0 (`@radix-ui/colors`) and the font metric faces of Radix Themes 3.3.0 (`@radix-ui/themes`) | MIT, "Copyright (c) 2021 Radix" and "Copyright (c) 2023 WorkOS" | `app/theme/colors.css` (eleven colour scales, unchanged), the `@font-face` rules at the end of `app/theme/tokens.css` | Added 30 November 2026. The notices are in the two file headers |

Brand logos removed on 22 November 2026: the Claude, ChatGPT and Gemini connector setup screenshots (`public/mcp-connectors/`) and the HighLevel wordmark (`public/ghl-wordmark.svg`) were trademarks outside any license. The connector panel now shows the written setup steps only, and the affiliate panel names HighLevel in text.

Updated 4 December 2026: **RIFE** (Practical-RIFE `rife49.pth` through `Fannovel16/ComfyUI-Frame-Interpolation`; MIT code and weights) is removed from every machine, because it is trained on Vimeo-90K, a set of scraped Vimeo clips published with no licence (later versions add Adobe240fps and ATD-12K, built from animated films). The Street Interview no longer interpolates frames: every clip and the join stay at Wan's 16 fps. `install-rife.sh` and `rife-interpolate.py` are deleted, a box that had the node deletes it at boot (`comfy-install.mjs removeRifeNode`), the desktop's Interview row fetches only the ambient beds, and RIFE is on the restricted list and in the AWS image's `FORBIDDEN_FILES`. No common alternative passes: FILM and EMA-VFI train on Vimeo-90K too, AMT's code is non-commercial, X4K1000FPS is research-only, and GMFSS states no training data.

Updated 3 December 2026 (later): two more models fail the rule that training data must allow commercial use, and are gone from every machine. **The body-pose pair** (YOLOX-m HumanArt and RTMPose-m body7, OpenMMLab; Apache-2.0 weights, research-only training sets) was already left out of the AWS image; now no image bakes it (`bake-pose-models.sh`, `src/pose-models.mjs` and `src/open-models.mjs` are deleted, every image writes `/opt/ec/open-models-only`), and posture is read from box shapes. **U²-Net** (`u2net.onnx`; Apache-2.0 code and weights, trained on DUTS, which its authors never licensed for commercial use) is replaced: people are cut out with MediaPipe's multiclass selfie segmenter (`selfie_multiclass_256x256.tflite`, Apache-2.0, Google's own data) through `ai-edge-litert` 2.4.0 (Apache-2.0) in `/opt/face-venv` (`scripts/subject-matte.py`), and a product or a cut-out character is keyed off a plain backdrop with no model (`trellis_v1.backdrop_mask`); a product photo with a busy background is first redrawn on a plain backdrop by FLUX.2 klein 4B. `u2net` is on the restricted list and in the AMI's forbidden files.

Updated 3 December 2026: MuseTalk 1.5 is removed everywhere, because its NOTICE says the model was trained on HDTF, which is not cleared for commercial use. Every speaking scene (talking scenes, avatar hops, Street Interview lines, the AWS GPU panel's talking jobs) now runs on Wan 2.2 S2V 14B (Apache-2.0, `Comfy-Org` repack), motion and lip-sync in one audio-conditioned pass. MuseTalk is on `third-party/restricted-models.json` (`^TMElyralab/MuseTalk/`) and in the AWS image's `FORBIDDEN_FILES`. Its companions went with it: `sd-vae-ft-mse`, `whisper-tiny`, and the MediaPipe face landmarker and multiclass selfie segmenter the boxes fetched only for MuseTalk's crop and mask; the box face models are now YuNet, AuraFace and CLIP. `face-box.py` runs in its own `/opt/face-venv` (`install-face-venv.sh`).

Updated 24 November 2026: the Wan VAE now comes from `Comfy-Org/Wan_2.2_ComfyUI_Repackaged` and the I2V/T2V text encoder from `Wan-AI/Wan2.2-I2V-A14B` (both Apache-2.0) in place of `Kijai/WanVideo_comfy` (no tag); the tensors the model runs on are the same bit for bit. The CLIP vision file is no longer fetched or loaded (the Wan 2.2 A14B experts have no image cross-attention). The flux2 VAE row retires the copy from `Comfy-Org/flux2-dev` that older boxes still held, and `flux2-dev` is on the restricted list. The draft-quality LightX2V LoRAs come from lightx2v's own Apache-2.0 release (`lightx2v/Wan2.2-Distill-Loras`, 1022 build); nothing is fetched from `Kijai/WanVideo_comfy` any more.

Updated 22 November 2026: the browser FFmpeg wasm is now an LGPL build (`scripts/ffmpeg-wasm-lgpl`, no x264 or x265; since 24 November also no OpenH264, so it has no H.264 encoder at all) in place of the GPL `@ffmpeg/core` 0.12.6; photo-to-3D moved from TRELLIS.2 + DINOv3 to TRELLIS v1 (MIT) + DINOv2 (Apache-2.0); lip-sync moved from LatentSync to MuseTalk 1.5 (itself removed 3 December 2026, above); restricted models are listed in `third-party/restricted-models.json`, kept out of the mirror and the model proxy, and removed from the bucket by the Audit model bucket workflow. NudeNet is replaced by Marqo `nsfw-image-detection-384` (Apache-2.0, ICIJ's ONNX conversion); MiniSBD is gone (argostranslate 1.10.0 with spaCy's rule-based sentencizer, no CC BY-SA model). The `mlc-ai` Qwen3.5 4B and 9B MLC builds are recorded as Apache-2.0 conversions of Qwen's originals in `third-party/assets.json` (the cards still carry no tag; building the MLC files from Qwen's originals remains the cleaner option).

## Items that restrict commercial use, sharing, or relicensing

The short list. Each has a full entry in the next section, which also covers the weaker conditions left out of this table (LGPL, MPL-2.0, attribution-only Creative Commons, NVIDIA's CUDA terms, font licenses).

| Item | Terms | Where it is |
| --- | --- | --- |
| Ubuntu `ffmpeg`, ComfyUI, VideoHelperSuite, Blender, comfy-aimdo, aria2 | GPL-2.0 or GPL-3.0 | worker images and first boot |
| Cisco's OpenH264 binary | BSD-2-Clause, plus Cisco's MPEG LA H.264 patent licence, which covers only personal, non-commercial use; others may need their own licence from MPEG LA (Via LA) | downloaded by the desktop app on Linux and Windows "N" only (not shipped) |

## If the whole project were released under MIT

What would stand in the way of publishing this repository, the app it builds, the worker images and the model mirror as one MIT-licensed project, as of 21 November 2026. Removed on 20 and 21 November for this reason and no longer listed: OmniSVG, NLLB-200, the FLUX [dev] VAE row, Hunyuan3D, HunyuanVideo 1.5, SDXL, SD-Turbo with `web-txt2img`, Gemma 3, Llama 3.2 and GSAP. On 22 November the three share-alike ambient loops (`ambient-water`, `ambient-rain`, `ambient-street`) were replaced with CC0 recordings, and the CC BY `ambient-waves` with a public-domain one. The repository's own `LICENSE` (MIT) was added on 22 November 2026. This is a reading of the published licenses, not a legal opinion.

### Not compatible: inside something we distribute

These are in the repository, the app bundle, an image we publish, or the bucket we serve. An MIT notice on the project cannot cover them, and each one's own terms bind us as the distributor.

| Item | Terms | Where we distribute it | What MIT release needs |
| --- | --- | --- | --- |
| Ubuntu `ffmpeg` | GPL-2.0 or later | vision image, transcribe image | an LGPL FFmpeg build, as the desktop app already ships |
| NVIDIA CUDA and cuDNN layers | NVIDIA's own terms | base of the vision and transcribe images; PyTorch cu124 wheels | nothing replaces them; the images cannot be described as MIT throughout |

### Not compatible: weights we fetch or host

| Item | Terms | Where | What MIT release needs |
| --- | --- | --- | --- |

Whether any of these, or files of the removed models, are still objects in the public model mirror bucket was not checked.

### Not in our source: programs a box installs for itself

`install-comfy.sh` downloads these on a rented box. They are not in the repository or in a published image, so our own files can be MIT. The box that runs them is running GPL or unlicensed software, and a product that depends on them cannot be described as MIT end to end.

| Item | Terms |
| --- | --- |
| ComfyUI, ComfyUI-VideoHelperSuite | GPL-3.0. Our nodes under `workers/ai-image-video/comfy/custom_nodes/` load inside ComfyUI; MIT nodes are allowed there, and the running whole is under GPL-3.0 |
| Blender 4.2.9 (Clore only) | GPL |
| comfy-aimdo | GPL-3.0 |
| aria2; apt `ffmpeg` on Lightning studios only (off) since 24 November 2026 | GPL-2.0 or later |

### Compatible when the notices are kept

- Apache-2.0, BSD, ISC, 0BSD, BlueOak, Unlicense, CC0 and MIT packages and weights: the npm closure in the appendix and most model rows. Apache-2.0 needs its `NOTICE` text carried along.
- MPL-2.0 (`mediabunny`, `lightningcss`): unmodified files, used as libraries.
- LGPL as separate or dynamically loaded binaries: desktop FFmpeg, the browser FFmpeg wasm cores, `sharp`'s libvips, WebKit in the Playwright base image.
- Attribution-only Creative Commons: TitaNet small (CC-BY-4.0), `caniuse-lite` (CC-BY-4.0). The attribution has to be published. `ambient-waves` (CC BY 3.0) was replaced with a public-domain recording on 22 November 2026; boxes on an image built before then still hold the old file.
- `jszip`, by choosing its MIT option. Liberation fonts in pdf.js, under their font exception. Google Fonts under OFL 1.1, which allows bundling and forbids selling the fonts alone.

### Not read, so not placed

Argos language packs, the three NLTK data packages, tesseract.js language data, each Google Fonts family, Electron's bundled Chromium notices, the Playwright base image's layers, and every `requirements.txt` that ComfyUI and its nodes install at boot.

## Terms that are not a plain permissive license

### AGPL-3.0

- **NudeNet `320n.onnx` (replaced 22 November 2026).** GitHub `notAI-tech/NudeNet` is AGPL-3.0 (PyPI says MIT). The nudity check now uses Marqo `nsfw-image-detection-384` (Apache-2.0) through ICIJ's ONNX conversion (`ICIJ/nsfw-image-detection-384-onnx` at `4f63fac119fb24a9d98393e57549b1427530ca52`, Apache-2.0), sha256 `50256dde…f40a`, in the vision image, Clore prefetch (`nsfw-384`), Lightning, the tab and the model mirror. The file inside ICIJ's repository is `marqo-nsfw-384.onnx` (confirmed 25 November 2026; an earlier pin said `model.onnx`, which 404s). Old `/opt/nudenet` copies may remain on boxes and in the bucket.
- **MiniSBD (removed 22 November 2026).** `minisbd` (AGPL-3.0) is no longer installed: `install-argos.sh` pins `argostranslate==1.10.0`, which does not depend on it, and sets `ARGOS_CHUNK_TYPE=SPACY`. Argos's spaCy cache is seeded with a blank multilingual pipeline, so spaCy's rule-based sentencizer (MIT) splits sentences and the CC BY-SA 3.0 model `xx_sent_ud_sm` is never downloaded.

### GPL

- **Ubuntu `ffmpeg`.** The apt package on Ubuntu 24.04 is GPL-2 or later. Debian's copyright file says the default binaries are GPL because GPL-licensed parts are compiled in, and some pieces are GPL-3 or later. That package is installed in the vision image, the transcribe image, the Comfy first-boot script, and the stream script when `INCLUDE_STREAM=1`. CI also installs it on the GitHub runner (`.github/workflows/ci.yml`); that copy is not shipped.
- **ComfyUI.** `github.com/comfyanonymous/ComfyUI` is GPL-3.0. `workers/ai-image-video/scripts/install-comfy.sh` clones it with `--depth 1` and no commit pin, on Clore first boot (`workers/ai-image-video/src/comfy-install.mjs`) and on Lightning (`workers/gpu-panel/bootstrap-gpu.sh`). It is not baked into the image. Our own nodes under `workers/ai-image-video/comfy/custom_nodes/` are loaded by it.
- **ComfyUI-VideoHelperSuite.** `github.com/Kosinkadink/ComfyUI-VideoHelperSuite` is GPL-3.0. Same installer, unpinned `--depth 1`.
- **Blender 4.2.9.** Blender is GPL and is not offered under another license. `install-comfy.sh` downloads `blender-4.2.9-linux-x64.tar.xz` when `INSTALL_COMFY_RIG=1`. Clore first boot defaults that flag to 1 (`comfy-install.mjs`). Lightning sets it to 0, so the studio does not install Blender. The Docker build passes `INSTALL_COMFY_RIG=1` as a build arg and does not run the installer, so the flag that matters is the one at first boot.
- **plyfile, PyMeshLab, easydict (removed 22 November 2026).** No longer installed: the TRELLIS v1 path needs none of them.
- **comfy-aimdo.** `github.com/Comfy-Org/comfy-aimdo`'s `LICENSE` opens with "licensed under the GNU General Public License v3.0" and a note that the author may offer other licenses later. PyPI has no license field. `install-comfy.sh` installs `comfy-aimdo>=0.5.5` and lets the install fail.
- **aria2.** GPL-2.0 (`github.com/aria2/aria2`). The Comfy installer adds the apt package for weight downloads.
- **Liberation fonts inside pdf.js.** `public/pdfjs-dist/standard_fonts/LICENSE_LIBERATION` is GPL-2.0 with the Liberation font exception (a document that merely embeds the font is not made GPL by that fact). `pdfjs-dist` itself is Apache-2.0. The Foxit fonts beside them (`LICENSE_FOXIT`) are a BSD-style license with a no-endorsement clause. The CMap file `public/pdfjs-dist/cmaps/LICENSE` is Adobe's BSD-style redistribution terms.

### LGPL

- **Browser FFmpeg (since 22 November 2026).** `public/lib/ffmpeg/ffmpeg-core.wasm`, `public/lib/ffmpeg-core/st/`, and `public/lib/ffmpeg-core/mt/` are FFmpeg n5.1.4 built by `scripts/ffmpeg-wasm-lgpl` (ffmpeg.wasm v0.12.10 build scripts, emsdk 3.1.40) without `--enable-gpl` or `--enable-nonfree`. They replace the GPL `@ffmpeg/core` 0.12.6 files (x264, x265), which `scripts/sync-extension-assets.mjs` no longer downloads. Linked in: FFmpeg, LAME and FriBidi (LGPL-2.1+); libvpx, Ogg, Vorbis, Theora, Opus, libwebp (BSD-3-Clause); zlib; FreeType (FTL); HarfBuzz (MIT); libass (ISC); zimg (WTFPL); SDL2 (Zlib). The cores are separate files the page loads and the recipe is in the repository, which is what LGPL-2.1 asks of a static link. Notices are in `third-party/licenses/vendored/ffmpeg-wasm-lgpl/`. Since 24 November 2026 the cores have no H.264 encoder: OpenH264 compiled from source carries no patent licence (Cisco's coverage is only for binaries Cisco distributes), so H.264 in a browser comes from the browser's own encoder (WebCodecs), whose maker holds the licence. A browser without one gets VP8 WebM (VP9 crashes ffmpeg.wasm past about a second of video, in every build), or an error where MP4 is required; `verify.sh` fails a core with any H.264 encoder. The desktop app encodes H.264 with the computer's FFmpeg (VideoToolbox on a Mac).
- **Desktop FFmpeg.** macOS compiles FFmpeg 8.1.3 from `ffmpeg.org` with neither `--enable-gpl` nor `--enable-nonfree` (`scripts/desktop/build-native.mjs`). Since 24 November 2026 Windows and Linux ship our own FFmpeg 8.1.3 build in place of BtbN's (`scripts/desktop/ffmpeg-lgpl`, archives in `desktop/vendor/ffmpeg/`): same LGPL-only flags, TLS from OpenSSL 3.5 (Apache-2.0, so the Linux build is LGPL-3.0-or-later) or Windows' Schannel (Windows build LGPL-2.1-or-later), Media Foundation on Windows, and no H.264 encoder of its own. BtbN's builds had OpenH264 compiled in, which carries no patent licence. Our libopenh264 is linked to a stand-in (`openh264-stub.c`, MIT, with Cisco's BSD-2-Clause headers) that refuses to start. Where the computer has no encoder of its own (Linux, Windows "N"), the app downloads Cisco's OpenH264 2.6.0 binary from `ciscobinary.openh264.org` (pinned by checksum) and FFmpeg loads it in the stand-in's place. That meets Cisco's conditions: a separate download onto the user's computer; a switch to turn it off and on (Help menu); and the words "OpenH264 Video Codec provided by Cisco Systems, Inc." on that switch. Cisco's full binary licence, with the MPEG LA notice, is reproduced in THIRD-PARTY-LICENSES.txt. That patent licence covers personal, non-commercial use: a business making videos for pay may need its own H.264 licence. Every installer carries FFmpeg's source beside the program (`resources/bin/ffmpeg/source/`, written by `scripts/desktop/ffmpeg-source.mjs`): the 8.1.3 release tarball, the patch applied to it and the build scripts, since this repository is private. The Linux package also carries the GPL-3.0 text (the LGPL-3.0 is a set of additions to it), the Windows package the MinGW-w64 runtime notice, and THIRD-PARTY-LICENSES.txt lists `seek-bzip` (MIT), which the app's main process bundles to unpack Cisco's download.
- **Worker FFmpeg (since 24 November 2026).** The GPU (`workers/ai-image-video`), vision and transcription images install our FFmpeg 8.1.3 from `workers/ai-image-video/vendor/ffmpeg/` (`scripts/desktop/ffmpeg-lgpl/build.sh linux-x64-server`, the same recipe as the desktop's) in place of BtbN's builds and Ubuntu's apt `ffmpeg`. LGPL-3.0-or-later, shared libraries plus `ffmpeg` and `ffprobe` under `/opt/ffmpeg`, statically linked with zlib, OpenSSL, dav1d (BSD-2-Clause), FreeType (FTL) and HarfBuzz (MIT), and NVENC through NVIDIA's MIT headers. It has no software H.264 encoder: BtbN's builds had OpenH264 compiled in and Ubuntu's has x264 (GPL), neither with an H.264 patent licence. Every H.264 encode on the workers now uses the GPU's `h264_nvenc` (`workers/ai-image-video/src/h264-encode.mjs`, and `h264_args` in the Python scripts and our Comfy nodes).
- **libvips inside sharp.** `sharp` 0.35.5 is Apache-2.0. The lockfile pins `@img/sharp-libvips-*` 1.3.4 for every platform, all `LGPL-3.0-or-later` (npm field read for linux-x64, linuxmusl-x64, and darwin-arm64). A Linux deploy installs the Linux one.
- **Playwright's browser image.** `workers/browser-editor/Dockerfile` starts from `mcr.microsoft.com/playwright:v1.61.1-noble`. That published image is Ubuntu 24.04 plus Playwright's Chromium, Firefox, and WebKit and their system libraries. Firefox is MPL-2.0. WebKit is a mix of BSD and LGPL. This inventory did not unpack the image layer. The npm install in that Dockerfile sets `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, which does not remove the browsers already in the base image.

### MPL-2.0

File-level copyleft. Changes to the MPL files themselves are shared; the rest of our code is not pulled in by that fact.

- `mediabunny` 1.43.1, `@mediabunny/aac-encoder` 1.43.1, `@mediabunny/flac-encoder` 1.43.1, `@mediabunny/mp3-encoder` 1.43.1. Direct dependencies of `packages/actioneditor-core`. `scripts/sync-pdfjs-assets.mjs` also writes an unmodified copy to `public/lib/mediabunny/mediabunny.min.mjs`.
- `lightningcss` 1.32.0 and its platform packages, pulled in through the CSS toolchain. Build tool; its output is our CSS.

### Creative Commons

- **NVIDIA NeMo TitaNet small** (CC-BY-4.0, attribution required), as the sherpa-onnx export `nemo_en_titanet_small.onnx`. The vision Dockerfile states CC-BY-4.0. The Hugging Face API returned 401 for `nvidia/speakerverification_en_titanet_small` during this pass, so the card was not re-read. The tab loads the same file through `csukuangfj/speaker-embedding-models` (`lib/source/vision/shared/speakers-models.ts`).
- **caniuse-lite** 1.0.30001750 (CC-BY-4.0), a production npm dependency of the CSS toolchain (data, not shipped as a model).
- **Wikimedia ambient loops** downloaded (or, for waves, copied from `workers/ai-image-video/assets/ambient-beds/`) by `workers/ai-image-video/scripts/fetch-comfy-weights.mjs` for the `ambient-beds` bundle, which the Clore image bakes when `INCLUDE_COMFY=1`. Licenses from the Commons file pages, read 22 November 2026:

| Row | File | License | Author on Commons |
| --- | --- | --- | --- |
| `ambient-birds` | `Birds_singing_in_garden.ogg` | Public domain | ezwa |
| `ambient-water` | `2024-07-26_Molln_(Oberösterreich)_Bachlauf_plätschert_(Krumme_Steyerling_bei_Piesslingerstraße).wav` (Ogg transcode) | CC0 | DrTrumpet, own work |
| `ambient-waves` | `Waves.ogg`, our 92 s cut committed as `workers/ai-image-video/assets/ambient-beds/waves.ogg` | Public domain (PD-self) | Dsw4, own work |
| `ambient-rain` | `Light_Rain_Distant_Thunder_July_5th_2016.wav` (Ogg transcode) | CC0 | kvgarlic (Freesound 349454) |
| `ambient-street` | `Sagetyrtle_-_citystreet3_(cc0)_(freesound).mp3` (Ogg transcode) | CC0 | sagetyrtle (Freesound) |

  Each row's license is written in its `stack-plan.mjs` note, and `test/ambient-bed.test.ts` fails on a row that does not name CC0 or public domain. None needs attribution. Waves ships in the repository rather than as a URL because the source recording has a 45 s near-silent stretch; `SOURCES.txt` next to it gives the ffmpeg cut. Until 22 November 2026 waves was `Oceanwavescrushing.ogg` (CC BY 3.0, Luftrum), and a box on an older image, which has no `assets/` folder, keeps that file. Until 22 November 2026, water, rain and street were the CC BY-SA files `Water_sound_01.ogg` (Anasskoko), `Rain_and_thunder_(01).ogg` (Bidgee) and `Ambient_sound_Deinerlindenweg_Einbeck_2026-06-16.oga` (SchlurcherBot; birdsong, not a street). The new files have paths the old ones never had (`water.oga`, `rain.oga`, `street.ogg`). `bedPath` skips an old file still on a box from an earlier image, matched by path and exact size, and the new fetch script deletes it. A Clore image built before the swap still contains the old files in its layers until the image is rebuilt. `ambient-room` has no URL and is made on the box.

### Model licenses with use restrictions

- **SD-Turbo (removed).** Until 21 November 2026 the tab drew pictures with the ONNX export `schmuell/sd-turbo-ort-web` through the npm package `web-txt2img`. Both were removed on that date because the export carries Stability's 2023 non-commercial license. A browser that downloaded the weights keeps about 2.4 GB in Cache Storage until its model caches are cleared.
- **DINOv3 (removed 22 November 2026).** TRELLIS.2 needed it; photo-to-3D now runs TRELLIS v1 (`microsoft/TRELLIS` @ `193e050`, MIT; `TRELLIS-image-large` weights MIT, not re-read here) with DINOv2 ViT-L/14-reg (Apache-2.0, `facebookresearch/dinov2` pinned at `85a2460`, before the 2025 commits that add non-commercial Cell-DINO and XRay-DINO code). Mesh output only, through FlexiCubes (Apache-2.0) vertex colours baked to a texture with xatlas; nvdiffrast (NVIDIA Source Code License, non-commercial), diffoctreerast (non-commercial) and Inria's diff-gaussian-rasterization are blocked from import. Cutouts use U²-Net (Apache-2.0).
- **LatentSync 1.6 (replaced 22 November 2026).** `ByteDance/LatentSync-1.6` is `openrail++`. Lip-sync then ran MuseTalk 1.5 (`TMElyralab/MuseTalk`, MIT code; NOTICE says the 1.5 model is MIT but was "trained on the HDTF and private dataset" and asks users to "communicate with the HDTF owner about commercialization issues"). Its blend mask came until 25 November 2026 from BiSeNet face parsing (`79999_iter.pth`, trained on CelebAMask-HQ, non-commercial), now on `third-party/restricted-models.json`.
- **MuseTalk 1.5 (removed 3 December 2026).** The HDTF training-data caveat above fails the commercial-use rule, so MuseTalk, its scripts, its venv and its companion weights (`sd-vae-ft-mse`, `whisper-tiny`, the MediaPipe face landmarker and multiclass selfie segmenter) are gone, and `^TMElyralab/MuseTalk/` is on `third-party/restricted-models.json`. Lip-sync is now Wan 2.2 S2V 14B (Apache-2.0), which draws motion and mouth in one pass from a still; putting a voice on an existing clip is no longer offered.

### No license published, custom, or unsettled

- **ComfyUI-BiRefNet (removed 22 November 2026).** Replaced by U²-Net, itself removed on 3 December 2026 (DUTS training data).
- **U²-Net (removed 3 December 2026).** Trained on DUTS, which has no commercial licence. Replaced by MediaPipe's multiclass selfie segmenter for people and a backdrop key with no model.
- **YOLOX-m HumanArt and RTMPose-m body7 (removed from every image 3 December 2026).** Research-only training sets; the AWS image had left them out since November.
- **TRELLIS CUDA wheels (removed 22 November 2026).** `PozzettiAndrea/cuda-wheels` had no license; TRELLIS v1 uses spconv (Apache-2.0) and xformers (BSD-3-Clause) instead.
- **GSAP (removed).** `gsap` 3.15.0 was a direct dependency of the root app and `@actioneditor/core` until 21 November 2026 under GreenSock's Standard "no charge" license, which is not an OSI license. Only timeline code that nothing called used it; motion paths are our own code (`packages/actioneditor-core/src/animation/motion-path-engine.ts`).
- **In-Chrome Qwen 3.5.** `mlc-ai/Qwen3.5-9B-q4f16_1-MLC` and `mlc-ai/Qwen3.5-4B-q4f16_1-MLC` have no license tag. They are recorded as Apache-2.0: 4-bit conversions of `Qwen/Qwen3.5-4B` and `9B`, whose release repository is Apache-2.0 (`third-party/assets.json`, entry `qwen3.5-mlc`; the Hugging Face cards were not read here). `unsloth/Qwen3.5-4B-GGUF` is Apache-2.0.
- **Gemma 4 E4B (offered since 28 December 2026).** The Gemmas before it are under Google's Gemma Terms of Use, which add use restrictions, and stay off the app. Gemma 4 is Apache-2.0: `google/gemma-4-E4B-it` and the GGUF build the app loads, `unsloth/gemma-4-E4B-it-GGUF`, both say so and neither is gated, and the license Google's page links to (`ai.google.dev/gemma/docs/gemma_4_license`) is the Apache License 2.0 with nothing added (read 28 December 2026). `third-party/restricted-models.json` lets `gemma-4-` through and nothing else with Gemma in its name.
- **Cards with no tag whose original is permissive.** `Xenova/dinov2-small` (`facebook/dinov2-small` is Apache-2.0), `Xenova/yolos-tiny` (`hustvl/yolos-tiny` is Apache-2.0), `Xenova/opus-mt-*` (`Helsinki-NLP/opus-mt-en-es` is Apache-2.0; the other pairs were not each read), `onnx-community/whisper-small.en_timestamped` (`openai/whisper-small.en` is Apache-2.0), `opencv/face_detection_yunet` (our note says MIT), `csukuangfj/sherpa-onnx-pyannote-segmentation-3-0` (`pyannote/segmentation-3.0` is MIT).
- **jszip** 3.10.1 is `(MIT OR GPL-3.0-or-later)`. The MIT choice is available.
- **flatbuffers 1.12.0 (removed).** Its published `package.json` pointed at a `LICENSE.txt` missing from the tarball. It came only through `@xenova/transformers` 2.17.2 (via `onnxruntime-web` 1.14.0), which no app code imported; on 22 November 2026 the three trial scripts that used it moved to `@huggingface/transformers` 4.2.0 as a dev dependency. The remaining flatbuffers is 25.9.23 (Apache-2.0, license file included), through `onnxruntime-web` 1.27.0.
- **NVIDIA CUDA, cuDNN, and the driver.** Not OSI. The vision image is `nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04` and copies llama.cpp's CUDA build (`ghcr.io/ggml-org/llama.cpp:server-cuda-b12063`). The transcribe image is `nvidia/cuda:11.8.0-cudnn8-runtime-ubuntu22.04`. PyTorch cu124 wheels pull NVIDIA's CUDA libraries from the PyTorch wheel index. The host driver is the machine's, not ours.
- **Google Fonts.** `workers/ai-image-video/scripts/install-fonts.mjs` downloads every family in `GOOGLE_FONT_FAMILIES` as TTF from Google, into the browser-editor image and, through `scripts/desktop/fetch-fonts.mjs`, into the desktop app. Google Fonts publishes its families under the SIL Open Font License 1.1, with a few under Apache-2.0 or the Ubuntu Font License. This pass did not open each family's license text.
- **Argos Translate language packs (no longer installed, 25 November 2026).** Images built before then downloaded the packs for es, fr, it, pt, ja, zh, and hi with `install-argos.sh`; `argostranslate` is MIT and the packs state no licence of their own. Boxes now translate with opus-mt and M2M100 ("Translation on the boxes" below).

### Deliberately not included

`scripts/sync-extension-assets.mjs` says the selfie segmenter is MediaPipe's Apache-2.0 model, and that `briaai/RMBG-1.4` is not shipped because its weights are gated and non-commercial. `YOLOS-tiny` is called out in `stack-plan.mjs` as Apache-2.0 and not Ultralytics. `@met4citizen/headtts` (MIT) is a dependency for its en-us language module and CMUdict-derived dictionary, which `lib/speech-g2p` uses for English words misaki's lexicons lack; `lib/speech/headtts-bridge.ts` does not run it as a speech engine.

## What each build actually installs

### The app

`package.json`, `packages/actioneditor-core/package.json`, and `packages/actioneditor-ui/package.json`, locked by `pnpm-lock.yaml`. Production closure is 763 packages. The count by license is in the appendix. Direct dependencies and the non-permissive ones are above and in the appendix.

Vendored into `public/` at build time by `scripts/sync-extension-assets.mjs` and `scripts/sync-pdfjs-assets.mjs`:

| What | Pin | License |
| --- | --- | --- |
| FFmpeg wasm cores (`public/lib/ffmpeg*`) | FFmpeg n5.1.4, ffmpeg.wasm 0.12.10 scripts | LGPL-2.1-or-later build from `scripts/ffmpeg-wasm-lgpl`: vpx, lame, theora, vorbis, opus, webp, freetype, fribidi, ass, zimg; no H.264 encoder (no x264, x265 or OpenH264) |
| `@ffmpeg/ffmpeg` loader | 0.12.15 | MIT |
| `@huggingface/transformers` | 3.5.1 (Kokoro) and 4.2.0 (Chatterbox bundle) | Apache-2.0 |
| `onnxruntime-web` wasm | 1.22.0-dev.20250409-89f8206ba4, plus the WebGPU and Chatterbox builds named in the sync script | MIT (`onnxruntime-web` in the lockfile is 1.14.0 and 1.27.0; the vendored wasm is a separate pin) |
| `@mediapipe/tasks-vision` wasm | 0.10.35 | Apache-2.0 |
| MediaPipe models: BlazeFace short range, EfficientDet-Lite0, selfie segmenter, pose landmarker lite | Google storage URLs in the sync script | Apache-2.0, as stated in the sync script |
| `@wllama/wllama-compat` wasm | 3.4.1 | MIT |
| `pdfjs-dist` assets under `public/pdfjs-dist` | 6.3.289 | package Apache-2.0; Liberation fonts GPL-2.0 with font exception; Foxit and CMap files BSD-style, see above |

Browser weights are not committed. `public/models/browser-talking-portrait/README.md` pins `haixin/timeline-studio-onnx-models` at `a201b681c8f96672b5c3f624e32d4dc932f150af` (Hugging Face tag MIT).

`xlsx` is the SheetJS tarball `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`. The installed package license is Apache-2.0.

One upstream package is patched in place (`pnpm.patchedDependencies`): `@agentcash/router@1.20.0`. The patch does not replace the upstream license.

Built or copied into `public/` by other scripts:

| What | Source | License |
| --- | --- | --- |
| `public/lib/sherpa-speakers/sherpa-speakers.{js,wasm}` | sherpa-onnx `v2.0.1`, compiled with Emscripten 4.0.23 by `scripts/build-speakers-wasm.sh` | Apache-2.0 (`k2-fsa/sherpa-onnx`); the wasm links ONNX Runtime (MIT) |
| `public/lib/mediabunny/mediabunny.min.mjs` | the installed `mediabunny` 1.43.1, copied by `scripts/sync-pdfjs-assets.mjs` | MPL-2.0 |
| `public/wllama/wllama.esm.js`, `wllama.wasm` | `@wllama/wllama` 3.4.1 | MIT; the wasm is llama.cpp (MIT) |

Media committed under `public/`:

| What | Source | License |
| --- | --- | --- |
| `public/avatars/*.vrm` (8 avatars and thumbnails) | the 100Avatars collection, opensourceavatars.com, per `public/avatars/manifest.json` | CC0, as the manifest states; the collection's page was not re-read |
| `public/sfx/*.wav` | synthesized here | ours |
| `public/talking-objects/default`, `public/whiteboard-hands/*.svg` | drawn here | ours |
| `public/whiteboard-hands/*.png` (hand photos and cartoon hand) | generated with AI for this project (confirmed by the project owner, 22 November 2026) | ours, under the project's license |

Weights the browser downloads when a person uses a feature. Except where noted they come from Hugging Face or the model mirror, not from our app bundle:

| Feature | Model | License tag |
| --- | --- | --- |
| Voice | `onnx-community/Kokoro-82M-v1.0-ONNX` | Apache-2.0 |
| Cloned voice | `onnx-community/chatterbox-ONNX` | MIT |
| Captions | `Xenova/whisper-tiny.en`, `onnx-community/whisper-small_timestamped` (multilingual, since 2026-11-24; `whisper-small.en_timestamped` before) | Apache-2.0; no tag on the second, whose original `openai/whisper-small` is Apache-2.0 |
| Writing (`lib/llm/backends/model-catalog.ts`; the default is Qwen 3 0.6B) | Qwen 3 0.6B and 1.7B (`unsloth/Qwen3-0.6B-GGUF`, `unsloth/Qwen3-1.7B-GGUF`); Qwen3-VL 2B GGUF with its projector (`Qwen/Qwen3-VL-2B-Instruct-GGUF`) | Apache-2.0 (Hugging Face tags read 2026-11-21) |
| Writing, same catalog | `unsloth/Qwen3.5-4B-GGUF`, `unsloth/gemma-4-E4B-it-GGUF`, Qwen2.5-Coder 1.5B, Phi-3.5 mini | Apache-2.0; Phi-3.5 is MIT |
| Writing, WebLLM | `mlc-ai/Qwen3.5-4B-q4f16_1-MLC`, `mlc-ai/Qwen3.5-9B-q4f16_1-MLC`, model libraries from `mlc-ai/binary-mlc-llm-libs` | no tag; recorded as Apache-2.0 (conversions of Qwen's originals); model-library license not checked |
| Talking portrait | `haixin/timeline-studio-onnx-models` at `a201b681` (JoyVASA and LivePortrait exports) | MIT; `jdh-algo/JoyVASA`, `KwaiVGI/LivePortrait`, and `dyicnc/Live-Portrait-ONNX` are MIT |
| Vision index | `Xenova/yolos-tiny`, `Xenova/dinov2-small`, `Xenova/clip-vit-base-patch32`, YuNet, `fal/AuraFace-v1`, `SWHL/RapidOCR` | Apache-2.0 or MIT, as in the vision image table |
| Who is talking | `csukuangfj/sherpa-onnx-pyannote-segmentation-3-0`, TitaNet small from `csukuangfj/speaker-embedding-models` | MIT upstream; CC-BY-4.0 |
| Nudity check | Marqo `nsfw-image-detection-384`, ICIJ ONNX conversion, from the model mirror | Apache-2.0 |
| Translation | `Xenova/opus-mt-*` pairs; `Xenova/m2m100_418M` for pairs opus-mt lacks (English to Japanese and pairs between two non-English languages) | Apache-2.0 upstream for opus-mt; MIT for M2M100 (`facebook/m2m100_418M`; the `Xenova` export carries no license tag of its own). Until 20 November 2026 the second model was `Xenova/nllb-200-distilled-600M` (CC-BY-NC-4.0); a browser that downloaded it keeps the files until its storage is cleared |
| OCR in documents | `tesseract.js` 7.0.0 language data, fetched by the library | Apache-2.0 for the library; the language data was not read |
| Background removal, face and pose | MediaPipe models vendored in `public/lib/mediapipe` | Apache-2.0 |

### Model mirror bucket

`.github/workflows/mirror-models.yml` runs `workers/ai-image-video/scripts/mirror-models.mjs`, which publishes the baked model tree to a public Supabase Storage bucket (`/storage/v1/object/public/models/<repo>/resolve/<rev>/<path>`) that workers and the tab fall back to. Files in that bucket are copies we host and serve, so their licenses' redistribution terms apply to us directly. The workflow builds the tree with `PREWARM_BROWSER_AI=1` and its comments say the bucket carries the packs the image omits, both MLC Qwen 3.5 builds, and the studio models; Lightning and the tab read NudeNet 320n from it. The bucket's contents were not listed in this pass, so which of the restricted weights above are in it is not confirmed.

### Desktop app

`desktop/package.json` dev-depends on Electron 45.3.3 (MIT) and electron-builder 26.18.0. `desktop/package-lock.json` has 283 packages, all build tools except Electron, which is the shell we ship. Electron's package is MIT. The binary redistributes Chromium; this pass did not unpack Electron's `LICENSES.chromium`.

Programs the app ships, from `scripts/desktop/fetch-binaries.mjs` and `scripts/desktop/build-native.mjs`:

| Program | Pin | License |
| --- | --- | --- |
| llama-server | llama.cpp `b12359` | MIT (`ggml-org/llama.cpp`) |
| whisper-cli | whisper.cpp 1.9.5, compiled here | MIT (`ggml-org/whisper.cpp`) |
| ffmpeg | 8.1.3, LGPL configure on Mac; Windows and Linux our build (`scripts/desktop/ffmpeg-lgpl`) with no H.264 encoder of its own | LGPL (Linux LGPL-3.0-or-later with OpenSSL 3.5, Apache-2.0) |
| OpenH264 (Cisco's binary) | 2.6.0, downloaded by the app from Cisco on Linux and Windows "N", not shipped | BSD-2-Clause + Cisco's MPEG LA patent licence (personal, non-commercial) |

Models the desktop fetch script keeps (`scripts/desktop/fetch-core-models.mjs`): Kokoro (`onnx-community/Kokoro-82M-v1.0-ONNX`, Apache-2.0) and whisper.cpp `small` and `base`, multilingual since 2026-11-24 (`small.en` and `base.en` before; Whisper is MIT; the script's ggml files are the whisper.cpp models). The window's Whisper ONNX is off unless `--whisper` is passed.

Local AI's "Picture checks" row (since 2026-12-04, `lib/desktop/comfy/features.ts VISION_MODEL_FILES`) downloads on request the same Qwen3-VL 8B Instruct Q4_K_M and F16 projector the GPU boxes use (`Qwen/Qwen3-VL-8B-Instruct-GGUF`, Apache-2.0), run by the app's own llama-server (MIT).

Local AI's "Street interviews" row (stage 7, not offered until D19 is met, `desktop/src/comfy-jobs-host.ts installInterviewTools`) fetches the ambient beds the boxes use (Wikimedia Commons, CC0 or public domain, `assets/ambient-beds/SOURCES.txt`). The interview speaks with the app's Kokoro (Apache-2.0 weights) through the editor's eSpeak-free phonemes; the app runs no eSpeak NG.

Fonts: the same Google Fonts families as the browser-editor image.

### Clore image

Built by `.github/workflows/build-ai-image-video.yml` from `workers/ai-image-video/Dockerfile`. The workflow sets `INCLUDE_COMFY=1`, `INCLUDE_STREAM=0`, `INCLUDE_LLM=0`, `INSTALL_COMFY_RIG=1`, `PREWARM_BROWSER_AI=0`, and `MODEL_BAKE` from the `MODEL_BAKE` variable, default `core`. `MODEL_BAKE=all` is rejected. The image is `ghcr.io/<owner>/action-editor-ai-image-video`.

Baked in that configuration:

- Base `ubuntu:24.04`. Direct apt packages: `ca-certificates`, `curl`, `git`, `procps`, `python3`, `xz-utils`. The rest of Ubuntu's dependency tree stays inside the base image; each `.deb` copyright is on the image under `/usr/share/doc`.
- Node.js 20.20.2 official linux-x64 tarball. Node's own license is the MIT license in `github.com/nodejs/node` `LICENSE`. The official tarball also bundles other libraries under their own notices; those notices were not extracted file by file.
- npm production install of `workers/ai-image-video/package.json`: `express` ^4.21.2 (MIT), `onnxruntime-node` 1.26.0 (MIT), `playwright` 1.61.1 (Apache-2.0). The Dockerfile copies `package.json` and not the lockfile, so versions resolve at build time under the `overrides` in that file. The full list, from `workers/ai-image-video/package-lock.json`, is below. Browser download is skipped.
- `MODEL_BAKE=core` weights from `workers/ai-image-video/src/stack-plan.mjs` phase `image-core`: Kokoro (Apache-2.0), Whisper tiny.en (the Xenova ONNX card says Apache-2.0; OpenAI Whisper is MIT), Qwen 3 0.6B (`unsloth/Qwen3-0.6B-GGUF`, Apache-2.0).
- Real-ESRGAN ncnn Vulkan, the 20220424 Ubuntu zip from the `xinntao/Real-ESRGAN` v0.2.5.0 release. The repo is BSD-3-Clause.
- Ambient-bed audio, the Wikimedia files above (public domain and CC0).

Not baked, despite the workflow summary mentioning them: ComfyUI, llama-server and mediaMTX. Those are first boot. `INCLUDE_STREAM=0` and `INCLUDE_LLM=0` skip mediaMTX and llama-server. The Dockerfile never runs `install-comfy.sh`.

### AWS Marketplace image

`workers/aws/ai-image-video/build-ami.sh` builds the ai-image-video image above with `OPEN_MODELS_ONLY=1` and `INSTALL_COMFY_RIG=0` (no Blender), then `workers/aws/ai-image-video/panel.Dockerfile` runs `workers/gpu-panel/gpu-panel.mjs` from it. Differences from the Clore image:

- **No YOLOX-m HumanArt or RTMPose-m**, now true of every image (above).
- **Every model is in the AMI.** `workers/aws/ai-image-video/prefetch-models.mjs` fetches the bundles in `AWS_BUNDLES` (Real-ESRGAN, ambient beds, Qwen-Image, FLUX.2 klein 4B, TRELLIS v1, Wan 2.2 I2V/T2V/S2V 14B and the lightx2v LoRAs, Marqo NSFW 384), the face models (YuNet, AuraFace, CLIP) and Chatterbox's weights at build time. It checks every planned file against `third-party/restricted-models.json` before downloading and searches the image for replaced models (BiSeNet `79999_iter.pth`, `/opt/pose`, NudeNet, DINOv3, InsightFace, SD-Turbo, LatentSync, MuseTalk, Hunyuan, FLUX [dev], OmniSVG, RMBG) afterwards; either failure stops the build.
- Not on it: Qwen3.8-27B, Qwen3-VL 8B and the vision index (the panel does not run them).
- Translation as in every image since the switch from Argos (below).

### Translation on the boxes (all images)

Since 25 November 2026 no image installs Argos Translate (its language packs state no licence of their own). The ai-image-video and vision images bake, and the browser-editor image downloads after boot, the app's in-browser translation models through `workers/ai-image-video/scripts/install-translate.sh`: Helsinki-NLP opus-mt, 13 pairs (CC-BY-4.0; attribution to Jörg Tiedemann and Santhosh Thottingal, OPUS-MT) and M2M100 418M (MIT), Xenova's q8 ONNX, in `/opt/translate-models` (about 2.1 GB), read offline. They run on the CPU through `@huggingface/transformers` 4.2.0 (Apache-2.0) in `/opt/translate-js`, apart from the worker's packages, with its own `onnxruntime-node` 1.24.3 (MIT), `onnxruntime-web` (MIT), `sharp` 0.34.5 (Apache-2.0; its prebuilt libvips is LGPL-3.0), `@huggingface/jinja` (MIT) and `@huggingface/tokenizers` (Apache-2.0). `workers/ai-image-video/src/translate-box.mjs` answers `/control/translate` with them; `src/translate-plan.mjs` is the box copy of `lib/browser-ai/translate-models.ts`, held in lockstep by `test/browser-translate.test.ts`. A box on an older image keeps Argos until it is rebuilt.

### Browser-editor image

`workers/browser-editor/Dockerfile`, base `mcr.microsoft.com/playwright:v1.61.1-noble`.

- Apt: `libvulkan1`, `vulkan-tools`, `mesa-vulkan-drivers`, `ca-certificates`, `curl`, `fontconfig`, `python3`, `python3-pip`.
- The same worker npm install as Clore, browsers not re-downloaded.
- Google Fonts, every family in `install-fonts.mjs`.
- After boot, `workers/ai-image-video/scripts/load-after-boot.sh` runs `fetch-models.mjs` (the `image-stream` weights: Chatterbox, Whisper small and medium timestamped, Qwen2.5-Coder 1.5B), `install-llm.sh` (llama.cpp Vulkan, default tag `b10447`, MIT), `bake-vision-weights.sh`, and `install-argos.sh` (MiniSBD is AGPL-3.0).

### A person's own CPU machine

`workers/browser-editor-space/Dockerfile` (their Hugging Face Space or Modal app), on the same base. The first time a page there asks for the writing or the picture model, a machine with no graphics card downloads llama.cpp's own Linux x64 build `b12359` from the project's GitHub release (MIT; the archive the desktop app ships, checked against its SHA-256) and the GGUF files the page would have loaded itself (`unsloth/Qwen3.5-4B-GGUF`, `Qwen/Qwen3-VL-2B-Instruct-GGUF`, Apache-2.0): `workers/ai-image-video/src/machine-llm.mjs`. None of it is in the image.

### Vision image

`workers/vision/Dockerfile`.

- Base `nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04` (NVIDIA's license, plus Ubuntu 24.04).
- llama.cpp CUDA server build `b12063` copied from `ghcr.io/ggml-org/llama.cpp:server-cuda-b12063`. llama.cpp is MIT. The copied CUDA libraries are NVIDIA's.
- Apt: `python3`, `python3-pip`, `ca-certificates`, `curl`, `xz-utils`, `unzip`.
- FFmpeg 8.1.3, our LGPL build (see Worker FFmpeg above).
- Node.js 22.14.0 official tarball.
- Worker npm install, then `sherpa-onnx-node` 2.0.1 (Apache-2.0) in its own layer. `onnxruntime-node` may rebuild its CUDA provider from the package's NuGet download (`ONNXRUNTIME_NODE_INSTALL=cuda12`). ONNX Runtime is MIT.
- Translation: opus-mt and M2M100 through transformers.js ("Translation on the boxes" above). Images built before 25 November 2026 carried the Argos packs instead.
- Weights from `workers/ai-image-video/scripts/bake-vision-weights.sh`:

| Weight | Source | License read |
| --- | --- | --- |
| Qwen3-VL 8B Instruct Q4_K_M and the F16 mmproj | `Qwen/Qwen3-VL-8B-Instruct-GGUF` | Apache-2.0 |
| DINOv2-small ONNX | `Xenova/dinov2-small` | card has no tag; `facebook/dinov2-small` is Apache-2.0 |
| YOLOS-tiny ONNX | `Xenova/yolos-tiny` | card has no tag; `hustvl/yolos-tiny` is Apache-2.0 |
| PP-OCRv4 det/rec and PP-OCRv3 English rec | `SWHL/RapidOCR` at `1cfba2e` | Apache-2.0 |
| PaddleOCR dictionaries | `PaddlePaddle/PaddleOCR` at `8cce9b6` | Apache-2.0 |
| CLIP ViT-B/32 vision, text, tokenizer | `Xenova/clip-vit-base-patch32` at `6b7c523` | MIT |
| YuNet | `opencv/face_detection_yunet` at `3cc26e7` | card has no tag; our note says MIT |
| AuraFace v1 `glintr100.onnx` only | `fal/AuraFace-v1` at `af6d057` | Apache-2.0 |
| Marqo NSFW 384 (ICIJ ONNX) | models bucket, pinned revision and sha256 | Apache-2.0 |
| pyannote segmentation 3.0 | sherpa-onnx release tarball, sha256 pinned in the Dockerfile | MIT (`pyannote/segmentation-3.0` and the comment citing CNRS) |
| NeMo TitaNet small | sherpa-onnx release, sha256 pinned | CC-BY-4.0 in the Dockerfile; card not re-read |

### Transcribe image

`workers/transcribe/Dockerfile`. SaladCloud only. No Clore entrypoint.

- Base `nvidia/cuda:11.8.0-cudnn8-runtime-ubuntu22.04`.
- Apt: `python3`, `python3-pip`, `python3-dev`, `build-essential`, `ca-certificates`, `curl`, `xz-utils`, `pkg-config`.
- FFmpeg 8.1.3, our LGPL build with its shared libraries and headers (see Worker FFmpeg above); PyAV is compiled against it.
- Node.js 22.14.0.
- Pip, pinned: `cython` below 3, `setuptools`, `wheel`, `av` 16.1.0 (PyAV, BSD, compiled from source), `ctranslate2` 3.24.0 (MIT), `faster-whisper` 0.10.1 (MIT).
- Whisper `small` (multilingual) from `Systran/faster-whisper-small` (MIT on the card), since 2026-11-24; `Systran/faster-whisper-small.en` (MIT) before.

### First boot on Clore and Lightning

Both run `workers/ai-image-video/scripts/install-comfy.sh`. Lightning forces `INSTALL_COMFY_RIG=0` and `COMFY_FETCH_WEIGHTS=0`, then fetches a fixed bundle list. Clore's `comfy-install.mjs` defaults the rig to on.

Apt added by the Comfy installer: `python3`, `python3-pip`, `python3-venv`, `python3-dev`, `git`, `curl`, `xz-utils`, `aria2` (GPL-2.0), `libgl1`, `libopengl0`, `libegl1`, `libglib2.0-0`, `build-essential`, `libxi6`, `libxrender1`, `libsm6`, `libxext6`, `libgomp1`, `libsndfile1`. Upscale adds `unzip` if Real-ESRGAN is not already there. No apt `ffmpeg` since 24 November 2026: the image carries our LGPL build.

Python, pinned in our scripts:

| Package | Pin | License read |
| --- | --- | --- |
| torch, torchvision, torchaudio | 2.6.0, 0.21.0, 2.6.0, index cu124 | PyTorch's `LICENSE` is BSD. The cu124 wheels also carry NVIDIA CUDA libraries |
| comfy-aimdo | `>=0.5.5` | GPL-3.0 (GitHub `LICENSE`; no field on PyPI). Install is allowed to fail |
| xatlas, fast-simplification, scipy, safetensors, scikit-image, onnxruntime, spconv-cu124, xformers 0.0.29.post3 | pinned where shown | xatlas Apache-2.0; fast-simplification MIT; scipy BSD-3-Clause; safetensors Apache-2.0; scikit-image BSD-3-Clause; onnxruntime MIT; spconv Apache-2.0; xformers BSD-3-Clause |
| mediapipe, trimesh, pillow, soundfile, opencv-python-headless | unpinned | mediapipe Apache-2.0; trimesh MIT; pillow MIT-CMU; soundfile BSD-3-Clause; opencv-python-headless Apache-2.0. The OpenCV wheel bundles other libraries under their own licenses; it was not unpacked |
| kokoro-onnx | unpinned | GitHub `thewh1teagle/kokoro-onnx` is MIT. PyPI has no classifier |
| faster-whisper, g2p_en | unpinned, plus NLTK data `averaged_perceptron_tagger_eng`, `averaged_perceptron_tagger`, `cmudict` | faster-whisper MIT. g2p_en and NLTK are Apache-2.0. The licenses of the three NLTK data packages were not read |
| chatterbox-tts | unpinned | PyPI license text is MIT, copyright 2025 Resemble AI. The ONNX card `onnx-community/chatterbox-ONNX` is MIT |
| sageattention | 1.0.6, `--no-deps` | BSD-3-Clause |
| huggingface_hub | Lightning only, `>=0.30` | Apache-2.0 (Hugging Face hub) |

`ComfyUI/requirements.txt` and each custom node's `requirements.txt` are installed too, with `flash-attn` and `diffusers` stripped out of the node files. Those files are not in this repo. Their licenses are whatever PyPI served at install time.

Git clones:

| Repo | Pin | License |
| --- | --- | --- |
| `comfyanonymous/ComfyUI` | none (`--depth 1`) | GPL-3.0 |
| `kijai/ComfyUI-WanVideoWrapper` | none | Apache-2.0 |
| `Kosinkadink/ComfyUI-VideoHelperSuite` | none | GPL-3.0 |
| `microsoft/TRELLIS` (with `MaxtirError/FlexiCubes`) | `193e0502…` (FlexiCubes `815e075`) | MIT; FlexiCubes Apache-2.0 |
| `facebookresearch/dinov2` | `85a24602…` | Apache-2.0 |

Also on that boot: CPython 3.11 via the uv installer at `https://astral.sh/uv/install.sh` (`workers/ai-image-video/scripts/ensure-python311.sh`). CPython is the Python Software Foundation license. uv is MIT OR Apache-2.0. `workers/ai-image-video/scripts/install-face-venv.sh` makes `/opt/face-venv` on that Python for `face-box.py` (YuNet, AuraFace, CLIP): numpy 1.26.4 (BSD-3-Clause), onnxruntime 1.20.1 (MIT), opencv-python-headless 4.9.0.80 (Apache-2.0). It replaces the MuseTalk venv the script ran in before 3 December 2026. Kokoro ONNX `model-files-v1.0` from `thewh1teagle/kokoro-onnx` (MIT runtime, Apache-2.0 Kokoro weights). Translation models as in the vision image. Blender 4.2.9 on Clore only. The LatentSync installer strips `gradio`, `huggingface-hub`, `decord`, `face-alignment`, `mediapipe`, and `insightface` from that repo's requirements and installs the rest unread.

`install-llm.sh` is not run on the Clore image (`INCLUDE_LLM=0`) and is not what Lightning's bootstrap calls. The browser-editor image does run it after boot: llama.cpp Vulkan, default `b10447`, MIT. A CUDA build of llama-server happens only if `INCLUDE_LLM_CUDA=1`, which the workflows do not set. The vision image has its own CUDA llama-server, described above.

Lightning then fetches these weight bundles: `realesrgan`, `ambient-beds`, `qwen-image`, `flux2-klein`, `wan-i2v-14b`, `wan-t2v-14b`, `wan-draft-lora`, `wan-s2v-14b`. It also installs `onnxruntime-node` 1.22.0 with `ONNXRUNTIME_NODE_INSTALL=skip`, which is an older pin than the image's 1.26.0. Both are MIT.

Weight licenses for those bundles, from the Hugging Face license tag unless noted:

| Bundle / row | Repo | License tag |
| --- | --- | --- |
| flux2-klein weights | `black-forest-labs/FLUX.2-klein-4b-fp8` at `5b4408e` | Apache-2.0 |
| flux2 text encoder | `Comfy-Org/z_image_turbo` at `6fc90a3` | Apache-2.0 |
| flux2 VAE | `Comfy-Org/flux2-klein-4B` at `5b3abca`, sha256 `868fe7b3…` | Apache-2.0. Until 20 November 2026 the row pointed at `Comfy-Org/flux2-dev` (FLUX [dev] Non-Commercial tag); the 250 float tensors of the two files are byte-identical, only the key names and a batch counter differ. Since 24 November 2026 the row retires the flux2-dev copy (336,213,556 bytes, sha256 `d64f3a68…`) and pins the sha, so a box that still holds it replaces it on the next fetch; `flux2-dev` is on the restricted list |
| qwen-image | `Comfy-Org/Qwen-Image_ComfyUI` | Apache-2.0 |
| Wan 2.2 repack | `Comfy-Org/Wan_2.2_ComfyUI_Repackaged` | Apache-2.0 |
| Wan VAE (I2V, T2V and S2V) | `Comfy-Org/Wan_2.2_ComfyUI_Repackaged` at `5df3a4a`, `wan_2.1_vae.safetensors` | Apache-2.0 |
| Wan T5 for I2V and T2V | `Wan-AI/Wan2.2-I2V-A14B` at `206a9ee`, `models_t5_umt5-xxl-enc-bf16.pth`, cast to fp8 at load | Apache-2.0 |
| Wan draft LoRAs (draft quality only) | `lightx2v/Wan2.2-Distill-Loras` at `57adea5`, the `1022` rank-64 I2V pair | Apache-2.0. Until 24 November 2026 these were Kijai's untagged extraction of lightx2v's later `260412` distilled models |
| TRELLIS image-large | `microsoft/TRELLIS-image-large` | MIT |
| DINOv2 ViT-L/14-reg (TRELLIS v1 encoder) | `dl.fbaipublicfiles.com/dinov2/…/dinov2_vitl14_reg4_pretrain.pth` | Apache-2.0 |
| Person cutout | MediaPipe `selfie_multiclass_256x256.tflite` (Google storage, float32 v1), run with `ai-edge-litert` 2.4.0 | Apache-2.0 (model and runtime) |
| Qwen3.8 27B and Qwen3-VL 8B | `ggml-org/Qwen3.8-27B-GGUF`, `Qwen/Qwen3-VL-8B-Instruct-GGUF` | Apache-2.0. The Clore image does not bake these; prefetch can |
| In-Chrome Qwen 3.5 9B and 4B | `mlc-ai/Qwen3.5-9B-q4f16_1-MLC`, `mlc-ai/Qwen3.5-4B-q4f16_1-MLC` | no license tag on either card; recorded as Apache-2.0 conversions |
| Talking portrait | `haixin/timeline-studio-onnx-models` at `a201b681` | MIT. `image-prewarm`; the Clore workflow sets prewarm to 0 |
| Chatterbox ONNX | `onnx-community/chatterbox-ONNX` | MIT. `image-stream`, not in the core bake |
| Whisper small and medium, timestamped | `onnx-community/whisper-small.en_timestamped`, `onnx-community/whisper-medium.en_timestamped` | no tag on small, MIT on medium; OpenAI Whisper is Apache-2.0 on its cards. `image-stream` |
| Qwen2.5-Coder 1.5B | `bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF` | Apache-2.0. `image-stream` |
| Kokoro | `onnx-community/Kokoro-82M-v1.0-ONNX` | Apache-2.0 |

### Workers that are scripts, not images

`workers/gpu-panel/bootstrap-gpu.sh` is the studio boot. It bind-mounts persistent copies of the same `/app`, `/opt/models`, `/opt/face-venv`, Real-ESRGAN, the NSFW classifier, and Python 3.11 trees, then runs the Clore installer with the rig off. `workers/gpu-panel/install-models.sh` only adds apt `ffmpeg`.

## npm packages

Direct dependencies are the `dependencies` of the root, `@actioneditor/core`, and `@actioneditor/ui`, at the version installed in this tree. The production closure in the appendix is what `pnpm licenses list --prod` reported for this checkout: 764 packages, 834 package versions (765 and 835 as reported, less `web-txt2img`, removed 21 November 2026; the command was not rerun). Each version was checked against the `license` field of its installed `package.json`, and the set was checked against `pnpm-lock.yaml`: the lockfile holds nothing more except builds for other platforms, listed at the end of the appendix. Dev dependencies (Biome, TypeScript, tsx, the Supabase CLI, Playwright test, Vite, Vitest) were 105 packages by the same command and are not shipped to customers: MIT 73, ISC 14, Apache-2.0 10, BlueOak-1.0.0 3, BSD-2-Clause 2, MIT OR Apache-2.0 1, MPL-2.0 1, BSD-3-Clause 1. The dev count was not recomputed.

The desktop lockfile is separate: 283 packages, counted from the `license` fields in `desktop/package-lock.json`. MIT 213, ISC 35, BSD-3-Clause 9, BlueOak-1.0.0 9, Apache-2.0 6, BSD-2-Clause 5, and one each of Python-2.0 (`argparse`), WTFPL OR ISC (`sanitize-filename`), WTFPL (`truncate-utf8-bytes`), 0BSD (`tslib`), MIT OR CC0-1.0 (`type-fest`), WTFPL OR MIT (`utf8-byte-length`). `desktop/package.json` has no runtime `dependencies`; Electron 45.3.3 is the package that ships.

Worker image npm, from `workers/ai-image-video/package-lock.json` (85 packages). The images run `npm install --omit=dev` on `package.json` alone, so a build can resolve a newer patch release than the lockfile within the declared ranges and `overrides`. `sherpa-onnx-node` 2.0.1 (Apache-2.0) is added in the vision image only. Lightning installs `onnxruntime-node` 1.22.0 (MIT), an older pin than the image's 1.26.0.

MIT (77):

```text
accepts@1.3.8
adm-zip@0.6.1
array-flatten@1.1.1
body-parser@1.20.9
bytes@3.1.2
call-bind-apply-helpers@1.0.2
call-bound@1.0.4
content-disposition@0.5.4
content-type@1.0.5
cookie-signature@1.0.7
cookie@0.7.2
debug@2.6.9
define-data-property@1.1.4
define-properties@1.2.1
depd@2.0.0
destroy@1.2.0
dunder-proto@1.0.1
ee-first@1.1.1
encodeurl@2.0.0
es-define-property@1.0.1
es-errors@1.3.0
es-object-atoms@1.1.2
escape-html@1.0.3
escape-string-regexp@4.0.0
etag@1.8.1
express@4.22.2
finalhandler@1.3.2
forwarded@0.2.0
fresh@0.5.2
fsevents@2.3.2 (optional)
function-bind@1.1.2
get-intrinsic@1.3.0
get-proto@1.0.1
globalthis@1.0.4
gopd@1.2.0
has-property-descriptors@1.0.2
has-symbols@1.1.0
hasown@2.0.4
http-errors@2.0.1
iconv-lite@0.4.24
ipaddr.js@1.9.1
matcher@4.0.0
math-intrinsics@1.1.0
media-typer@0.3.0
merge-descriptors@1.0.3
methods@1.1.2
mime-db@1.52.0
mime-types@2.1.35
mime@1.6.0
ms@2.0.0
ms@2.1.3
negotiator@0.6.3
object-inspect@1.13.4
object-keys@1.1.1
on-finished@2.4.1
onnxruntime-common@1.26.0
onnxruntime-node@1.26.0
parseurl@1.3.3
path-to-regexp@0.1.13
proxy-addr@2.0.8
range-parser@1.2.1
raw-body@2.5.3
safe-buffer@5.2.1
safer-buffer@2.1.2
send@0.19.2
serialize-error@8.1.0
serve-static@1.16.3
side-channel-list@1.0.1
side-channel-map@1.0.1
side-channel-weakmap@1.0.2
side-channel@1.1.1
statuses@2.0.2
toidentifier@1.0.1
type-is@1.6.18
unpipe@1.0.0
utils-merge@1.0.1
vary@1.1.2
```

ISC (3):

```text
inherits@2.0.4
semver@7.8.5
setprototypeof@1.2.0
```

BSD-3-Clause (2):

```text
global-agent@4.1.6
qs@6.17.1
```

Apache-2.0 (2):

```text
playwright-core@1.61.1
playwright@1.61.1
```

MIT OR CC0-1.0 (1):

```text
type-fest@0.20.2
```

## Appendix: production npm closure

Every package `pnpm licenses list --prod` reported, grouped by the license field in that package. Versions are the installed ones. They are pulled in by `pnpm-lock.yaml` from the direct dependencies of the root app, `@actioneditor/core`, and `@actioneditor/ui`. Packages built for other platforms are in the lockfile and not installed on this Mac; they are listed in the last section.

Direct dependencies are the tables that follow. The full closure is grouped under them.

### Direct dependencies of `actioneditor`

| Package | Version | License | Declared in |
| --- | --- | --- | --- |
| @agentcash/router | 1.20.0 | MIT | ^1.20.0 |
| @formulajs/formulajs | 4.6.1 | MIT | ^4.6.1 |
| @mediapipe/tasks-vision | 0.10.35 | Apache-2.0 | ^0.10.35 |
| @mlc-ai/web-llm | 0.2.84 | Apache-2.0 | ^0.2.84 |
| @modelcontextprotocol/sdk | 1.32.2 | MIT | ^1.29.0 |
| @actioneditor/core | workspace | MIT, derived from Augani/openreel-video; LICENSE in package | workspace:* |
| @actioneditor/ui | workspace | MIT, derived from Augani/openreel-video; LICENSE in package | workspace:* |
| @pixiv/three-vrm | 3.5.4 | MIT | ^3.5.4 |
| @supabase/ssr | 0.9.0 | MIT | ^0.9.0 |
| @supabase/supabase-js | 2.99.2 | MIT | ^2.99.2 |
| @tailwindcss/postcss | 4.3.3 | MIT | ^4.3.3 |
| @types/react-syntax-highlighter | 15.5.13 | MIT | ^15.5.13 |
| @wllama/wllama | 3.4.1 | MIT | ^3.4.1 |
| @xyflow/react | 12.12.1 | MIT | 12.12.1 |
| ajv | 8.20.0 | MIT | ^8.20.0 |
| cfb | 1.2.2 | Apache-2.0 | ^1.2.2 |
| chart.js | 4.5.1 | MIT | ^4.5.1 |
| class-variance-authority | 0.7.1 | Apache-2.0 | ^0.7.1 |
| clsx | 2.1.1 | MIT | ^2.1.1 |
| docx | 9.7.1 | MIT | ^9.7.1 |
| exceljs | 4.4.0 | MIT | ^4.4.0 |
| fabric | 7.4.0 | MIT | ^7.4.0 |
| idb-keyval | 6.2.2 | Apache-2.0 | ^6.2.2 |
| immer | 11.1.4 | MIT | ^11.0.1 |
| jszip | 3.10.1 | (MIT OR GPL-3.0-or-later) | ^3.10.1 |
| lottie-web | 5.13.0 | MIT | ^5.13.0 |
| lucide-react | 0.555.0, 1.8.0 | ISC | ^1.8.0 |
| mediabunny | 1.43.1 | MPL-2.0 | ^1.25.3 |
| motion | 12.38.0 | MIT | ^12.0.0 |
| onnxruntime-web | 1.14.0, 1.27.0 | MIT | ^1.18.0 |
| papaparse | 5.5.4 | MIT | ^5.5.4 |
| pdf-lib | 1.17.1 | MIT | ^1.17.1 |
| pdfjs-dist | 6.3.289 | Apache-2.0 | ^6.3.289 |
| pptxgenjs | 4.0.1 | MIT | ^4.0.1 |
| qrcode | 1.5.4 | MIT | ^1.5.4 |
| react | 19.2.0 | MIT | 19.2.0 |
| react-dom | 19.2.0 | MIT | 19.2.0 |
| react-syntax-highlighter | 16.1.1 | MIT | ^16.1.1 |
| sharp | 0.35.5 | Apache-2.0 | 0.35.5 |
| tailwind-merge | 3.5.0 | MIT | ^3.4.0 |
| tailwindcss | 4.3.3 | MIT | ^4.3.3 |
| tesseract.js | 7.0.0 | Apache-2.0 | ^7.0.0 |
| three | 0.184.0 | MIT | ^0.184.0 |
| uuid | 13.0.1 | MIT | ^13.0.0 |
| xlsx | 0.20.3 | Apache-2.0 | https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz |
| y-protocols | 1.0.7 | MIT | ^1.0.7 |
| yjs | 13.6.32 | MIT | ^13.6.32 |
| zod | 4.6.7 | MIT | ^4.6.6 |
| zustand | 4.5.7 | MIT | ^4.5.2 |

### Direct dependencies of `@actioneditor/core`

| Package | Version | License | Declared in |
| --- | --- | --- | --- |
| @ffmpeg/ffmpeg | 0.12.15 | MIT | ^0.12.15 |
| @ffmpeg/util | 0.12.2 | MIT | ^0.12.2 |
| @mediabunny/aac-encoder | 1.43.1 | MPL-2.0 | 1.43.1 |
| @mediabunny/flac-encoder | 1.43.1 | MPL-2.0 | 1.43.1 |
| @mediabunny/mp3-encoder | 1.43.1 | MPL-2.0 | 1.43.1 |
| gifenc | 1.0.3 | MIT | ^1.0.3 |
| idb-keyval | 6.2.2 | Apache-2.0 | ^6.2.2 |
| immer | 11.1.4 | MIT | ^11.0.1 |
| mediabunny | 1.43.1 | MPL-2.0 | ^1.25.3 |
| uuid | 13.0.1 | MIT | ^13.0.0 |

### Direct dependencies of `@actioneditor/ui`

| Package | Version | License | Declared in |
| --- | --- | --- | --- |
| @radix-ui/react-checkbox | 1.3.3 | MIT | ^1.3.3 |
| @radix-ui/react-collapsible | 1.1.12 | MIT | ^1.1.12 |
| @radix-ui/react-context-menu | 2.2.16 | MIT | ^2.2.16 |
| @radix-ui/react-dialog | 1.1.15 | MIT | ^1.1.15 |
| @radix-ui/react-dropdown-menu | 2.1.16 | MIT | ^2.1.16 |
| @radix-ui/react-label | 2.1.7, 2.1.8 | MIT | ^2.1.8 |
| @radix-ui/react-popover | 1.1.15 | MIT | ^1.1.15 |
| @radix-ui/react-progress | 1.1.7, 1.1.8 | MIT | ^1.1.8 |
| @radix-ui/react-scroll-area | 1.2.10 | MIT | ^1.2.10 |
| @radix-ui/react-select | 2.2.6 | MIT | ^2.2.6 |
| @radix-ui/react-slider | 1.3.6 | MIT | ^1.3.6 |
| @radix-ui/react-slot | 1.2.3, 1.2.4 | MIT | ^1.2.3 |
| @radix-ui/react-switch | 1.2.6 | MIT | ^1.2.6 |
| @radix-ui/react-tabs | 1.1.13 | MIT | ^1.1.13 |
| @radix-ui/react-toggle | 1.1.10 | MIT | ^1.1.10 |
| @radix-ui/react-toggle-group | 1.1.11 | MIT | ^1.1.11 |
| @radix-ui/react-tooltip | 1.2.8 | MIT | ^1.2.8 |
| class-variance-authority | 0.7.1 | Apache-2.0 | ^0.7.1 |
| clsx | 2.1.1 | MIT | ^2.1.1 |
| lucide-react | 0.555.0, 1.8.0 | ISC | ^0.555.0 |
| motion | 12.38.0 | MIT | ^12.0.0 |
| tailwind-merge | 3.5.0 | MIT | ^3.4.0 |

### Full production closure by license

#### MIT (518)

```text
@adraffy/ens-normalize@1.11.1
@agentcash/router@1.20.0
@alloc/quick-lru@5.2.0
@asamuzakjp/css-color@3.2.0
@babel/runtime@7.29.2
@cfworker/json-schema@4.1.1
@coinbase/cdp-sdk@1.54.0
@csstools/css-calc@2.1.4
@csstools/css-color-parser@3.1.0
@csstools/css-parser-algorithms@3.0.5
@csstools/css-tokenizer@3.0.4
@fast-csv/format@4.3.5
@fast-csv/parse@4.3.6
@ffmpeg/ffmpeg@0.12.15
@ffmpeg/types@0.12.4
@ffmpeg/util@0.12.2
@floating-ui/core@1.7.3
@floating-ui/dom@1.7.4
@floating-ui/react-dom@2.1.6
@floating-ui/utils@0.2.10
@formatjs/ecma402-abstract@2.3.6
@formatjs/fast-memoize@2.2.7
@formatjs/icu-messageformat-parser@2.11.4
@formatjs/icu-skeleton-parser@1.8.16
@formatjs/intl-localematcher@0.6.2
@formulajs/formulajs@4.6.1
@hono/node-server@2.1.5
@huggingface/jinja@0.2.2
@img/colour@1.1.0
@jridgewell/gen-mapping@0.3.13
@jridgewell/remapping@2.3.5
@jridgewell/resolve-uri@3.1.2
@jridgewell/sourcemap-codec@1.5.5
@jridgewell/trace-mapping@0.3.31
@kurkle/color@0.3.4
@modelcontextprotocol/sdk@1.32.2
@modelcontextprotocol/server@2.0.0-alpha.4
@napi-rs/canvas-darwin-arm64@1.0.1
@napi-rs/canvas@1.0.1
@noble/ciphers@1.3.0
@noble/curves@1.9.1, 1.9.7
@noble/hashes@1.8.0
@pdf-lib/standard-fonts@1.0.0
@pdf-lib/upng@1.0.1
@pixiv/three-vrm-core@3.5.4
@pixiv/three-vrm-materials-hdr-emissive-multiplier@3.5.4
@pixiv/three-vrm-materials-mtoon@3.5.4
@pixiv/three-vrm-materials-v0compat@3.5.4
@pixiv/three-vrm-node-constraint@3.5.4
@pixiv/three-vrm-springbone@3.5.4
@pixiv/three-vrm@3.5.4
@pixiv/types-vrm-0.0@3.5.4
@pixiv/types-vrmc-materials-hdr-emissive-multiplier-1.0@3.5.4
@pixiv/types-vrmc-materials-mtoon-1.0@3.5.4
@pixiv/types-vrmc-node-constraint-1.0@3.5.4
@pixiv/types-vrmc-springbone-1.0@3.5.4
@pixiv/types-vrmc-springbone-extended-collider-1.0@3.5.4
@pixiv/types-vrmc-vrm-1.0@3.5.4
@radix-ui/number@1.1.1
@radix-ui/primitive@1.1.3
@radix-ui/react-accessible-icon@1.1.7
@radix-ui/react-accordion@1.2.12
@radix-ui/react-alert-dialog@1.1.15
@radix-ui/react-arrow@1.1.7
@radix-ui/react-aspect-ratio@1.1.7
@radix-ui/react-avatar@1.1.10
@radix-ui/react-checkbox@1.3.3
@radix-ui/react-collapsible@1.1.12
@radix-ui/react-collection@1.1.7
@radix-ui/react-compose-refs@1.1.2
@radix-ui/react-context-menu@2.2.16
@radix-ui/react-context@1.1.2, 1.1.3
@radix-ui/react-dialog@1.1.15
@radix-ui/react-direction@1.1.1
@radix-ui/react-dismissable-layer@1.1.11
@radix-ui/react-dropdown-menu@2.1.16
@radix-ui/react-focus-guards@1.1.3
@radix-ui/react-focus-scope@1.1.7
@radix-ui/react-form@0.1.8
@radix-ui/react-hover-card@1.1.15
@radix-ui/react-id@1.1.1
@radix-ui/react-label@2.1.7, 2.1.8
@radix-ui/react-menu@2.1.16
@radix-ui/react-menubar@1.1.16
@radix-ui/react-navigation-menu@1.2.14
@radix-ui/react-one-time-password-field@0.1.8
@radix-ui/react-password-toggle-field@0.1.3
@radix-ui/react-popover@1.1.15
@radix-ui/react-popper@1.2.8
@radix-ui/react-portal@1.1.9
@radix-ui/react-presence@1.1.5
@radix-ui/react-primitive@2.1.3, 2.1.4
@radix-ui/react-progress@1.1.7, 1.1.8
@radix-ui/react-radio-group@1.3.8
@radix-ui/react-roving-focus@1.1.11
@radix-ui/react-scroll-area@1.2.10
@radix-ui/react-select@2.2.6
@radix-ui/react-separator@1.1.7
@radix-ui/react-slider@1.3.6
@radix-ui/react-slot@1.2.3, 1.2.4
@radix-ui/react-switch@1.2.6
@radix-ui/react-tabs@1.1.13
@radix-ui/react-toast@1.2.15
@radix-ui/react-toggle-group@1.1.11
@radix-ui/react-toggle@1.1.10
@radix-ui/react-toolbar@1.1.11
@radix-ui/react-tooltip@1.2.8
@radix-ui/react-use-callback-ref@1.1.1
@radix-ui/react-use-controllable-state@1.2.2
@radix-ui/react-use-effect-event@0.0.2
@radix-ui/react-use-escape-keydown@1.1.1
@radix-ui/react-use-is-hydrated@0.1.0
@radix-ui/react-use-layout-effect@1.1.1
@radix-ui/react-use-previous@1.1.1
@radix-ui/react-use-rect@1.1.1
@radix-ui/react-use-size@1.1.1
@radix-ui/react-visually-hidden@1.2.3
@radix-ui/rect@1.1.1
@scalar/openapi-types@0.8.0
@scure/base@1.2.6
@scure/bip32@1.7.0
@scure/bip39@1.6.0
@solana/accounts@5.5.1, 6.10.0
@solana/addresses@5.5.1, 6.10.0
@solana/assertions@5.5.1, 6.10.0
@solana/codecs-core@5.5.1, 6.10.0
@solana/codecs-data-structures@5.5.1, 6.10.0
@solana/codecs-numbers@5.5.1, 6.10.0
@solana/codecs-strings@5.5.1, 6.10.0
@solana/codecs@5.5.1
@solana/errors@5.5.1, 6.10.0
@solana/fast-stable-stringify@5.5.1
@solana/fixed-points@6.10.0
@solana/functional@5.5.1, 6.10.0
@solana/instruction-plans@5.5.1, 6.10.0
@solana/instructions@5.5.1, 6.10.0
@solana/keys@5.5.1, 6.10.0
@solana/kit@5.5.1
@solana/nominal-types@5.5.1, 6.10.0
@solana/offchain-messages@5.5.1, 6.10.0
@solana/options@5.5.1
@solana/plugin-core@5.5.1
@solana/plugin-interfaces@6.10.0
@solana/program-client-core@6.10.0
@solana/programs@5.5.1
@solana/promises@5.5.1, 6.10.0
@solana/rpc-api@5.5.1, 6.10.0
@solana/rpc-parsed-types@5.5.1, 6.10.0
@solana/rpc-spec-types@5.5.1, 6.10.0
@solana/rpc-spec@5.5.1, 6.10.0
@solana/rpc-subscriptions-api@5.5.1
@solana/rpc-subscriptions-channel-websocket@5.5.1
@solana/rpc-subscriptions-spec@5.5.1, 6.10.0
@solana/rpc-subscriptions@5.5.1
@solana/rpc-transformers@5.5.1, 6.10.0
@solana/rpc-transport-http@5.5.1
@solana/rpc-types@5.5.1, 6.10.0
@solana/rpc@5.5.1
@solana/signers@5.5.1, 6.10.0
@solana/subscribable@5.5.1, 6.10.0
@solana/sysvars@5.5.1
@solana/transaction-confirmation@5.5.1
@solana/transaction-messages@5.5.1, 6.10.0
@solana/transactions@5.5.1, 6.10.0
@stablelib/base64@1.0.1
@stripe/stripe-js@9.9.0
@supabase/auth-js@2.99.2
@supabase/functions-js@2.99.2
@supabase/postgrest-js@2.99.2
@supabase/realtime-js@2.99.2
@supabase/ssr@0.9.0
@supabase/storage-js@2.99.2
@supabase/supabase-js@2.99.2
@tailwindcss/node@4.3.3
@tailwindcss/oxide-darwin-arm64@4.3.3
@tailwindcss/oxide@4.3.3
@tailwindcss/postcss@4.3.3
@toon-format/toon@2.3.1
@types/d3-color@3.1.3
@types/d3-drag@3.0.7
@types/d3-interpolate@3.0.4
@types/d3-selection@3.0.12
@types/d3-transition@3.0.9
@types/d3-zoom@3.0.9
@types/dom-mediacapture-transform@0.1.11
@types/dom-webcodecs@0.1.13
@types/hast@3.0.4
@types/node@14.18.63, 20.19.21, 22.20.1, 25.9.5
@types/phoenix@1.6.7
@types/prismjs@1.26.6
@types/react-dom@19.2.2
@types/react-syntax-highlighter@15.5.13
@types/react@19.2.2
@types/unist@2.0.11, 3.0.3
@types/ws@8.18.1
@wllama/wllama@3.4.1
@xyflow/react@12.12.1
@xyflow/system@0.0.84
abitype@1.0.6, 1.2.3, 1.3.0
abort-controller@3.0.0
accepts@2.0.0
agent-base@6.0.2, 7.1.4
ajv-formats@3.0.1
ajv@8.20.0
ansi-regex@5.0.1
ansi-styles@4.3.0
archiver@8.0.0
aria-hidden@1.2.6
async@3.2.6
asynckit@0.4.0
axios@1.21.0
balanced-match@4.0.4
base-x@5.0.1
base64-js@1.5.1
bl@4.1.0
bluebird@3.7.2
bmp-js@0.1.0
body-parser@2.4.0
brace-expansion@5.0.12
bs58@6.0.0
buffer-crc32@1.0.0
buffer@5.7.1, 6.0.3
bytes@3.1.2
call-bind-apply-helpers@1.0.2
call-bound@1.0.4
camelcase@5.3.1
canvas@3.2.3
chalk@5.6.2
character-entities-legacy@3.0.0
character-entities@2.0.2
character-reference-invalid@2.0.1
chart.js@4.5.1
classcat@5.0.5
classnames@2.5.1
client-only@0.0.1
clsx@2.1.1
color-convert@2.0.1
color-name@1.1.4
combined-stream@1.0.8
comma-separated-tokens@2.0.3
commander@14.0.2, 15.0.0
compress-commons@7.0.1
content-disposition@1.1.0
content-type@1.0.5, 2.0.0, 2.1.0
cookie-signature@1.2.2
cookie@0.7.2, 1.0.2
core-util-is@1.0.3
cors@2.8.6
crc32-stream@7.0.1
cross-fetch@4.1.0
cross-spawn@7.0.6
cssstyle@4.6.0
csstype@3.1.3
data-urls@5.0.0
dayjs@1.11.21
debug@4.4.3
decamelize@1.2.0
decimal.js@10.6.0
decode-named-character-reference@1.3.0
decompress-response@6.0.0
deep-extend@0.6.0
delayed-stream@1.0.0
depd@2.0.0
detect-node-es@1.1.0
did-auth-challenge@0.0.1
dijkstrajs@1.0.3
docx@9.7.1
dunder-proto@1.0.1
ee-first@1.1.1
emoji-regex@8.0.0
encodeurl@2.0.0
end-of-stream@1.4.5
enhanced-resolve@5.26.0
es-define-property@1.0.1
es-errors@1.3.0
es-object-atoms@1.1.2
es-set-tostringtag@2.1.0
escape-html@1.0.3
etag@1.8.1
event-target-shim@5.0.1
eventemitter3@5.0.1
events@3.3.0
eventsource-parser@3.1.0
eventsource@3.0.7
exceljs@4.4.0
express-rate-limit@8.5.2
express@5.2.1
fabric@7.4.0
fast-csv@4.3.6
fast-deep-equal@3.1.3
fast-fifo@1.3.2
fault@1.0.4
finalhandler@2.1.1
find-up@4.1.0
follow-redirects@1.16.2
form-data@4.0.6
format@0.2.2
forwarded@0.2.0
framer-motion@12.38.0
fresh@2.0.0
fs-constants@1.0.0
fs-extra@11.3.1
fsevents@2.3.2
function-bind@1.1.2
get-intrinsic@1.3.0
get-nonce@1.0.1
get-proto@1.0.1
gifenc@1.0.3
github-from-package@0.0.0
gopd@1.2.0
has-symbols@1.1.0
has-tostringtag@1.0.2
hash.js@1.1.7
hasown@2.0.4
hast-util-parse-selector@4.0.0
hastscript@9.0.1
hono@4.13.14
html-encoding-sniffer@4.0.0
http-errors@2.0.1
http-proxy-agent@7.0.2
https-proxy-agent@5.0.1, 7.0.6
iceberg-js@0.8.1
iconv-lite@0.6.3, 0.7.3
image-size@2.0.4
immediate@3.0.6
immer@11.1.4
incur@0.4.26
input-otp@1.4.2
ip-address@10.7.5
ipaddr.js@1.9.1
is-alphabetical@2.0.1
is-alphanumerical@2.0.1
is-buffer@1.1.6
is-decimal@2.0.1
is-fullwidth-code-point@3.0.0
is-hexadecimal@2.0.1
is-potential-custom-element-name@1.0.1
is-promise@4.0.0
is-retry-allowed@2.2.0
is-stream@4.0.1
is-url@1.2.4
isarray@1.0.0
isomorphic.js@0.2.5
isows@1.0.7
jiti@2.7.0
jose@5.10.0, 6.1.0, 6.2.3
jsdom@26.1.0
json-schema-traverse@1.0.0
jsonfile@6.2.1
jstat@1.9.6
lazystream@1.0.1
lib0@0.2.117
lie@3.3.0
locate-path@5.0.0
lodash.escaperegexp@4.1.2
lodash.groupby@4.6.0
lodash.isboolean@3.0.3
lodash.isequal@4.5.0
lodash.isfunction@3.0.9
lodash.isnil@4.0.0
lodash.isundefined@3.0.1
lodash.uniq@4.5.0
loglevel@1.9.2
lottie-web@5.13.0
lowlight@1.20.0
magic-string@0.30.21
math-intrinsics@1.1.0
media-typer@1.1.0
merge-descriptors@2.0.0
mime-db@1.52.0, 1.54.0
mime-types@2.1.35, 3.0.2
mimic-response@3.1.0
minimist@1.2.8
mkdirp-classic@0.5.3
motion-dom@12.38.0
motion-utils@12.36.0
motion@12.38.0
mppx@0.8.15
ms@2.1.3
nanoid@5.1.16
napi-build-utils@2.0.0
negotiator@1.0.0
node-abi@3.94.0
node-addon-api@7.1.1
node-fetch@2.7.0
node-int64@0.4.0
normalize-path@3.0.0
nwsapi@2.2.24
object-assign@4.1.1
object-inspect@1.13.4
on-finished@2.4.1
onnx-proto@4.0.4
onnxruntime-common@1.14.0, 1.27.0
onnxruntime-node@1.14.0
onnxruntime-web@1.14.0, 1.27.0
opencollective-postinstall@2.0.3
ox@0.14.33
p-limit@2.3.0
p-locate@4.1.0
p-try@2.2.0
papaparse@5.5.4
parse-entities@4.0.2
parse5@7.3.0
parseurl@1.3.3
path-exists@4.0.0
path-key@3.1.1
path-to-regexp@8.4.2
pdf-lib@1.17.1
pkce-challenge@5.0.1
platform@1.3.6
pngjs@5.0.0
postcss@8.5.23
pptxgenjs@4.0.1
prebuild-install@7.1.3
prismjs@1.30.0
process-nextick-args@2.0.1
process@0.11.10
property-information@7.1.0
proxy-addr@2.0.8
proxy-from-env@2.1.0
pump@3.0.4
punycode@2.3.1
qrcode@1.5.4
radix-ui@1.4.3
range-parser@1.3.0
raw-body@3.0.2
react-dom@19.2.0
react-remove-scroll-bar@2.3.8
react-remove-scroll@2.7.1
react-style-singleton@2.2.3
react-syntax-highlighter@16.1.1
react@19.2.0
readable-stream@2.3.8, 3.6.2, 4.8.0
refractor@5.0.0
regenerator-runtime@0.13.11
require-directory@2.1.1
require-from-string@2.0.2
router@2.2.0
rrweb-cssom@0.8.0
safe-buffer@5.1.2, 5.2.1
safer-buffer@2.1.2
scheduler@0.27.0
send@1.2.1
serve-static@2.2.1
setimmediate@1.0.5
shebang-command@2.0.0
shebang-regex@3.0.0
side-channel-list@1.0.1
side-channel-map@1.0.1
side-channel-weakmap@1.0.2
side-channel@1.1.1
simple-concat@1.0.1
simple-get@4.0.1
space-separated-tokens@2.0.2
standardwebhooks@1.0.0
statuses@2.0.2
streamx@2.28.1
string-width@4.2.3
string_decoder@1.1.1, 1.3.0
strip-ansi@6.0.1
strip-json-comments@2.0.1
symbol-tree@3.2.4
tailwind-merge@3.5.0
tailwindcss@4.3.3
tapable@2.3.3
tar-fs@2.1.5
tar-stream@2.2.0, 3.2.2
teex@1.0.1
three@0.184.0
tldts-core@6.1.86
tldts@6.1.86
tmp@0.2.7
toidentifier@1.0.1
tokenx@1.6.0
tr46@0.0.3, 5.1.1
type-is@2.1.0
uncrypto@0.1.3
undici-types@6.21.0, 7.24.6, 7.29.0
universalify@2.0.1
unpipe@1.0.0
unzipper@0.12.5
use-callback-ref@1.3.3
use-sidecar@1.1.3
use-sync-external-store@1.5.0
util-deprecate@1.0.2
uuid@13.0.1
varint@6.0.0
vary@1.1.2
vaul@0.9.9
viem@2.55.10
w3c-xmlserializer@5.0.0
whatwg-encoding@3.1.1
whatwg-mimetype@4.0.0
whatwg-url@5.0.0, 14.2.0
wrap-ansi@6.2.0
ws@8.21.0
xml-js@1.6.11
xml@1.0.1
xmlchars@2.2.0
y-protocols@1.0.7
yargs@15.4.1
yjs@13.6.32
zip-stream@7.0.5
zlibjs@0.3.1
zod-openapi@5.4.6
zod@4.6.7
zustand@4.5.7
```

#### Apache-2.0 (161)

```text
@coinbase/x402@2.1.0
@img/sharp-darwin-arm64@0.35.5
@internationalized/date@3.10.0
@internationalized/message@3.1.8
@internationalized/number@3.6.5
@internationalized/string@3.2.7
@mediapipe/tasks-vision@0.10.35
@mlc-ai/web-llm@0.2.84
@playwright/test@1.61.1
@react-aria/breadcrumbs@3.5.29
@react-aria/button@3.14.2
@react-aria/calendar@3.9.2
@react-aria/checkbox@3.16.2
@react-aria/color@3.0.0-beta.33, 3.1.2
@react-aria/combobox@3.14.0
@react-aria/datepicker@3.15.2
@react-aria/dialog@3.5.31
@react-aria/disclosure@3.1.0
@react-aria/dnd@3.11.3
@react-aria/focus@3.21.2
@react-aria/form@3.1.2
@react-aria/grid@3.14.5
@react-aria/gridlist@3.14.1
@react-aria/i18n@3.12.13
@react-aria/interactions@3.25.6
@react-aria/label@3.7.22
@react-aria/landmark@3.0.7
@react-aria/link@3.8.6
@react-aria/listbox@3.15.0
@react-aria/live-announcer@3.4.4
@react-aria/menu@3.19.3
@react-aria/meter@3.4.27
@react-aria/numberfield@3.12.2
@react-aria/overlays@3.30.0
@react-aria/progress@3.4.27
@react-aria/radio@3.12.2
@react-aria/searchfield@3.8.9
@react-aria/select@3.17.0
@react-aria/selection@3.26.0
@react-aria/separator@3.4.13
@react-aria/slider@3.8.2
@react-aria/spinbutton@3.6.19
@react-aria/ssr@3.9.10
@react-aria/switch@3.7.8
@react-aria/table@3.17.8
@react-aria/tabs@3.10.8
@react-aria/tag@3.7.2
@react-aria/textfield@3.18.2
@react-aria/toast@3.0.8
@react-aria/toggle@3.12.2
@react-aria/toolbar@3.0.0-beta.5, 3.0.0-beta.21
@react-aria/tooltip@3.8.8
@react-aria/tree@3.0.0-alpha.1, 3.1.4
@react-aria/utils@3.31.0
@react-aria/visually-hidden@3.8.28
@react-stately/calendar@3.9.0
@react-stately/checkbox@3.7.2
@react-stately/collections@3.12.8
@react-stately/color@3.9.2
@react-stately/combobox@3.12.0
@react-stately/data@3.14.1
@react-stately/datepicker@3.15.2
@react-stately/disclosure@3.0.8
@react-stately/dnd@3.7.1
@react-stately/flags@3.1.2
@react-stately/form@3.2.2
@react-stately/grid@3.11.6
@react-stately/list@3.13.1
@react-stately/menu@3.9.8
@react-stately/numberfield@3.10.2
@react-stately/overlays@3.6.20
@react-stately/radio@3.11.2
@react-stately/searchfield@3.5.16
@react-stately/select@3.8.0
@react-stately/selection@3.20.6
@react-stately/slider@3.7.2
@react-stately/table@3.15.1
@react-stately/tabs@3.8.6
@react-stately/toast@3.1.2
@react-stately/toggle@3.9.2
@react-stately/tooltip@3.5.8
@react-stately/tree@3.9.3
@react-stately/utils@3.10.8
@react-types/breadcrumbs@3.7.17
@react-types/button@3.14.1
@react-types/calendar@3.8.0
@react-types/checkbox@3.10.2
@react-types/color@3.0.0-beta.25, 3.1.2
@react-types/combobox@3.13.9
@react-types/datepicker@3.13.2
@react-types/dialog@3.5.22
@react-types/form@3.7.16
@react-types/grid@3.3.6
@react-types/link@3.6.5
@react-types/listbox@3.7.4
@react-types/menu@3.10.5
@react-types/meter@3.4.13
@react-types/numberfield@3.8.15
@react-types/overlays@3.9.2
@react-types/progress@3.5.16
@react-types/radio@3.9.2
@react-types/searchfield@3.6.6
@react-types/select@3.11.0
@react-types/shared@3.32.1
@react-types/slider@3.8.2
@react-types/switch@3.5.15
@react-types/table@3.13.4
@react-types/tabs@3.3.19
@react-types/textfield@3.12.6
@react-types/tooltip@3.4.21
@signinwithethereum/siwe-parser@4.2.0
@signinwithethereum/siwe@4.2.0
@solana-program/compute-budget@0.11.0
@solana-program/system@0.10.0
@solana-program/token-2022@0.6.1
@solana-program/token@0.9.0
@swc/helpers@0.5.23
@x402/core@2.29.0
@x402/evm@2.29.0
@x402/extensions@2.29.0
@x402/svm@2.28.0
adler-32@1.3.1
axios-retry@4.5.0
b4a@1.9.0
bare-events@2.9.2
bare-fs@4.8.4
bare-path@3.1.2
bare-stream@2.13.4
bare-url@2.5.5
baseline-browser-mapping@2.11.26
bessel@1.0.2
cfb@1.2.2
class-variance-authority@0.7.1
crc-32@1.2.2
detect-libc@2.1.2
did-resolver@4.1.0
events-universal@1.0.1
flatbuffers@25.9.23
idb-keyval@6.2.2
long@4.0.0, 5.3.2
pdfjs-dist@6.3.289
playwright-core@1.61.1
playwright@1.61.1
react-aria-components@1.2.1
react-aria@3.44.0
react-stately@3.42.0
readdir-glob@3.0.0
sharp@0.35.5
tesseract.js-core@7.0.0
tesseract.js@7.0.0
text-decoder@1.2.7
tunnel-agent@0.6.0
typescript@5.9.3
wasm-feature-detect@1.9.0
web-did-resolver@2.0.32
xlsx@0.20.3
xml-name-validator@5.0.0
```

#### ISC (34)

```text
chownr@1.1.4
cliui@6.0.0
d3-color@3.1.1
d3-dispatch@3.0.2
d3-drag@3.0.1
d3-interpolate@3.0.2
d3-selection@3.0.1
d3-timer@3.0.2
d3-transition@3.0.2
d3-zoom@3.0.1
get-caller-file@2.0.5
graceful-fs@4.2.11
guid-typescript@1.0.9
https@1.0.0
inherits@2.0.4
ini@1.3.8
isexe@2.0.0
lru-cache@10.4.3
lucide-react@0.555.0, 1.8.0
minimalistic-assert@1.0.1
once@1.4.0
picocolors@1.1.1
require-main-filename@2.0.0
saxes@5.0.1, 6.0.0
semver@7.8.5
set-blocking@2.0.0
setprototypeof@1.2.0
which-module@2.0.1
which@2.0.2
wrappy@1.0.2
y18n@4.0.3
yaml@2.9.0
yargs-parser@18.1.3
zod-to-json-schema@3.25.2
```

#### BSD-3-Clause (22)

```text
@protobufjs/aspromise@1.1.2
@protobufjs/base64@1.1.2
@protobufjs/codegen@2.0.5
@protobufjs/eventemitter@1.1.1
@protobufjs/fetch@1.1.1
@protobufjs/float@1.0.2
@protobufjs/path@1.1.2
@protobufjs/pool@1.1.0
@protobufjs/utf8@1.1.2
charenc@0.0.2
crypt@0.0.2
d3-ease@3.0.2
duplexer2@0.1.4
fast-uri@4.2.3
highlight.js@10.7.3
ieee754@1.2.1
intl-messageformat@10.7.18
md5@2.3.0
protobufjs@7.6.5
qs@6.17.1
source-map-js@1.2.2
tough-cookie@5.1.2
```

#### MPL-2.0 (6)

```text
@mediabunny/aac-encoder@1.43.1
@mediabunny/flac-encoder@1.43.1
@mediabunny/mp3-encoder@1.43.1
lightningcss-darwin-arm64@1.32.0
lightningcss@1.32.0
mediabunny@1.43.1
```

#### BSD-2-Clause (4)

```text
apg-js@4.4.0
entities@6.0.1
json-schema-typed@8.0.2
webidl-conversions@3.0.1, 7.0.0
```

#### BlueOak-1.0.0 (3)

```text
@isaacs/nonrecursive-glob-match@1.0.3
minimatch@11.0.3
sax@1.6.1
```

#### Apache-2.0 OR MIT (2)

```text
multiformats@13.4.2
uint8arrays@5.1.1
```

#### Unlicense (2)

```text
fast-sha256@1.3.0
tweetnacl@1.0.3
```

#### (Apache-2.0 OR MIT) (1)

```text
key-did-resolver@4.0.0
```

#### (BSD-2-Clause OR MIT OR Apache-2.0) (1)

```text
rc@1.2.8
```

#### (MIT AND Zlib) (1)

```text
pako@1.0.11
```

#### (MIT OR GPL-3.0-or-later) (1)

```text
jszip@3.10.1
```

#### (MIT OR WTFPL) (1)

```text
expand-template@2.0.3
```

#### 0BSD (1)

```text
tslib@1.14.1, 2.8.1
```

#### CC-BY-4.0 (1)

```text
caniuse-lite@1.0.30001750
```

#### CC0-1.0 (1)

```text
highlightjs-vue@1.0.0
```

#### LGPL-3.0-or-later (1)

```text
@img/sharp-libvips-darwin-arm64@1.3.4
```

#### MIT-0 (1)

```text
@csstools/color-helpers@5.1.0
```

#### Unknown (1)

```text
flatbuffers@1.12.0
```

### Platform packages not installed on this Mac

The lockfile's production closure was 898 package versions when read; the Next.js and Vercel packages (`next`, `@next/*`, `@vercel/*`, `styled-jsx`) left it on 15 December 2026 and are no longer listed. 63 of them were builds for other operating systems and processors, which pnpm skips here; a Linux build installs the linux-x64 ones in place of the darwin-arm64 ones listed above. The license is the npm field, read from the registry for one package in each family (`@img/sharp-linux-x64`, `@img/sharp-libvips-linuxmusl-x64`, `@img/sharp-wasm32`, `@napi-rs/canvas-linux-x64-gnu`, `@tailwindcss/oxide-linux-x64-gnu`, `lightningcss-linux-x64-gnu`, `@emnapi/runtime`) and taken as the family's.

#### MIT (29)

```text
@emnapi/runtime@1.11.3
@napi-rs/canvas-android-arm64@1.0.1
@napi-rs/canvas-darwin-x64@1.0.1
@napi-rs/canvas-linux-arm-gnueabihf@1.0.1
@napi-rs/canvas-linux-arm64-gnu@1.0.1
@napi-rs/canvas-linux-arm64-musl@1.0.1
@napi-rs/canvas-linux-riscv64-gnu@1.0.1
@napi-rs/canvas-linux-x64-gnu@1.0.1
@napi-rs/canvas-linux-x64-musl@1.0.1
@napi-rs/canvas-win32-arm64-msvc@1.0.1
@napi-rs/canvas-win32-x64-msvc@1.0.1
@tailwindcss/oxide-android-arm64@4.3.3
@tailwindcss/oxide-darwin-x64@4.3.3
@tailwindcss/oxide-freebsd-x64@4.3.3
@tailwindcss/oxide-linux-arm-gnueabihf@4.3.3
@tailwindcss/oxide-linux-arm64-gnu@4.3.3
@tailwindcss/oxide-linux-arm64-musl@4.3.3
@tailwindcss/oxide-linux-x64-gnu@4.3.3
@tailwindcss/oxide-linux-x64-musl@4.3.3
@tailwindcss/oxide-wasm32-wasi@4.3.3
@tailwindcss/oxide-win32-arm64-msvc@4.3.3
@tailwindcss/oxide-win32-x64-msvc@4.3.3
```

#### Apache-2.0 (14)

```text
@img/sharp-darwin-x64@0.35.5
@img/sharp-freebsd-wasm32@0.35.5
@img/sharp-linux-arm64@0.35.5
@img/sharp-linux-arm@0.35.5
@img/sharp-linux-ppc64@0.35.5
@img/sharp-linux-riscv64@0.35.5
@img/sharp-linux-s390x@0.35.5
@img/sharp-linux-x64@0.35.5
@img/sharp-linuxmusl-arm64@0.35.5
@img/sharp-linuxmusl-x64@0.35.5
@img/sharp-webcontainers-wasm32@0.35.5
@img/sharp-win32-arm64@0.35.5
@img/sharp-win32-ia32@0.35.5
@img/sharp-win32-x64@0.35.5
```

#### MPL-2.0 (10)

```text
lightningcss-android-arm64@1.32.0
lightningcss-darwin-x64@1.32.0
lightningcss-freebsd-x64@1.32.0
lightningcss-linux-arm-gnueabihf@1.32.0
lightningcss-linux-arm64-gnu@1.32.0
lightningcss-linux-arm64-musl@1.32.0
lightningcss-linux-x64-gnu@1.32.0
lightningcss-linux-x64-musl@1.32.0
lightningcss-win32-arm64-msvc@1.32.0
lightningcss-win32-x64-msvc@1.32.0
```

#### LGPL-3.0-or-later (9)

```text
@img/sharp-libvips-darwin-x64@1.3.4
@img/sharp-libvips-linux-arm64@1.3.4
@img/sharp-libvips-linux-arm@1.3.4
@img/sharp-libvips-linux-ppc64@1.3.4
@img/sharp-libvips-linux-riscv64@1.3.4
@img/sharp-libvips-linux-s390x@1.3.4
@img/sharp-libvips-linux-x64@1.3.4
@img/sharp-libvips-linuxmusl-arm64@1.3.4
@img/sharp-libvips-linuxmusl-x64@1.3.4
```

#### Apache-2.0 AND LGPL-3.0-or-later AND MIT (1)

```text
@img/sharp-wasm32@0.35.5
```
