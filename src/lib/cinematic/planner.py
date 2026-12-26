"""Turns a subscriber's ordered photos into a scene plan for render.py. Pure and deterministic.

item = {"image", "original", "pair_verified", "room", "disclosure", "features", "light",
        "ai": bool, "style": override or None, "reveal": False to switch it off,
        "narration_seconds": recorded length of this scene's line, or None, "clip": path once generated}

Order is kept as given; ordering the photos (Auto Order) and finding features (Vision) happen upstream.
"""
import styles as S

MAX_SCENES = 30
NARRATION_AIR = 0.6  # breathing room around a narrated line; a starting value
ROTATION = ("kb_zoom", "split_open", "four_move", "diagonal_snap", "bloom", "wipe_zoom", "half_half")
NO_WIPE = ("four_move",)  # never shows the original, so it is not a Room Reveal


def _seconds(style, item):
    spoken = item.get("narration_seconds")
    wanted = S.STYLES[style][0] if not spoken else spoken + NARRATION_AIR
    return round(max(wanted, S.minimum_seconds(style, style == "ai_zoom")), 2)


def _scene(item, style, reveal):
    return {
        "style": style,
        "seconds": _seconds(style, item),
        "image": item["image"],
        "original": item.get("original") if reveal else None,
        "clip": item.get("clip") if style == "ai_zoom" else None,
        "disclosure": item["disclosure"],
        "features": item.get("features"),
        "light": item.get("light"),
    }


def _pick(turn, reveal, previous):
    for step in range(len(ROTATION)):
        style = ROTATION[(turn + step) % len(ROTATION)]
        if style == previous or (reveal and style in NO_WIPE) or (not reveal and S.STYLES[style][1]):
            continue
        return style, turn + step + 1
    raise ValueError("no style fits this photo")


def plan(items):
    if not 1 <= len(items) <= MAX_SCENES:
        raise ValueError("a plan has 1 to %d scenes" % MAX_SCENES)
    scenes, revealed, turn, previous = [], set(), 0, None
    for index, item in enumerate(items):
        room = item.get("room") or "photo-%d" % index
        reveal = bool(item.get("original") and item.get("pair_verified")
                      and item.get("reveal", True) and room not in revealed)
        override = item.get("style")
        if item.get("ai"):
            style = "ai_zoom"
        elif override:
            if override not in S.STYLES or override == "ai_zoom":
                raise ValueError("unknown style %r" % override)
            if S.STYLES[override][1] and not reveal:
                raise ValueError(override + " needs a verified original and enhanced pair")
            style = override
        else:
            style, turn = _pick(turn, reveal, previous)
        reveal = reveal and style not in NO_WIPE
        if reveal:
            revealed.add(room)
        scenes.append(_scene(item, style, reveal))
        previous = style
    return {"scenes": scenes}


def reject_clip(scene_plan, index):
    """Subscriber turned down an AI clip: same photo and length of story, camera moves only, no new generation."""
    scene = scene_plan["scenes"][index]
    if scene["style"] != "ai_zoom":
        raise ValueError("scene %d has no AI clip" % index)
    changed = dict(scene, style="kb_zoom", clip=None)
    changed["seconds"] = max(scene["seconds"], S.minimum_seconds("kb_zoom", False))
    scenes = list(scene_plan["scenes"])
    scenes[index] = changed
    return {**scene_plan, "scenes": scenes}
