"""Keep FLAX_WEIGHTS_NAME importable whichever custom node ComfyUI loads first.

ComfyUI loads custom nodes in os.listdir order, which differs from box to box,
so the patch in __init__.py cannot rely on this folder's name. ComfyUI runs every
prestartup_script.py before it loads any node, which fixes the order here.

transformers 5.x dropped FLAX_WEIGHTS_NAME; older diffusers still import it.
"""

from __future__ import annotations

try:
	import transformers.utils as _tu

	if not hasattr(_tu, "FLAX_WEIGHTS_NAME"):
		_tu.FLAX_WEIGHTS_NAME = "flax_model.msgpack"
except Exception:
	pass
