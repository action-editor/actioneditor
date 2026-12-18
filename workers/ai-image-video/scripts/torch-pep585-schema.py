# Torch 2.6 infer_schema only registers typing.List / typing.Optional.
# comfy-kitchen 0.2.x annotates with PEP 585/604 (list[int], float | None),
# which crashes ComfyUI import. Alias the builtin forms onto the typing ones.
import types
import typing

try:
	from torch._library.infer_schema import SUPPORTED_PARAM_TYPES
except Exception:
	SUPPORTED_PARAM_TYPES = None

if SUPPORTED_PARAM_TYPES is not None:
	pairs = [
		(list[int], typing.List[int]),
		(list[bool], typing.List[bool]),
		(list[float], typing.List[float]),
		(list[str], typing.List[str]),
		(int | None, typing.Optional[int]),
		(float | None, typing.Optional[float]),
		(bool | None, typing.Optional[bool]),
		(str | None, typing.Optional[str]),
	]
	for src, dst in pairs:
		if src not in SUPPORTED_PARAM_TYPES and dst in SUPPORTED_PARAM_TYPES:
			SUPPORTED_PARAM_TYPES[src] = SUPPORTED_PARAM_TYPES[dst]
	# typing.Optional[list[int]] etc. if both halves exist
	for inner_src, inner_dst in (
		(list[int], typing.List[int]),
		(list[bool], typing.List[bool]),
	):
		src = typing.Optional[inner_src]
		dst = typing.Optional[inner_dst]
		if src not in SUPPORTED_PARAM_TYPES and dst in SUPPORTED_PARAM_TYPES:
			SUPPORTED_PARAM_TYPES[src] = SUPPORTED_PARAM_TYPES[dst]
