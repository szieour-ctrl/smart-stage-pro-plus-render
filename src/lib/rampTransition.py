"""Speed-ramp joins for Room Reveal scenes (the Spotlight Reel transitions).

Writes one clip from segments: --seg PATH FRAMES JOIN, in order. JOIN is how the
segment is entered: cut, zoom or swipe. The outgoing side is the last frame already
written (frozen); the incoming segment keeps playing underneath the transition, so
no time is added. Streams frame by frame to keep memory flat on Railway.
"""
import argparse
import subprocess
import sys

import cv2
import numpy as np

SECONDS = {"zoom": 0.30, "swipe": 0.28}
ZOOM_PEAK = 0.55


def zoom(im, z):
    h, w = im.shape[:2]
    m = np.float32([[z, 0, (1 - z) * w / 2], [0, z, (1 - z) * h / 2]])
    return cv2.warpAffine(im, m, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)


def radial(im, z0, z1, samples=12):
    acc = np.zeros(im.shape, np.uint16)
    for z in np.linspace(z0, z1, samples):
        acc += zoom(im, float(z))
    return (acc // samples).astype(np.uint8)


def zoom_join(out, inc, k, n):
    half = n // 2
    if k < half:  # accelerate into the outgoing frame
        return radial(out, 1 + ZOOM_PEAK * (k / half) ** 3, 1 + ZOOM_PEAK * ((k + 1) / half) ** 3)
    j, rest = k - half, n - half  # decelerate out of the incoming shot
    return radial(inc, 1 + ZOOM_PEAK * (1 - j / rest) ** 3, 1 + ZOOM_PEAK * (1 - (j + 1) / rest) ** 3)


def ease(u):
    return 4 * u ** 3 if u < 0.5 else 1 - (-2 * u + 2) ** 3 / 2


def swipe_join(out, inc, k, n):
    w = out.shape[1]
    u, step = (k + 1) / (n + 1), 0.5 / (n + 1)
    x = int(round(ease(u) * w))
    velocity = (ease(min(u + step, 1)) - ease(max(u - step, 0))) * w
    frame = np.concatenate([out, inc], axis=1)[:, x:x + w].copy()
    blur = int(velocity * 0.6)
    return cv2.blur(frame, (blur, 1), borderType=cv2.BORDER_REFLECT) if blur > 1 else frame


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seg", nargs=3, action="append", required=True, metavar=("PATH", "FRAMES", "JOIN"))
    ap.add_argument("--fps", type=int, required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    writer, last = None, None
    for path, count, join in args.seg:
        cap = cv2.VideoCapture(path)
        current = None
        n = max(2, round(SECONDS[join] * args.fps)) if join != "cut" else 0
        outgoing = last
        for i in range(int(count)):
            ok, frame = cap.read()
            if ok:
                current = frame
            if current is None:
                sys.exit(f"no frames in {path}")
            out = current
            if i < n and outgoing is not None:
                out = (zoom_join if join == "zoom" else swipe_join)(outgoing, current, i, n)
            if writer is None:
                h, w = out.shape[:2]
                writer = subprocess.Popen(
                    ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}",
                     "-r", str(args.fps), "-i", "-", "-vf", "format=yuv420p", "-c:v", "libx264",
                     "-preset", "veryfast", "-crf", "20", args.out],
                    stdin=subprocess.PIPE)
            writer.stdin.write(out.tobytes())
            last = out
        cap.release()
    writer.stdin.close()
    if writer.wait() != 0:
        sys.exit("ffmpeg failed while writing the ramp clip")


if __name__ == "__main__":
    main()
