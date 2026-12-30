"""Frame primitives for the choreographed scene engine: framing, zoom limit, camera paths,
motion blur, wipes and the five shutter looks. Pure library: no network, no production imports.
Speed-ramp easing follows ADV-002 engine/cinematic.py (velocity profiles with no dead stop)."""
import math
import cv2
import numpy as np

SHUTTERS = ("iris", "vertical", "side", "two_blade", "flash")
BLADES = 7

# Largest pixel enlargement allowed (output pixels per source pixel). Soft photos get less.
# Starting values, to be tuned against real listing photography.
UPSCALE_SHARP, UPSCALE_SOFT = 1.8, 1.3
SHARP_VAR, SOFT_VAR = 120.0, 25.0
MAX_ZOOM = 2.2  # the range used in the approved sample renders


def _smooth(u):
    return u * u * (3 - 2 * u)


EASE = {
    "linear": lambda u: u,
    "smooth": _smooth,
    "ramp": lambda u: 16 * u ** 5 if u < 0.5 else 1 - 16 * (1 - u) ** 5,
    "out": lambda u: 1 - (1 - u) ** 4,
}


def clamp01(u):
    return min(max(u, 0.0), 1.0)


def max_share(img, ow, oh):
    """Widest window (share of source width) that fits the output shape inside the image."""
    h, w = img.shape[:2]
    return min(1.0, (h / w) * (ow / oh))


def zoom_limit(img, focus, ow):
    """Zoom limit for one photo and focal point, from resolution and local sharpness."""
    h, w = img.shape[:2]
    half_w, half_h = w // 6, h // 6
    cx = int(min(max(focus[0] * w, half_w), w - half_w))
    cy = int(min(max(focus[1] * h, half_h), h - half_h))
    patch = img[cy - half_h:cy + half_h, cx - half_w:cx + half_w]
    gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    t = clamp01((var - SOFT_VAR) / (SHARP_VAR - SOFT_VAR))
    upscale = UPSCALE_SOFT + (UPSCALE_SHARP - UPSCALE_SOFT) * t
    return max(1.0, min(MAX_ZOOM, w * upscale / ow))


