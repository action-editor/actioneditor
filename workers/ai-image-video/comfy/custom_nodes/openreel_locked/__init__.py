"""Stable class_type aliases for locked OpenReel workflows.

Upstream Wan node names churn. Locked JSON in
comfy/workflows/ always uses these names; this pack binds them onto whatever
is installed, or a stub that fails with a clear missing-node list.
"""

from .nodes import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]
