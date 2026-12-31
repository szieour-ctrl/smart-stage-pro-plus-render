#!/usr/bin/env python3
"""Renders a scene plan to one silent 16:9 MP4.  usage: render.py plan.json out.mp4

plan = {"fps":30, "width":1920, "height":1080, "scenes":[{
  "style": "ai_zoom", "seconds": 7, "image": "final.jpg", "original": "before.jpg" | null,
  "clip": "kling3s.mp4" | null, "disclosure": "enhanced" | "enhanced_recomposed" | "none",
  "features": [[cx, cy, zoom], ...], "light": [x, y], "shutter": null, "direction": 1 }]}

The engine renders what the plan says. Choosing styles and focal points is the planner's job.
"""
import json
import os
import subprocess
import sys

import cv2

sys.path.insert(0, os.path.dirname(__file__))
import engine as E  # noqa: E402
import styles as S  # noqa: E402
from label import FILES, Label  # noqa: E402

OPEN_FRAMES = 5


def _read(path):
    img = cv2.imread(path)  # applies EXIF rotation
    if img is None:
        raise ValueError("cannot read image " + os.path.basename(path))
    return img


class Clip:
    """The AI clip, played at its own speed: output time picks the source frame."""

    def __init__(self, path, ow, oh):
        cap = cv2.VideoCapture(path)
        self.fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
        self.frames = []
        while len(self.frames) < int(round(S.AI_SECONDS * self.fps)):
            ok, frame = cap.read()
            if not ok:
                break
            self.frames.append(frame)
        cap.release()
        if len(self.frames) < int(S.AI_SECONDS * self.fps) - 2:
            raise ValueError("AI clip is shorter than 3 seconds")
        self.ow, self.oh = ow, oh

    def at(self, t):
        frame = self.frames[min(int(t * self.fps + 1e-6), len(self.frames) - 1)]
        return E.view(frame, S.FULL, self.ow, self.oh)


def check(scene):
    style = scene.get("style")
    if style not in S.STYLES:
        raise ValueError("unknown style %r" % style)
    if S.STYLES[style][1] and not scene.get("original"):
        raise ValueError(style + " needs a verified original and enhanced pair")
    if scene.get("clip") and style != "ai_zoom" and not scene.get("style_after_clip"):
        raise ValueError("an AI clip belongs to the ai_zoom style, or to a style the subscriber picked to follow it")
    if style == "ai_zoom" and not scene.get("clip"):
        raise ValueError("ai_zoom needs its 3 second clip")
    if scene.get("disclosure") not in list(FILES) + ["none"]:
        raise ValueError("every scene must state its disclosure")
    if scene.get("shutter") not in (None,) + E.SHUTTERS:
        raise ValueError("unknown shutter %r" % scene.get("shutter"))


def original_tag(frame, alpha):
    """Black "Original" tag, top left, fading in on the before photo."""
    scale = frame.shape[1] / 1920
    (tw, th), _ = cv2.getTextSize("Original", cv2.FONT_HERSHEY_SIMPLEX, 1.3 * scale, max(1, int(3 * scale)))
    pad, x, y = int(20 * scale), int(32 * scale), int(32 * scale)
    tagged = frame.copy()
    cv2.rectangle(tagged, (x, y), (x + tw + 2 * pad, y + th + 2 * pad), (0, 0, 0), -1)
    cv2.putText(tagged, "Original", (x + pad, y + pad + th), cv2.FONT_HERSHEY_SIMPLEX, 1.3 * scale,
                (255, 255, 255), max(1, int(3 * scale)), cv2.LINE_AA)
    return cv2.addWeighted(tagged, alpha, frame, 1 - alpha, 0)


def assign_shutters(scenes):
    """Fill in shutter looks: a style's own look first, otherwise the next of the five. Neighbours differ."""
    looks, turn, previous = [], 0, None
    for scene in scenes:
        look = scene.get("shutter") or S.STYLES[scene["style"]][2]
        if not scene.get("shutter") and (look is None or look == previous):
            while True:
                look = E.SHUTTERS[turn % len(E.SHUTTERS)]
                turn += 1
                if look != previous:
                    break
        looks.append(look)
        previous = look
    return looks


