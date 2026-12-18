#!/usr/bin/env python3
"""CPU CLIP: pick one ambient bed id for a still. Prints a single token."""

from __future__ import annotations

import sys

LABELS = {
	"birds": "a photo of a forest garden or park with trees and birds outdoors",
	"waves": "a photo of a beach ocean shore with crashing waves and sand",
	"water": "a photo of a river lake stream fountain or waterfall, not the ocean",
	"rain": "a photo of rain wet weather or a thunderstorm",
	"street": "a photo of a city street with cars traffic or buildings",
	"room": "a close-up photo of a person indoors in a room or studio",
}


def _pick(scores: dict[str, float]) -> str:
	best = max(scores, key=scores.get)
	# Portrait / indoor default when nothing is confident.
	if scores[best] < 0.22:
		return "room"
	return best


def via_open_clip(path: str) -> str | None:
	try:
		import open_clip
		import torch
		from PIL import Image

		model, _, preprocess = open_clip.create_model_and_transforms(
			"ViT-B-32", pretrained="openai"
		)
		tokenizer = open_clip.get_tokenizer("ViT-B-32")
		model.eval()
		image = preprocess(Image.open(path).convert("RGB")).unsqueeze(0)
		text = tokenizer(list(LABELS.values()))
		with torch.no_grad():
			image_f = model.encode_image(image)
			text_f = model.encode_text(text)
			image_f = image_f / image_f.norm(dim=-1, keepdim=True)
			text_f = text_f / text_f.norm(dim=-1, keepdim=True)
			probs = (100.0 * image_f @ text_f.T).softmax(dim=-1)[0]
		return _pick({k: float(probs[i]) for i, k in enumerate(LABELS)})
	except Exception:
		return None


def via_transformers(path: str) -> str | None:
	try:
		import torch
		from PIL import Image
		from transformers import CLIPModel, CLIPProcessor

		model = CLIPModel.from_pretrained("openai/clip-vit-base-patch32")
		processor = CLIPProcessor.from_pretrained("openai/clip-vit-base-patch32")
		image = Image.open(path).convert("RGB")
		inputs = processor(
			text=list(LABELS.values()),
			images=image,
			return_tensors="pt",
			padding=True,
		)
		with torch.no_grad():
			out = model(**inputs)
			probs = out.logits_per_image.softmax(dim=1)[0]
		return _pick({k: float(probs[i]) for i, k in enumerate(LABELS)})
	except Exception:
		return None


def main() -> int:
	if len(sys.argv) < 2:
		print("usage: classify-ambient.py <image>", file=sys.stderr)
		return 2
	path = sys.argv[1]
	for fn in (via_open_clip, via_transformers):
		hit = fn(path)
		if hit:
			print(hit)
			return 0
	return 2


if __name__ == "__main__":
	raise SystemExit(main())