def view(img, cam, ow, oh):
    """cam = (cx, cy, zoom) in image fractions; zoom 1 is the widest framing. Never leaves the image."""
    h, w = img.shape[:2]
    share = max_share(img, ow, oh) / max(cam[2], 1.0)
    ww = w * share
    wh = ww * oh / ow
    x = min(max(cam[0] * w - ww / 2, 0), w - ww)
    y = min(max(cam[1] * h - wh / 2, 0), h - wh)
    z = ow / ww
    matrix = np.float32([[z, 0, -x * z], [0, z, -y * z]])
    return cv2.warpAffine(img, matrix, (ow, oh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def path(keys, t):
    """keys = [(time, cam, ease_into)] in seconds. Zoom moves geometrically."""
    if t <= keys[0][0]:
        return keys[0][1]
    for (t0, a, _), (t1, b, ease) in zip(keys, keys[1:]):
        if t <= t1:
            u = EASE[ease]((t - t0) / (t1 - t0))
            return (a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] * (b[2] / a[2]) ** u)
    return keys[-1][1]


def moving(img, keys, t, fps, ow, oh):
    """Frame at time t with motion blur in proportion to camera speed."""
    a, b = path(keys, t - 0.5 / fps), path(keys, t + 0.5 / fps)
    speed = max(abs(b[0] - a[0]) * b[2], abs(b[1] - a[1]) * b[2], abs(b[2] - a[2]) / b[2]) * ow
    samples = int(min(max(speed / 6, 1), 12))
    if samples == 1:
        return view(img, path(keys, t), ow, oh)
    acc = np.zeros((oh, ow, 3), np.float32)
    for i in range(samples):
        cv2.accumulate(view(img, path(keys, t + ((i + 0.5) / samples - 0.5) / fps), ow, oh), acc)
    return cv2.convertScaleAbs(acc, alpha=1 / samples)


class Wipes:
    def __init__(self, ow, oh, light=(0.5, 0.42)):
        self.ow, self.oh, self.light = ow, oh, light
        self.y, self.x = np.mgrid[0:oh, 0:ow].astype(np.float32)

    def mask(self, kind, u):
        ow, oh, x, y = self.ow, self.oh, self.x, self.y
        if kind == "left_right":
            m = x < u * (ow + 2)
        elif kind == "right_left":
            m = x > ow - u * (ow + 2)
        elif kind == "smooth_left":  # soft edge travelling right to left
            soft = ow * 0.25
            return np.clip((x - (ow - u * (ow + soft))) / soft, 0, 1)
        elif kind == "split":
            m = np.abs(x - ow / 2) < u * (ow / 2 + 2)
        elif kind == "diagonal":
            m = x + 0.6 * (oh - y) < u * (ow + 0.6 * oh + 4)
        elif kind == "bloom":
            cx, cy = self.light[0] * ow, self.light[1] * oh
            reach = max(math.hypot(px - cx, py - cy) for px in (0, ow) for py in (0, oh)) + 4
            m = (x - cx) ** 2 + (y - cy) ** 2 < (u * reach) ** 2
        else:
            raise ValueError("unknown wipe " + kind)
        return m.astype(np.uint8)


def wipe(before, after, mask):
    if mask.dtype != np.uint8:  # soft wipe: blend by weight
        m = mask[..., None]
        return (before * (1 - m) + after * m + 0.5).astype(np.uint8)
    out = before.copy()
    cv2.copyTo(after, mask, out)
    kernel = np.ones((5, 5), np.uint8)
    edge = cv2.morphologyEx(mask, cv2.MORPH_GRADIENT, kernel)
    out[edge > 0] = 255
    return out


def _iris(frame, closed, turn):
    h, w = frame.shape[:2]
    opening = 1 - closed
    centre = np.array([w / 2, h / 2])
    radius = math.hypot(w, h) / 2 / math.cos(math.pi / BLADES) * opening
    angle = turn + np.arange(BLADES) * 2 * math.pi / BLADES
    pts = centre + radius * np.stack([np.cos(angle), np.sin(angle)], 1)
    hole = np.zeros((h, w), np.uint8)
    if opening > 0:
        cv2.fillConvexPoly(hole, pts.astype(np.int32), 255, cv2.LINE_AA)
    blades = np.full_like(frame, 10)
    for i in range(BLADES):
        a, b = pts[i], pts[(i + 1) % BLADES]
        d = (b - a) / max(np.linalg.norm(b - a), 1)
        start = b if opening > 0 else centre
        end = b + d * w if opening > 0 else centre + w * np.array([math.cos(angle[i]), math.sin(angle[i])])
        cv2.line(blades, (int(start[0]), int(start[1])), (int(end[0]), int(end[1])), (62, 62, 62), 3, cv2.LINE_AA)
    m = hole[..., None].astype(np.float32) / 255
    return (frame * m + blades * (1 - m) + 0.5).astype(np.uint8)


def shutter(frame, look, closed, opening_side):
    """closed: 0 = open, 1 = fully shut. opening_side reverses the travel on the way back open."""
    if closed <= 0:
        return frame
    h, w = frame.shape[:2]
    if look == "iris":
        return _iris(frame, closed, 0.35 + (0.09 if opening_side else -0.09))
    if look == "flash":
        k = float(closed ** 1.6)
        return cv2.addWeighted(frame, 1 - k, np.full_like(frame, 255), k, 0)
    out = frame.copy()
    if look == "two_blade":
        band = h if closed >= 1 else int(round(closed * h / 2))
        out[:band] = 10
        out[h - band:] = 10
    elif look == "vertical":
        band = int(round(closed * h))
        if opening_side:
            out[h - band:] = 10
        else:
            out[:band] = 10
    elif look == "side":
        band = int(round(closed * w))
        if opening_side:
            out[:, w - band:] = 10
        else:
            out[:, :band] = 10
    else:
        raise ValueError("unknown shutter " + look)
    return out


def _zoom(img, s):
    h, w = img.shape[:2]
    matrix = np.float32([[s, 0, (1 - s) * w / 2], [0, s, (1 - s) * h / 2]])
    return cv2.warpAffine(img, matrix, (w, h), borderMode=cv2.BORDER_REFLECT)


def radial_handover(outgoing, incoming, u, strength=0.8, samples=8, span=1 / 14):
    """Zoom-blur ramp from one picture to the next, u in 0..1. Avoids a double-exposed dissolve."""
    acc = np.zeros(outgoing.shape, np.float32)
    for k in range(samples):
        v = clamp01(u + (k / (samples - 1) - 0.5) * span)
        img, depth = (outgoing, v) if v <= 0.5 else (incoming, 1 - v)
        cv2.accumulate(_zoom(img, 1 + strength * (depth / 0.5) ** 3), acc)
    return cv2.convertScaleAbs(acc, alpha=1 / samples)


def whip(outgoing, incoming, u, axis=1, sign=1, samples=16):
    """Fast pan from one picture to the next with motion blur. axis 1 = sideways, 0 = up and down."""
    h, w = outgoing.shape[:2]
    size = w if axis else h
    strip = np.concatenate([outgoing, incoming] if sign > 0 else [incoming, outgoing], axis=axis)
    acc = np.zeros(outgoing.shape, np.float32)
    for k in range(samples):
        v = _smooth(clamp01(u + (k / (samples - 1) - 0.5) / 10))
        off = v * size if sign > 0 else size - v * size
        m = np.float32([[1, 0, -off * axis], [0, 1, -off * (1 - axis)]])
        cv2.accumulate(cv2.warpAffine(strip, m, (w, h), borderMode=cv2.BORDER_REFLECT), acc)
    return cv2.convertScaleAbs(acc, alpha=1 / samples)


def defocus(outgoing, incoming, u):
    """Soften, change picture while soft, sharpen."""
    soft = float(np.sin(np.pi * clamp01(u)) ** 2)
    mix = float(_smooth(clamp01((u - 0.35) / 0.3)))
    frame = cv2.addWeighted(outgoing, 1 - mix, incoming, mix, 0)
    if soft > 0.002:
        frame = cv2.convertScaleAbs(cv2.GaussianBlur(frame, (0, 0), 34 * soft * frame.shape[1] / 1920), alpha=1 + 0.1 * soft)
    return frame


# How an AI clip hands over to the still photo: name -> (seconds, function)
HANDOVERS = {
    "zoom": (0.47, lambda a, b, u: radial_handover(a, b, u)),
    "swipe": (0.45, lambda a, b, u: whip(a, b, u, 1, -1)),
    "defocus": (0.8, defocus),
    "lift": (0.45, lambda a, b, u: whip(a, b, u, 0, 1)),
}
