"""What one sees out of the windows of a room that is high up, for places that cannot afford a town outside.

Needs numpy and Pillow when a view is made, and nothing at run time.
"""

from .build import View, outlook
from .plan import LOCAL, check
from .save import save

__all__ = ["LOCAL", "View", "check", "outlook", "save"]
