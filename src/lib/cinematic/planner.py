"""Choreographs a whole property: one scene per photo, in the order given. Pure and deterministic.

item = {"image", "original", "pair_verified", "room", "disclosure", "light",
        "features": [[cx, cy, zoom]] or "boxes": [[x, y, w, h]] (most important first),
        "ai": True / False (subscriber's choice) or None (planner may propose), "ai_score": 0-10,
        "style": override, "reveal": False to switch it off, "clip": path once generated,
        "narration_seconds": recorded length of this scene's line, "cue_seconds": when the line
        names the main feature (from the start of the line), "tail_seconds": extra air at the end}

Photo order (Auto Order) and feature finding (vision) happen upstream.
usage: planner.py request.json   ({"items": [...], "ai_limit": 0, "reject": [indexes]}) -> plan on stdout
"""
import json
import sys

import os

sys.path.insert(0, os.path.dirname(__file__))
import styles as S  # noqa: E402

MAX_SCENES = 30
VOICE_LEAD = 0.3      # the line starts just after the shutter opens
NARRATION_AIR = 0.6   # lead plus a short tail; a starting value
AI_MIN_SCORE = 6
ROTATION = ("kb_zoom", "split_open", "feature_four", "diagonal_snap", "bloom", "wipe_zoom", "half_half")
OPENING = ("feature_four", "kb_zoom")
CLOSING = ("bloom", "feature_four")
NO_WIPE = ("feature_four",)  # never shows the original, so it is not a Room Reveal


def framing(box, width, height):
    """(cx, cy, zoom) that holds a feature box with some room around it, for a 16:9 frame."""
    x, y, w, h = box
    widest = min(1.0, (height / width) * (16 / 9))
    needed = max(w, h * (height / width) * (16 / 9)) * 1.3
    zoom = min(max(widest / max(needed, 1e-3), 1.15), 2.2)
    return [round(x + w / 2, 4), round(y + h / 2, 4), round(zoom, 3)]


def _features(item):
    if item.get("features") or not item.get("boxes"):
        return item.get("features")
    import cv2
    img = cv2.imread(item["image"])
    if img is None:
        raise ValueError("cannot read image " + os.path.basename(item["image"]))
    height, width = img.shape[:2]
    return [framing(box, width, height) for box in item["boxes"]]


def propose_ai(items, limit):
    """Indexes that get AI Motion: the subscriber's own picks, then the strongest photos, spread out."""
    chosen = {i for i, item in enumerate(items) if item.get("ai") is True}
    room_left = max(0, limit - len(chosen))
    open_to_us = [i for i, item in enumerate(items)
                  if item.get("ai") is None and not item.get("style") and item.get("ai_score", 0) >= AI_MIN_SCORE]
    for i in sorted(open_to_us, key=lambda i: (-items[i]["ai_score"], i)):
        if not room_left:
            break
        if i - 1 not in chosen and i + 1 not in chosen:
            chosen.add(i)
            room_left -= 1
    return chosen


def _seconds(style, item):
    spoken = item.get("narration_seconds")
    wanted = S.STYLES[style][0] if not spoken else spoken + NARRATION_AIR
    wanted = max(wanted, S.minimum_seconds(style, style == "ai_zoom"))
    cue = item.get("cue_seconds")
    if cue is not None and style != "ai_zoom":  # a late feature name must not be cut off by the next move
        wanted = max(wanted, S.seconds_for_cue(style, cue + VOICE_LEAD))
    return round(wanted + item.get("tail_seconds", 0), 2)


def _pick(index, count, reveal, history):
    """The least used style that fits and was not used in the last two scenes."""
    fits = [s for s in ROTATION
            if not (reveal and s in NO_WIPE) and (reveal or not S.STYLES[s][1]) and s not in history[-2:]]
    preferred = OPENING if index == 0 else CLOSING if index == count - 1 else ()
    for style in preferred:
        if style in fits:
            return style
    return min(fits, key=lambda s: (history.count(s), (ROTATION.index(s) - index) % len(ROTATION)))


def plan(items, ai_limit=0):
    if not 1 <= len(items) <= MAX_SCENES:
        raise ValueError("a plan has 1 to %d scenes" % MAX_SCENES)
    with_ai = propose_ai(items, ai_limit)
    scenes, revealed, history = [], set(), []
    for index, item in enumerate(items):
        room = item.get("room") or "photo-%d" % index
        reveal = bool(item.get("original") and item.get("pair_verified")
                      and item.get("reveal", True) and room not in revealed)
        override = item.get("style")
        if index in with_ai:
            style = "ai_zoom"
        elif override:
            if override not in S.STYLES or override == "ai_zoom":
                raise ValueError("unknown style %r" % override)
            if S.STYLES[override][1] and not reveal:
                raise ValueError(override + " needs a verified original and enhanced pair")
            style = override
        else:
            style = _pick(index, len(items), reveal, history)
        reveal = reveal and style not in NO_WIPE
        if reveal:
            revealed.add(room)
        cue = item.get("cue_seconds")
        scenes.append({
            "style": style,
            "seconds": _seconds(style, item),
            "image": item["image"],
            "original": item.get("original") if reveal else None,
            "clip": item.get("clip") if style == "ai_zoom" else None,
            "disclosure": item["disclosure"],
            "features": _features(item),
            "light": item.get("light"),
            "direction": 1 if index % 2 == 0 else -1,
            "cue_seconds": None if cue is None else round(cue + VOICE_LEAD, 2),
        })
        history.append(style)
    return {"scenes": scenes}


def reject_clip(scene_plan, index):
    """Subscriber turned down an AI clip: same photo and story, camera moves only, no new generation."""
    scene = scene_plan["scenes"][index]
    if scene["style"] != "ai_zoom":
        raise ValueError("scene %d has no AI clip" % index)
    changed = dict(scene, style="kb_zoom", clip=None)
    changed["seconds"] = max(scene["seconds"], S.minimum_seconds("kb_zoom", False))
    scenes = list(scene_plan["scenes"])
    scenes[index] = changed
    return {**scene_plan, "scenes": scenes}


if __name__ == "__main__":
    try:
        with open(sys.argv[1]) as fh:
            request = json.load(fh)
        result = plan(request["items"], request.get("ai_limit", 0))
        for i in request.get("reject", []):
            result = reject_clip(result, i)
        print(json.dumps(result))
    except ValueError as err:
        print(str(err), file=sys.stderr)
        sys.exit(2)
