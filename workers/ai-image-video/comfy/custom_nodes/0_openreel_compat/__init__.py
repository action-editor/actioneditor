"""Keep older diffusers importable.

transformers 5.x dropped FLAX_WEIGHTS_NAME; older diffusers still import it.
ComfyUI may load this node after a node that needs the name, so
prestartup_script.py is what makes it available in time. The patch below covers
an image whose runtime pack has not delivered that script yet.
"""

from __future__ import annotations

try:
	import transformers.utils as _tu

	if not hasattr(_tu, "FLAX_WEIGHTS_NAME"):
		_tu.FLAX_WEIGHTS_NAME = "flax_model.msgpack"
except Exception:
	pass

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
