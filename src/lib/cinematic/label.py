"""Disclosure label, composited on the finished frame after all motion, wipes, blur and shutters.

Approved artwork (white Cormorant italic), no oval or panel, shadow cut from the letters themselves
(ADV-002 overlay "option E"). 16:9 width is 22.5% of the frame; the position matches today's production video badge.
"""
import os
import cv2
import numpy as np

_BADGES = os.path.join(os.path.dirname(__file__), "..", "..", "assets", "badges")
FILES = {
    "enhanced": "digitally_enhanced.png",
    "enhanced_recomposed": "digitally_enhanced_ai_recomposed.png",
}
WIDTH_FRAC, LEFT_FRAC, BOTTOM_FRAC = 0.225, 0.02, 0.04
SHADOW_STRENGTH, SHADOW_BLUR = 0.85, 0.03


class Label:
    def __init__(self, kind, ow, oh):
        badge = cv2.imread(os.path.join(_BADGES, FILES[kind]), cv2.IMREAD_UNCHANGED)
        if badge is None or badge.shape[2] != 4:
            raise RuntimeError("disclosure artwork missing for " + kind)
        bw = int(ow * WIDTH_FRAC)
        bh = int(round(badge.shape[0] * bw / badge.shape[1]))
        badge = cv2.resize(badge, (bw, bh), interpolation=cv2.INTER_LANCZOS4)
        pad = int(bw * 0.12)
        x, y = int(ow * LEFT_FRAC), oh - int(round(oh * BOTTOM_FRAC)) - bh
        x0, y0 = max(x - pad, 0), max(y - pad, 0)
        x1, y1 = min(x + bw + pad, ow), min(y + bh + pad, oh)
        alpha = np.zeros((y1 - y0, x1 - x0), np.float32)
        color = np.zeros((y1 - y0, x1 - x0, 3), np.float32)
        alpha[y - y0:y - y0 + bh, x - x0:x - x0 + bw] = badge[..., 3] / 255.0
        color[y - y0:y - y0 + bh, x - x0:x - x0 + bw] = badge[..., :3]
        drop = np.float32([[1, 0, 0], [0, 1, max(1, round(bw * 0.006))]])
        shadow = cv2.warpAffine(alpha, drop, (x1 - x0, y1 - y0))
        shadow = cv2.GaussianBlur(shadow, (0, 0), max(1.2, bw * SHADOW_BLUR)) * SHADOW_STRENGTH
        self.box = (x0, y0, x1, y1)
        self.keep = ((1 - shadow) * (1 - alpha))[..., None]
        self.add = color * alpha[..., None]

    def __call__(self, frame):
        x0, y0, x1, y1 = self.box
        region = frame[y0:y1, x0:x1].astype(np.float32)
        frame[y0:y1, x0:x1] = np.clip(region * self.keep + self.add + 0.5, 0, 255).astype(np.uint8)
        return frame
