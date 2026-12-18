#!/bin/bash
# Weights for the vision editor image. Qwen3-VL for understand and layout QC,
# the CPU index, CLIP ViT-B/32 (picture ONNX, text ONNX and tokenizer) for
# the sentence windows, and bge-small-en-v1.5 (ONNX and vocabulary) for card
# meaning vectors.
set -euo pipefail

auth=()
if [ -n "${HF_TOKEN:-}" ]; then
	auth=(-H "Authorization: Bearer ${HF_TOKEN}")
fi

fetch() {
	local url="$1" dest="$2" min="$3"
	mkdir -p "$(dirname "$dest")"
	if [ -f "$dest" ]; then
		local sz
		sz=$(stat -c%s "$dest")
		if [ "$sz" -ge "$min" ]; then
			echo "[vision-bake] have $dest ($sz)"
			return
		fi
	fi
	curl -fL --retry 5 --retry-delay 2 "${auth[@]}" -o "$dest.partial" "$url"
	mv "$dest.partial" "$dest"
	local sz
	sz=$(stat -c%s "$dest")
	if [ "$sz" -lt "$min" ]; then
		echo "[vision-bake] too small: $dest $sz < $min" >&2
		exit 1
	fi
	echo "[vision-bake] $dest ($sz)"
}

fetch \
	"https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/Qwen3VL-8B-Instruct-Q4_K_M.gguf" \
	"/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf" \
	4000000000
fetch \
	"https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-8B-Instruct-F16.gguf" \
	"/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf" \
	600000000
fetch \
	"https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx" \
	"/opt/vision-index/dinov2-small.onnx" \
	8000000
fetch \
	"https://huggingface.co/Xenova/yolos-tiny/resolve/main/onnx/model_quantized.onnx" \
	"/opt/vision-index/yolos-tiny.onnx" \
	5000000
# PP-OCRv4 mobile text detection + recognition (Apache-2.0, RapidOCR exports)
# and PaddleOCR's dictionary. Keep in step with TEXT_OCR_FILES in text-ocr.mjs.
fetch \
	"https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx" \
	"/opt/vision-index/ppocr-v4-det.onnx" \
	4000000
fetch \
	"https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx" \
	"/opt/vision-index/ppocr-v4-rec.onnx" \
	10000000
fetch \
	"https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv3/en_PP-OCRv3_rec_infer.onnx" \
	"/opt/vision-index/ppocr-v3-en-rec.onnx" \
	8000000
# GitHub host: do not send the Hugging Face token.
hf_auth=("${auth[@]}")
auth=()
fetch \
	"https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/8cce9b6fd7ccb50226d0c38f94054d81c29b8184/ppocr/utils/ppocr_keys_v1.txt" \
	"/opt/vision-index/ppocr-keys-v1.txt" \
	20000
fetch \
	"https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/8cce9b6fd7ccb50226d0c38f94054d81c29b8184/ppocr/utils/en_dict.txt" \
	"/opt/vision-index/ppocr-en-dict.txt" \
	150
auth=("${hf_auth[@]}")
# CLIP ViT-B/32, 8-bit: the sentence windows and their search
# (workers/ai-image-video/src/segment-embed.mjs). The same files a browser tab loads
# (packages/openreel-ui/services/browser-clip), at one fixed revision, so a
# box and a tab make the same vectors.
CLIP_REPO="https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523"
fetch \
	"${CLIP_REPO}/onnx/vision_model_quantized.onnx" \
	"/opt/vision-index/clip-vit-b32-vision-q8.onnx" \
	80000000
fetch \
	"${CLIP_REPO}/onnx/text_model_quantized.onnx" \
	"/opt/vision-index/clip-vit-b32-text-q8.onnx" \
	55000000
fetch \
	"${CLIP_REPO}/tokenizer.json" \
	"/opt/vision-index/clip-vit-b32.tokenizer.json" \
	1500000

# bge-small-en-v1.5, fp32: card meaning vectors and a search's words
# (workers/ai-image-video/src/text-embed.mjs, embed-cards.mjs). The same two files a
# browser tab loads (packages/openreel-ui/services/browser-text-embed), at one
# revision and checked by SHA-256 (lib/text-embed/shared/recipe.ts
# TEXT_EMBED_FILES), so a box and a tab make the same vectors.
BGE_REPO="https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a"
fetch \
	"${BGE_REPO}/onnx/model.onnx" \
	"/opt/vision-index/bge-small-en-v1.5.onnx" \
	133000000
fetch \
	"${BGE_REPO}/vocab.txt" \
	"/opt/vision-index/bge-small-en-v1.5.vocab.txt" \
	230000
# A file that fails its checksum is removed, so the next run (load-after-boot.sh
# retries this script) fetches it again instead of keeping a bad copy.
for want in \
	"828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35  /opt/vision-index/bge-small-en-v1.5.onnx" \
	"07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3  /opt/vision-index/bge-small-en-v1.5.vocab.txt"; do
	if ! echo "$want" | sha256sum -c -; then
		rm -f "${want#*  }"
		echo "[vision-bake] checksum mismatch, removed: ${want#*  }" >&2
		exit 1
	fi
done

# Faces: YuNet (OpenCV Zoo, MIT) finds them and AuraFace v1 (Apache 2.0)
# makes their vectors. Only glintr100.onnx is taken from the AuraFace
# repository; its other files are InsightFace's. The same two files, at the
# same revisions, a browser tab loads (lib/source-vision/shared/models.ts).
fetch \
	"https://huggingface.co/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx" \
	"/opt/vision-index/yunet.onnx" \
	200000
fetch \
	"https://huggingface.co/fal/AuraFace-v1/resolve/af6d057c9b0ec4071d4c49c80e3539258798b609/glintr100.onnx" \
	"/opt/vision-index/auraface.onnx" \
	250000000
echo "a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60  /opt/vision-index/auraface.onnx" | sha256sum -c -
echo "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4  /opt/vision-index/yunet.onnx" | sha256sum -c -
echo "[vision-bake] face models ready"
