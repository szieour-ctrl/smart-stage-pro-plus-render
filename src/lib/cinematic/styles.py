"""The eight approved scene styles as segment lists.

A segment is (seconds_at_target, camera_end, ease, flex). "flex" segments are holds and drifts that absorb
extra narration time; ramps, wipes, whips, the shutter and the AI clip keep their own length.
Single-photo versions drop the before-and-after wipe and keep the camera moves, ramps and shutter.
"""

AI_SECONDS = 3.0
SHUTTER_SECONDS = 0.5

# style -> (target seconds, needs an original+enhanced pair, default shutter)
STYLES = {
    "ai_zoom": (7.0, False, None),
    "kb_zoom": (7.0, False, None),
    "feature_four": (7.0, False, None),
    "wipe_zoom": (5.0, False, None),
    "split_open": (7.0, False, "vertical"),
    "diagonal_snap": (5.0, False, "two_blade"),
    "bloom": (6.0, False, "iris"),
    "half_half": (6.0, True, "side"),
}
FULL = (0.5, 0.5, 1.0)


def _between(a, b, u):
    return tuple(a[i] + (b[i] - a[i]) * u for i in range(3))


def build(style, pair, features, direction=1, light=(0.5, 0.42)):
    """Returns (start_cam, segments, wipe) where wipe = (kind, start_s, length_s, hold) or None.

    features: at least two (cx, cy, zoom) framings, already limited to what the photo supports.
    """
    a, b = features[0], features[1]
    near = _between(FULL, a, 0.25)
    side = (0.5 - 0.06 * direction, 0.5, 1.12)
    other = (0.5 + 0.06 * direction, 0.5, 1.12)
    wipe = None

    if style in ("ai_zoom", "kb_zoom"):
        if style == "kb_zoom":
            start = FULL if pair else side
            segs = [(1.4, side if pair else FULL, "smooth", True), (2.6, other, "smooth", True),
                    (0.7, a, "ramp", False), (1.8, _between(a, (a[0], a[1], a[2] * 1.05), 1), "linear", True)]
        else:
            start = FULL
            segs = [(0.7, a, "ramp", False), (1.6, (a[0], a[1], a[2] * 1.05), "linear", True)]
        if pair:
            wipe = ("left_right", 0.5, 0.6, False)
    elif style == "feature_four":
        start = _between(FULL, a, 0.15)
        third = (features[2] if len(features) > 2 else _between(FULL, b, 0.8))
        segs = [(2.0, a, "smooth", True), (1.8, b, "smooth", True), (1.2, third, "ramp", False),
                (2.0, FULL, "smooth", True)]
    elif style == "wipe_zoom":
        start = FULL
        segs = [(1.9, near, "smooth", True), (0.6, a, "ramp", False), (2.0, (a[0], a[1], a[2] * 1.05), "linear", True)]
        if pair:
            wipe = ("left_right", 0.8, 0.6, False)
    elif style == "split_open":
        start = FULL
        segs = [(2.4, (0.5, 0.5, 1.12), "smooth", True), (0.8, a, "ramp", False), (1.0, a, "linear", True),
                (0.7, b, "ramp", False), (1.6, (b[0], b[1], b[2] * 1.08), "linear", True)]
        if pair:
            wipe = ("split", 1.1, 0.9, False)
    elif style == "diagonal_snap":
        start = FULL
        segs = [(1.6, (0.5, 0.5, 1.1), "smooth", True), (0.55, a, "ramp", False), (1.25, (a[0], a[1], a[2] * 1.06), "linear", True),
                (0.6, FULL, "out", False), (0.5, (0.5, 0.5, 1.04), "linear", True)]
        if pair:
            wipe = ("diagonal", 0.9, 0.5, False)
    elif style == "bloom":
        start = a
        segs = [(2.6, (a[0], a[1], a[2] * 1.05), "smooth", True), (0.9, FULL, "ramp", False), (2.0, _between(FULL, b, 0.3), "linear", True)]
        if pair:
            wipe = ("bloom", 0.9, 1.3, False)
    elif style == "half_half":
        start = FULL
        segs = [(2.9, _between(FULL, a, 0.3), "smooth", True), (0.7, _between(FULL, a, 0.7), "smooth", False),
                (0.6, a, "ramp", False), (1.3, (a[0], a[1], a[2] * 1.05), "linear", True)]
        wipe = ("left_right", 0.6, 2.35, True)
    else:
        raise ValueError("unknown style " + style)
    return start, segs, wipe