def scene_frames(scene, fps, ow, oh):
    """Yields (frame, shows_enhanced) for one scene, without shutter or label."""
    style = scene["style"]
    after = _read(scene["image"])
    pair = bool(scene.get("original"))
    before = _read(scene["original"]) if pair else None
    clip = Clip(scene["clip"], ow, oh) if scene.get("clip") else None
    seconds = float(scene.get("seconds") or S.STYLES[style][0])

    raw = scene.get("features") or [[0.36, 0.52, 1.8], [0.66, 0.56, 1.8]]
    if len(raw) == 1:
        raw = [raw[0], [1 - raw[0][0], raw[0][1], raw[0][2]]]
    features = [(f[0], f[1], min(f[2], E.zoom_limit(after, f, ow))) for f in raw]
    light = scene.get("light") or (0.5, 0.42)
    start, segments, wipe = S.build(style, pair, features, scene.get("direction", 1), light)
    if pair and scene.get("reveal"):  # the subscriber's Room Reveal style; the Original holds 1.5 s
        wipe = (scene["reveal"], 1.5, 0.6, False)
    elif wipe and scene.get("reveal_hold"):  # the style's own wipe, after the same hold
        wipe = (wipe[0], scene["reveal_hold"], wipe[2], wipe[3])
    wipes = E.Wipes(ow, oh, light)
    handover = scene.get("handover") or "zoom"
    handover_seconds, hand_over = E.HANDOVERS[handover]
    if clip and scene.get("calm_zoom"):
        # Sam, Dec 30: the transition lands on the whole photo, then one unhurried zoom to the feature vision chose.
        x, y, z = features[0]
        a = (x, y, min(z, scene["calm_zoom"]))
        start = S.FULL
        segments = [(2.7, a, "smooth", True), (0.8, (a[0], a[1], a[2] * 1.04), "linear", True)]
    elif clip and handover != "zoom" and not scene.get("style_after_clip"):
        # No zoom ramp: the transition lands on its picture, which then only drifts.
        a = features[0]
        start = S.FULL if handover == "lift" else a
        end = (0.5, 0.5, 1.07) if handover == "lift" else (a[0], a[1], a[2] * 1.06)
        segments = [(2.3, end, "linear", True)]

    lead, pre = 0.0, 0.0  # seconds before the camera segments begin; camera move ahead of the AI clip
    cue = scene.get("cue_seconds")
    if clip:
        lead = S.AI_SECONDS + (wipe[1] + wipe[2] if wipe else 0.0)
        extra = seconds - max(S.STYLES[style][0], lead + sum(x[0] for x in segments) + S.SHUTTER_SECONDS)
        ramp = segments[0][0] if handover == "zoom" and not scene.get("calm_zoom") else 0.0  # the move from the clip onto the feature
        wanted = extra * 0.5 if cue is None else cue - lead - ramp
        if extra > 0.5 and not scene.get("open_on_clip"):
            pre = min(max(wanted, 0.0), extra)
        if pre < 0.5:
            pre = 0.0
        lead += pre
    camera_seconds = seconds - lead - S.SHUTTER_SECONDS
    if clip and scene.get("style_after_clip"):
        # Scene lengths leave the style its full time; this only guards a shorter scene.
        total = sum(x[0] for x in segments)
        if total > camera_seconds:
            segments = [(x[0] * camera_seconds / total, x[1], x[2], x[3]) for x in segments]
    segments = S.extend(segments, camera_seconds, features[1])
    at = None if cue is None or clip else (S.cue_window(start, segments, features[0]), cue)
    keys, t = [(0.0, start, "linear")], 0.0
    for length, cam, ease in S.timed(segments, camera_seconds, at):
        t += length
        keys.append((t, cam, ease))
    opening = [(0.0, (0.5 - 0.06 * scene.get("direction", 1), 0.5, 1.12), "linear"), (pre, S.FULL, "smooth")]

    for i in range(int(round(seconds * fps))):
        now = i / fps
        if clip and now < pre:  # open on the room before the AI clip begins
            yield E.moving(before if wipe else after, opening, now, fps, ow, oh), not wipe
            continue
        if clip and now < lead:
            wipe_len = wipe[2] if wipe else 0.0
            wipe_start = wipe[1] if wipe else 0.0
            u = 1.0 if not wipe else E.clamp01((now - pre - wipe_start) / wipe_len)
            if u <= 0:
                yield E.view(before, S.FULL, ow, oh), False
            elif u < 1:
                mask = wipes.mask(wipe[0], E.EASE["smooth"](u))
                yield E.wipe(E.view(before, S.FULL, ow, oh), clip.at(0), mask), bool(mask.any())
            else:
                yield clip.at(now - (lead - S.AI_SECONDS)), True
            continue
        local = now - lead
        if clip:
            # the clip's last frame ramps into the full-resolution photo, then on to the feature
            frame = E.moving(after, keys, local, fps, ow, oh)
            u = local / handover_seconds
            if u < 1:
                frame = hand_over(clip.at(S.AI_SECONDS), frame, u)
            yield frame, True
            continue
        if not wipe:
            yield E.moving(after, keys, local, fps, ow, oh), True
            continue
        kind, w_start, w_len, holds = wipe
        if holds:  # half and half: go to the middle, hold, snap across
            u = 0.5 * E.EASE["out"](E.clamp01((now - w_start) / 0.6))
            u += 0.5 * E.EASE["ramp"](E.clamp01((now - (w_start + w_len - 0.35)) / 0.35))
        else:
            u = E.EASE["smooth"](E.clamp01((now - w_start) / w_len))
        if u <= 0:
            yield E.moving(before, keys, local, fps, ow, oh), False
        elif u >= 1:
            yield E.moving(after, keys, local, fps, ow, oh), True
        else:
            mask = wipes.mask(kind, u)
            frame = E.wipe(E.moving(before, keys, local, fps, ow, oh), E.moving(after, keys, local, fps, ow, oh), mask)
            yield frame, bool(mask.any())