def minimum_seconds(style, has_clip):
    """Shortest a scene can run: fixed moves plus a little of every hold."""
    features = [(0.4, 0.5, 1.6), (0.6, 0.5, 1.6)]
    _, segs, wipe = build(style, STYLES[style][1], features)
    total = sum(s[0] * (0.4 if s[3] else 1.0) for s in segs) + SHUTTER_SECONDS
    if has_clip:
        total += AI_SECONDS + (wipe[1] + wipe[2] if wipe else 0)
    return round(total, 2)


EXTEND_AFTER = 2.5  # extra seconds beyond the style's own length before it gets another move


def extend(segs, seconds_available, second):
    """A long narrated scene gets a further camera move to the second feature, not one long drift."""
    if seconds_available - sum(s[0] for s in segs) <= EXTEND_AFTER:
        return segs
    return segs + [(0.8, second, "ramp", False), (1.4, (second[0], second[1], second[2] * 1.05), "linear", True)]


HOLD = 1.8  # the camera stays on a feature at least this long after the narration starts naming it


def cue_window(start, segs, feature):
    """(arrives, leaves): the segments on whose last frames the camera reaches and then leaves the feature.

    -1 means the scene opens on it. None if this style never goes there.
    """
    def on(cam):
        return tuple(cam[:2]) == tuple(feature[:2]) and feature[2] - 1e-6 <= cam[2] <= feature[2] * 1.1

    cams = [start] + [seg[1] for seg in segs]
    first = next((i for i, cam in enumerate(cams) if on(cam)), None)
    if first is None:
        return None
    last = first
    while last + 1 < len(cams) and on(cams[last + 1]):
        last += 1
    return first - 1, last - 1


def _fit(segs, seconds_available):
    fixed = sum(s[0] for s in segs if not s[3])
    flex = sum(s[0] for s in segs if s[3])
    k = (seconds_available - fixed) / flex if flex else 1.0
    return [(s[0] * (k if s[3] else 1.0), s[1], s[2]) for s in segs]


def _shortest(segs):
    return sum(s[0] * (0.4 if s[3] else 1.0) for s in segs)


def _longest(segs, spare):
    return sum(s[0] for s in segs) + (spare if any(s[3] for s in segs) else 0)


def _clamp(value, low, high):
    return min(max(value, low), max(low, high))


def timed(segs, seconds_available, cue=None):
    """Stretch or squeeze the flex segments so the list lasts exactly seconds_available.

    cue = (window, seconds): be on the feature when the narration names it at that time, and stay
    for HOLD seconds. Times are pulled into the range the moves allow.
    """
    if seconds_available < _shortest(segs) - 1e-6:
        raise ValueError("scene too short for this style")
    if cue is None or cue[0] is None:
        return _fit(segs, seconds_available)
    (arrives, leaves), at = cue
    head, mid, tail = segs[:arrives + 1], segs[arrives + 1:leaves + 1], segs[leaves + 1:]

    def longest(group):
        return float("inf") if any(s[3] for s in group) else sum(s[0] for s in group)

    if tail:
        wanted = at + (HOLD if mid else HOLD / 2)
        depart = _clamp(wanted, max(_shortest(head + mid), seconds_available - longest(tail)),
                        min(longest(head + mid), seconds_available - _shortest(tail)))
    else:
        depart = seconds_available
    if not mid:
        parts = ((head, depart), (tail, seconds_available - depart))
    else:
        arrive = _clamp(at if head else 0.0, max(_shortest(head), depart - longest(mid)),
                        min(longest(head), depart - _shortest(mid)))
        parts = ((head, arrive), (mid, depart - arrive), (tail, seconds_available - depart))
    if any(group and abs(sum(s[0] for s in _fit(group, length)) - length) > 1e-6 for group, length in parts):
        return _fit(segs, seconds_available)
    return [s for group, length in parts if group for s in _fit(group, length)]


def seconds_for_cue(style, cue):
    """Shortest scene that reaches the named feature and holds it before moving on."""
    a, b = (0.4, 0.5, 1.6), (0.6, 0.5, 1.6)
    start, segs, _ = build(style, STYLES[style][1], [a, b])
    window = cue_window(start, segs, a)
    if window is None:
        return 0.0
    tail = segs[window[1] + 1:]
    need = cue + HOLD + _shortest(tail) + SHUTTER_SECONDS
    added = extend(segs, need - SHUTTER_SECONDS, b)[len(segs):]
    return round(need + _shortest(added), 2)