def render(plan, out):
    scenes = plan.get("scenes") or []
    if not 1 <= len(scenes) <= 30:
        raise ValueError("a plan has 1 to 30 scenes")
    for scene in scenes:
        check(scene)
    fps, ow, oh = int(plan.get("fps", 30)), int(plan.get("width", 1920)), int(plan.get("height", 1080))
    looks = assign_shutters(scenes)
    labels = {}
    ff = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "%dx%d" % (ow, oh),
         "-r", str(fps), "-i", "-", "-c:v", "libx264", "-preset", "fast", "-crf", "19", "-threads", "2",
         "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], stdin=subprocess.PIPE)
    total, report = 0, []
    try:
        for n, scene in enumerate(scenes):
            count = int(round(float(scene.get("seconds") or S.STYLES[scene["style"]][0]) * fps))
            close_frames = int(round(S.SHUTTER_SECONDS * fps))
            kind = scene["disclosure"]
            if kind != "none" and kind not in labels:
                labels[kind] = Label(kind, ow, oh)
            for i, (frame, enhanced) in enumerate(scene_frames(scene, fps, ow, oh)):
                left = count - 1 - i
                if left < close_frames and (n < len(scenes) - 1 or scene.get("shutter_out")):
                    u = E.clamp01((close_frames - left) / close_frames)
                    frame = E.shutter(frame, looks[n], u * u * (3 - 2 * u), False)
                elif (n > 0 or scene.get("shutter_in")) and i < OPEN_FRAMES:
                    u = 1 - (i + 1) / (OPEN_FRAMES + 1)
                    frame = E.shutter(frame, scene.get("shutter_in") or looks[n - 1], u * u * (3 - 2 * u), True)
                if enhanced and kind != "none":
                    frame = labels[kind](frame)
                elif not enhanced and scene.get("original_tag"):
                    frame = original_tag(frame, E.clamp01((i + 1) / (0.4 * fps)))
                ff.stdin.write(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB).tobytes())
                total += 1
            report.append({"style": scene["style"], "frames": count, "shutter": looks[n] if n < len(scenes) - 1 else None})
    except BaseException:
        ff.stdin.close()
        ff.wait()
        if os.path.exists(out):
            os.remove(out)
        raise
    ff.stdin.close()
    if ff.wait() != 0:
        raise RuntimeError("ffmpeg failed")
    return {"frames": total, "fps": fps, "seconds": total / fps, "scenes": report}


if __name__ == "__main__":
    try:
        with open(sys.argv[1]) as fh:
            print(json.dumps(render(json.load(fh), sys.argv[2])))
    except ValueError as err:
        print(str(err), file=sys.stderr)
        sys.exit(2)
