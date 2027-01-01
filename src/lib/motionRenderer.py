#!/usr/bin/env python3
"""
motionRenderer.py — Smooth Ken Burns motion renderer for Smart Stage PRO Plus.

Replaces FFmpeg's zoompan filter. zoompan quantizes all crop-window positions
to integer pixels at the working-canvas size (960x540), then upscales 2x to
the output. For a 1024x576 source image this produces an alternating +1.9px /
+3.75px staircase in the output — confirmed as the "shaky" motion on real
footage. Raising fps or lowering zoom rate does not fix it; the cause is
spatial, not temporal.

This renderer computes every transform as a floating-point affine matrix at
full OUTPUT resolution (1920x1080), applied via cv2.warpAffine with INTER_CUBIC
interpolation. Sub-pixel accuracy, no staircase, no zoompan.

Preset reference:
  push_in          — dolly toward center / feature wall / front door
  pull_back        — reveal / drone boom-up approximation
  pan_left         — tracking left, flow to adjacent rooms, countertops
  pan_right        — tracking right, countertops, patio
  tilt_up          — high ceilings, chandeliers, fireplace, drone reveal feel
  tilt_down        — flooring reveal, tilework, soaking tub approach
  drift            — slow diagonal dolly (corner-to-corner, toward windows)
  float            — gentle sine-wave breathing, static-feeling shots
  luxury_parallax  — Kling continuation beat: ease-in diagonal settle
  static           — MLS clarity wide shot, no motion
  soft_hold        — Reveal Presets opener (Classic Reveal, Luxury Drift):
                      near-static, barely-perceptible zoom. Deliberately
                      does not commit to a direction, so it can never
                      collide with whatever End Motion the continuation
                      phase picks.
  restrained_push  — Reveal Presets opener (Cinematic Reveal): a small
                      fraction of push_in's full range. Reads as the first
                      beat of one continuous push that the continuation
                      phase finishes — NOT a full move of its own. Only
                      safe to pair with a continuation that keeps pushing
                      forward; pull_back is excluded from every Reveal
                      Preset's End Motion list for exactly this reason.

Compound presets (added [DATE] — promoted from R&D FFmpeg-concat prototype
to real motionRenderer.py curves; production names replace the R&D keys):
  soft_push_float_push             — Soft Push → Float → Push
  soft_push_float_diagonal         — Soft Push → Float → Diagonal
  soft_push_float_push_diagonal    — Soft Push → Float → Push Diagonal
  soft_push_float_gentle_diagonal  — Soft Push → Float → Gentle Diagonal
  soft_push_float_strong_push      — Soft Push → Float → Strong Push
  push_tilt_up / push_tilt_down    — Push, then tilt up/down
  push_pan_left / push_pan_right   — Push, then pan left/right
  pan_left_push / pan_right_push   — Pan left/right, then push
  pull_back_pan_left / _right      — Pull back, then pan left/right
  pan_left_pull_back / _right      — Pan left/right, then pull back

Each compound preset is one continuous curve made of 2-3 smoothstep-eased
phases. Phase boundaries are FRACTIONS of total duration, not literal
seconds, so the cinematic rhythm survives narration padding stretching a
Room Reveal continuation past its original 6s design length. Each phase
begins from the exact ending state of the one before it — no seams. See
COMPOUND_PRESETS below for the phase tables.

Usage (called by motionPresets.js via child_process.spawn):
  python3 motionRenderer.py \
    --source   /tmp/job-xyz/frame_living.jpg \
    --preset   push_in \
    --duration 5.5 \
    --output   /tmp/job-xyz/clip_living.mp4 \
    --start-zoom 1.0 \
    --fps 25

Outputs a single JSON line to stdout on success:
  {"path": "/tmp/.../clip_living.mp4", "endingZoom": 1.5, "duration": 5.5}
"""

import argparse
import json
import math
import subprocess
import numpy as np
import cv2


# ── CLI ───────────────────────────────────────────────────────────────────────

def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--source",     required=True,  help="Input image path")
    p.add_argument("--preset",     required=True,
                   choices=["push_in","pull_back","pan_left","pan_right",
                             "tilt_up","tilt_down","drift","pan_zoom",
                             "float","luxury_parallax","static",
                             "soft_hold","restrained_push",
                             # Compound Room Reveal END motions
                             "soft_push_float_push",
                             "soft_push_float_diagonal",
                             "soft_push_float_push_diagonal",
                             "soft_push_float_gentle_diagonal",
                             "soft_push_float_strong_push",
                             "push_tilt_up", "push_tilt_down",
                             "push_pan_left", "push_pan_right",
                             "pan_left_push", "pan_right_push",
                             "float_pull_back",
                             "pull_back_pan_left", "pull_back_pan_right",
                             "pan_left_pull_back", "pan_right_pull_back"])
    p.add_argument("--duration",   type=float, required=True)
    p.add_argument("--output",     required=True,  help="Output .mp4 path")
    p.add_argument("--start-zoom", type=float, default=1.0, dest="start_zoom")
    p.add_argument("--output-w",   type=int,   default=1920, dest="output_w")
    p.add_argument("--output-h",   type=int,   default=1080, dest="output_h")
    p.add_argument("--fps",        type=int,   default=25)
    # NEW (July 20, 2026 — Sam's request): burns a small text badge into
    # every frame of this clip. Only ever passed for the Room Reveal
    # opener phase (soft_hold/restrained_push, before the wipe) with
    # "Original" — see motionPresets.js's applyMotionPreset and
    # renderPipeline.js's opener call site. Optional and unused by every
    # other caller (continuation phase, standalone Ken Burns), so nothing
    # else changes shape.
    p.add_argument("--label-text", default=None, dest="label_text")
    # Native 9:16 mode (activated automatically when --output-h > --output-w):
    # the FULL source photo is used (no center crop) and a 9:16 window is
    # moved across it, anchored on --focal "fx,fy" (fractions of the photo,
    # default 0.5,0.5). 16:9 rendering is unchanged by any of this.
    p.add_argument("--focal", default=None,
                   help="Subject focal point as 'fx,fy' fractions of the photo")
    # Fixed compliance badge overlay (clean-copy approach). All optional.
    p.add_argument("--x264-preset", default="fast", dest="x264_preset")
    p.add_argument("--keep-in-frame", action="store_true")
    p.add_argument("--badge-png", default=None, dest="badge_png")
    p.add_argument("--badge-w-frac", type=float, default=0.30, dest="badge_w_frac")
    p.add_argument("--badge-left-frac", type=float, default=0.02, dest="badge_left_frac")
    p.add_argument("--badge-bottom-frac", type=float, default=0.18, dest="badge_bottom_frac")
    return p.parse_args()


# ── IMAGE PREP ────────────────────────────────────────────────────────────────

def load_and_crop(source_path, out_w, out_h):
    """
    Load source image and center-crop to output aspect ratio.
    Works for landscape (3:2, 4:3), square, and portrait sources.
    Returns the cropped image at native resolution — NOT resized to output.
    The renderer upscales/crops per-frame via warpAffine.
    """
    img = cv2.imread(source_path)
    if img is None:
        raise ValueError(f"Could not load image: {source_path}")

    h, w = img.shape[:2]
    target_ratio = out_w / out_h  # 1.778 for 16:9

    if w / h > target_ratio:
        # Source wider than target — trim sides
        new_w = int(h * target_ratio)
        x = (w - new_w) // 2
        img = img[:, x : x + new_w]
    else:
        # Source taller than target — trim top/bottom
        new_h = int(w / target_ratio)
        y = (h - new_h) // 2
        img = img[y : y + new_h, :]

    return img


# ── EASING ────────────────────────────────────────────────────────────────────

def ease_in_out(t):
    """Smoothstep S-curve. Starts slow, peaks speed at midpoint, ends slow."""
    return t * t * (3.0 - 2.0 * t)

def ease_in(t):
    """Starts slow, accelerates. Used for Kling continuation settle."""
    return t * t

def ease_out(t):
    """Starts fast, decelerates. Used for tilt_down (gravity feel)."""
    return 1.0 - (1.0 - t) * (1.0 - t)


# ── COMPOUND PRESET PHASE TABLES ──────────────────────────────────────────────
#
# Each entry: (start_zoom, start_pan_x, start_pan_y, [phases]).
# Each phase: (duration_fraction, delta_zoom, delta_pan_x, delta_pan_y),
# smoothstep-eased, applied on top of wherever the previous phase ended.
#
# NOTE: unlike every atomic preset above, these ignore the caller's
# --start-zoom and always start from their own fixed composition below —
# that's what the production handoff spec calls for (these are designed as
# a fresh 2-3 beat performance, not a continuation of an arbitrary incoming
# zoom level the way luxury_parallax is). Flag if that's not the intent.
#
# pan_x/pan_y here are in the same fraction-of-source units as pan_x_frac/
# pan_y_frac elsewhere in this file (0.0 = center).
COMPOUND_PRESETS = {
    # Ramp family — Soft Push → Float → <final beat>. First two phases
    # (Low Push, Float) are shared; only the closing third diverges.
    "soft_push_float_push": (
        1.02, 0.0, 0.0, [
            (0.4167, 0.070, 0.0,   0.0),     # Low Push
            (0.2500, 0.015, 0.012, -0.008),  # Float
            (0.3333, 0.180, 0.0,   0.0),     # Fast Push
        ],
    ),
    "soft_push_float_diagonal": (
        1.02, 0.0, 0.0, [
            (0.4167, 0.070, 0.0,   0.0),
            (0.2500, 0.015, 0.012, -0.008),
            (0.3333, 0.100, 0.180, -0.120),  # Fast Diagonal
        ],
    ),
    "soft_push_float_push_diagonal": (
        1.02, 0.0, 0.0, [
            (0.4167, 0.070, 0.0,   0.0),
            (0.2500, 0.015, 0.012, -0.008),
            (0.3333, 0.150, 0.140, -0.080),  # Push Diagonal
        ],
    ),
    "soft_push_float_gentle_diagonal": (
        1.02, 0.0, 0.0, [
            (0.4167, 0.070, 0.0,   0.0),
            (0.2500, 0.015, 0.012, -0.008),
            (0.3333, 0.080, 0.140, -0.090),  # Gentle Diagonal
        ],
    ),
    "soft_push_float_strong_push": (
        1.02, 0.0, 0.0, [
            (0.4167, 0.070, 0.0, 0.0),
            (0.2500, 0.015, 0.012, -0.008),
            (0.3333, 0.240, 0.0, 0.0),       # Strong Push
        ],
    ),

    # Direction-change family — one movement, then a distinct second one.
    "push_tilt_up": (
        1.02, 0.0, 0.0,
        [(0.5, 0.180, 0.0, 0.0), (0.5, 0.0, 0.0, 0.240)],
    ),
    "push_tilt_down": (
        1.02, 0.0, 0.0,
        [(0.5, 0.180, 0.0, 0.0), (0.5, 0.0, 0.0, -0.240)],
    ),
    "push_pan_left": (
        1.02, 0.0, 0.0,
        [(0.5, 0.180, 0.0, 0.0), (0.5, 0.0, -0.240, 0.0)],
    ),
    "push_pan_right": (
        1.02, 0.0, 0.0,
        [(0.5, 0.180, 0.0, 0.0), (0.5, 0.0, 0.240, 0.0)],
    ),
    "pan_left_push": (
        1.16, 0.12, 0.0,
        [(0.5, 0.0, -0.240, 0.0), (0.5, 0.180, 0.0, 0.0)],
    ),
    "pan_right_push": (
        1.16, -0.12, 0.0,
        [(0.5, 0.0, 0.240, 0.0), (0.5, 0.180, 0.0, 0.0)],
    ),

    # Pull-back + pan family (Oct 18, 2026 — Sam's request; Ken Burns only,
    # never AI Motion). Unlike the push_pan family above, these are sized so
    # the 16:9 window never leaves the photo: with zoom z the window centre
    # may sit at most (1 - 1/z)/2 from centre, so each start offset and pan
    # distance below stays inside that margin at every point of the move
    # (checked numerically — see the render-test in the PR description).
    # "left" = window travels left, same sign convention as push_pan_left.
    "pull_back_pan_left": (
        1.30, 0.065, 0.0,
        [(0.5, -0.120, 0.0, 0.0), (0.5, 0.0, -0.130, 0.0)],
    ),
    "pull_back_pan_right": (
        1.30, -0.065, 0.0,
        [(0.5, -0.120, 0.0, 0.0), (0.5, 0.0, 0.130, 0.0)],
    ),
    "pan_left_pull_back": (
        1.18, 0.065, 0.0,
        [(0.5, 0.0, -0.130, 0.0), (0.5, -0.180, 0.065, 0.0)],
    ),
    "pan_right_pull_back": (
        1.18, -0.065, 0.0,
        [(0.5, 0.0, 0.130, 0.0), (0.5, -0.180, -0.065, 0.0)],
    ),

    # Float, then a full pull-back settle (Reveal End Motion). This preset was
    # listed in motionPresets.js / REVEAL_PRESETS but never existed in the
    # renderer, so any Reveal using it crashed with an argparse "invalid choice".
    "float_pull_back": (
        1.18, 0.0, 0.0, [
            (0.40, 0.012, 0.010, -0.006),   # Float
            (0.60, -0.190, 0.0, 0.0),       # Pull back to ~full frame
        ],
    ),
}


def _compound_curve_state(t, start_zoom, start_x, start_y, phases):
    """
    Evaluate a compound preset's phase list at time t (0.0-1.0).

    Walks the phases in order, fully committing each completed phase's
    delta before moving to the next, so every phase's math is anchored to
    the exact state the previous phase ended at — zero seam between beats,
    per the production spec's "each phase starts from the exact ending
    state of the prior phase" requirement.
    """
    zoom, pan_x, pan_y = start_zoom, start_x, start_y
    elapsed = 0.0

    for fraction, dz, dx, dy in phases:
        if t <= elapsed:
            break  # not reached yet — state already reflects prior phases

        local_t = min((t - elapsed) / fraction, 1.0)
        eased = ease_in_out(local_t)

        zoom  += dz * eased
        pan_x += dx * eased
        pan_y += dy * eased

        if local_t < 1.0:
            break  # currently mid-phase — later phases haven't started

        elapsed += fraction

    return zoom, pan_x, pan_y


# ── MOTION CURVES ─────────────────────────────────────────────────────────────

def build_motion_curve(preset, n_frames, start_zoom):
    """
    Returns list of (zoom, pan_x_frac, pan_y_frac) per frame.

    zoom        — scale factor. 1.0 = full source fills output.
                  1.5 = zoomed in 1.5x (showing 1/1.5 of source).
    pan_x_frac  — horizontal center offset as fraction of source width.
                  0.0 = dead center. Positive = shift right (appears to pan left).
    pan_y_frac  — vertical center offset as fraction of source height.
                  0.0 = dead center. Positive = shift down (appears to tilt up).

    Pan/tilt range math:
      At zoom=1.25, available margin in each axis = 1 - 1/1.25 = 20% of source.
      We use 60% of that margin so there is always a safe buffer at the edges.
      PAN_RANGE = 0.20 * 0.60 = 0.12 of source width/height.

    Tilt range uses zoom=1.3 for more vertical travel without hitting edges:
      Available margin = 1 - 1/1.3 = 23% of source height.
      TILT_RANGE = 0.23 * 0.55 = ~0.127 of source height.
    """
    max_zoom  = min(start_zoom + 0.5, 1.8)
    min_zoom  = max(start_zoom - 0.5, 1.0)

    PAN_RANGE  = (1.0 - 1.0 / 1.25) * 0.60   # ~0.120 — horizontal travel
    TILT_RANGE = (1.0 - 1.0 / 1.30) * 0.55   # ~0.127 — vertical travel
    DRIFT_RANGE = (1.0 - 1.0 / 1.20) * 0.50  # ~0.083 — diagonal travel

    curve = []
    for i in range(n_frames):
        t = i / max(n_frames - 1, 1)  # 0.0 → 1.0

        if preset == "push_in":
            # Dolly toward center — front door, feature wall, bed
            zoom  = start_zoom + (max_zoom - start_zoom) * ease_in_out(t)
            pan_x = 0.0
            pan_y = 0.0

        elif preset == "pull_back":
            # Reveal / drone boom-up approximation — exterior, backyard wide
            zoom  = max_zoom - (max_zoom - min_zoom) * ease_in_out(t)
            pan_x = 0.0
            pan_y = 0.0

        elif preset == "pan_left":
            # Tracking left — countertops, patio, show adjacent rooms
            zoom  = 1.25
            pan_x = PAN_RANGE * (0.5 - ease_in_out(t))
            pan_y = 0.0

        elif preset == "pan_right":
            # Tracking right — countertops, vanities, patio
            zoom  = 1.25
            pan_x = PAN_RANGE * (ease_in_out(t) - 0.5)
            pan_y = 0.0

        elif preset == "tilt_up":
            # Pan vertically bottom → top.
            # Starts showing lower portion of frame (more floor/countertop),
            # rises to reveal ceiling, chandelier, high windows, architectural
            # height. ease_out gives a slight deceleration at the top — like
            # a camera operator tilting up and letting the shot breathe.
            zoom  = 1.30
            pan_x = 0.0
            pan_y = TILT_RANGE * (0.5 - ease_out(t))  # positive=down, so start low

        elif preset == "tilt_down":
            # Pan vertically top → bottom.
            # Starts at eye level / counter height, tilts down to reveal
            # flooring, tilework, soaking tub base. ease_in gives a deliberate
            # intentional feel — like a director pointing at a detail.
            zoom  = 1.30
            pan_x = 0.0
            pan_y = TILT_RANGE * (ease_in(t) - 0.5)   # negative=up, so start high

        elif preset == "drift":
            # Slow diagonal dolly — corner-to-corner, toward windows, patio.
            # Combines a gentle push-in with a lateral drift for a more
            # cinematic feel than a pure pan. ease_in_out keeps it deliberate.
            # Direction: left-to-right + slight push in (most common natural read).
            zoom  = 1.15 + 0.05 * ease_in_out(t)      # 1.15 → 1.20
            pan_x = DRIFT_RANGE * (ease_in_out(t) - 0.5)
            pan_y = -DRIFT_RANGE * 0.4 * ease_in_out(t)  # slight upward as we push

        elif preset == "pan_zoom":
            # Classic "textbook" Ken Burns move — steady lateral pan combined
            # with a simultaneous zoom-in, so it reads as one cohesive
            # diagonal-feeling camera move rather than a pure dolly (push_in)
            # or a pure track (pan_right). Distinct from "drift": drift uses
            # a small, subtle zoom change (1.15→1.20) as a secondary touch on
            # top of a diagonal path; pan_zoom uses the full push_in zoom
            # range (start_zoom→max_zoom) paired with a full-width lateral
            # pan, so both axes read as equally deliberate. Direction is
            # left-to-right (positive pan_x convention, matching pan_right)
            # — the standard convention for this shot type.
            zoom  = start_zoom + (max_zoom - start_zoom) * ease_in_out(t)
            pan_x = PAN_RANGE * (ease_in_out(t) - 0.5)
            pan_y = 0.0

        elif preset == "float":
            # Gentle sine-wave breathing — dining rooms, flex spaces, wide shots
            # where deliberate directional movement would feel forced.
            zoom  = 1.1 + 0.03 * math.sin(2.0 * math.pi * t)
            pan_x = 0.0
            pan_y = 0.0

        elif preset == "luxury_parallax":
            # Kling continuation beat — ease_in zoom + diagonal settle.
            #
            # zoom now RAMPS from start_zoom up to start_zoom + SETTLE_AMOUNT,
            # rather than the previous flat zoom = 1.15 (hardcoded, ignoring
            # start_zoom entirely). That hardcoded value was the actual cause
            # of a visible jump cut at the Kling→Ken Burns stitch point: the
            # caller passes start_zoom=1.0 specifically because the source
            # image already IS Kling's exact last frame at full composition —
            # but the old code rendered its very first frame at 1.15 zoom
            # regardless, a real ~13% tighter crop than what Kling ended on,
            # at the same center point (pan_x/pan_y are 0 at t=0 either way,
            # which is why the discontinuity reads as "same focal point, just
            # closer" rather than a framing shift). Ramping from start_zoom
            # guarantees frame 0 is pixel-identical in composition to
            # whatever the caller passed in, then eases into the same total
            # "settle in" push as before — just anchored to the real starting
            # composition instead of an arbitrary constant.
            SETTLE_AMOUNT = 0.15
            t_in  = ease_in(t)
            zoom  = start_zoom + SETTLE_AMOUNT * t_in
            drift = (1.0 - 1.0 / zoom) * 0.30 if zoom > 1.0 else 0.0
            pan_x = drift * t_in
            pan_y = -drift * 0.6 * t_in

        elif preset == "soft_hold":
            # Reveal Presets opener — Classic Reveal, Luxury Drift.
            # Deliberately near-static: a tiny ease-in-out zoom creep,
            # much smaller than "float"'s already-subtle breathing, and
            # zero pan on either axis. The point is to read as "holding
            # on the vacant room" rather than any camera move at all, so
            # the wipe into the continuation phase never has to fight a
            # direction the opener already established.
            SOFT_HOLD_AMOUNT = 0.04
            zoom  = start_zoom + SOFT_HOLD_AMOUNT * ease_in_out(t)
            pan_x = 0.0
            pan_y = 0.0

        elif preset == "restrained_push":
            # Reveal Presets opener — Cinematic Reveal only. A small
            # fraction of push_in's full range (0.10 vs push_in's up to
            # 0.5+ zoom delta) — reads as the FIRST beat of one continuous
            # push that the continuation phase (almost always push_in)
            # finishes after the wipe, not a complete move on its own.
            # Only pair this with a continuation that keeps pushing
            # forward — never pull_back, which is why pull_back is
            # excluded from Cinematic Reveal's End Motion list.
            RESTRAINED_PUSH_AMOUNT = 0.10
            zoom  = start_zoom + RESTRAINED_PUSH_AMOUNT * ease_in_out(t)
            pan_x = 0.0
            pan_y = 0.0

        elif preset in COMPOUND_PRESETS:
            c_start_zoom, c_start_x, c_start_y, phases = COMPOUND_PRESETS[preset]
            zoom, pan_x, pan_y = _compound_curve_state(
                t, c_start_zoom, c_start_x, c_start_y, phases
            )

        else:  # static
            zoom  = 1.0
            pan_x = 0.0
            pan_y = 0.0

        curve.append((zoom, pan_x, pan_y))

    return curve


# ── NATIVE 9:16 (VERTICAL) MODE ───────────────────────────────────────────────
#
# In vertical mode the "source" is the full uncropped photo and the camera is
# a 9:16 window travelling across it. We reuse the exact same motion curves as
# 16:9 (build_motion_curve) and translate them into window terms, so every
# preset keeps its identity while the 16:9 table is never touched:
#   zoom  -> 1 + (zoom - 1) * V_ZOOM_SCALE   (a 9:16 window is already tight,
#                                              so zoom depth is toned down)
#   pan_x -> pan_x * kx * window_width       (sweep sized relative to the
#                                              window so the subject stays in view)
#   pan_y -> pan_y * V_TILT_K                (fraction of photo height)
# The window centre starts on the focal point and is clamped inside the photo.

V_ZOOM_SCALE   = 0.8
V_ATOMIC_SWEEP = 0.55   # atomic pans sweep ~55% of a window width
V_COMPOUND_SWEEP = 0.40 # compound pan phases sweep ~40% of a window width
V_TILT_K       = 1.0
_PAN_RANGE_16  = (1.0 - 1.0 / 1.25) * 0.60
_COMPOUND_PAN_UNIT = 0.240
# Oct 18, 2026: the compounds that END or START in a pan (push/pull-back + pan
# families) now travel much farther in 9:16 — the old 0.40 window-width sweep
# showed only ~15% of a 3:2 photo's width, so the pan barely revealed anything.
# Target is V_PAN_COMPOUND_SWEEP window widths over the pan phase (a 9:16
# window is ~37.5% of a 3:2 photo, so 0.9 -> ~34% of the photo width), capped
# by V_PAN_MAX_SPEED (window widths per second of the pan phase) so a short
# scene pans less rather than faster. 16:9 is untouched.
V_PAN_COMPOUND_SWEEP = 0.90
V_PAN_MAX_SPEED = 0.45
PAN_COMPOUNDS = {"push_pan_left", "push_pan_right", "pan_left_push", "pan_right_push",
                 "pull_back_pan_left", "pull_back_pan_right",
                 "pan_left_pull_back", "pan_right_pull_back"}


def parse_focal(s):
    if not s:
        return 0.5, 0.5
    try:
        fx, fy = [float(v) for v in s.split(",")]
        return min(max(fx, 0.0), 1.0), min(max(fy, 0.0), 1.0)
    except Exception:
        return 0.5, 0.5


def build_vertical_curve(preset, n_frames, start_zoom, src_w, src_h, focal, fps=25):
    """
    Returns list of (cx, cy, win_h) per frame in FULL-PHOTO pixel coordinates.
    """
    base = build_motion_curve(preset, n_frames, start_zoom)
    base_h = min(float(src_h), src_w * 16.0 / 9.0)   # window height at zoom 1
    fw1 = (base_h * 9.0 / 16.0) / src_w               # window width fraction at zoom 1
    sweep = V_COMPOUND_SWEEP if preset in COMPOUND_PRESETS else V_ATOMIC_SWEEP
    unit = _COMPOUND_PAN_UNIT if preset in COMPOUND_PRESETS else _PAN_RANGE_16
    kx = sweep * fw1 / unit                            # image-width fraction per pan unit
    if preset in PAN_COMPOUNDS:
        xs = [c[1] for c in base]
        pan_range = max(xs) - min(xs)                  # pan units the curve actually travels
        if pan_range > 1e-9:
            pan_seconds = 0.5 * n_frames / float(fps)  # the pan is one of two equal phases
            target = min(V_PAN_COMPOUND_SWEEP, V_PAN_MAX_SPEED * pan_seconds)
            kx = target * fw1 / pan_range

    fx, fy = focal
    out = []
    for zoom, pan_x, pan_y in base:
        zv = 1.0 + (zoom - 1.0) * V_ZOOM_SCALE
        win_h = base_h / zv
        win_w = win_h * 9.0 / 16.0
        cx = fx * src_w + pan_x * kx * src_w
        cy = fy * src_h + pan_y * V_TILT_K * src_h
        cx = min(max(cx, win_w / 2.0), max(src_w - win_w / 2.0, win_w / 2.0))
        cy = min(max(cy, win_h / 2.0), max(src_h - win_h / 2.0, win_h / 2.0))
        out.append((cx, cy, win_h))
    return out


def render_window(img, cx, cy, win_h, out_w, out_h):
    win_w = win_h * out_w / out_h
    x1, y1 = cx - win_w / 2.0, cy - win_h / 2.0
    src_pts = np.float32([[x1, y1], [x1 + win_w, y1], [x1, y1 + win_h]])
    dst_pts = np.float32([[0, 0], [out_w, 0], [0, out_h]])
    M = cv2.getAffineTransform(src_pts, dst_pts)
    return cv2.warpAffine(img, M, (out_w, out_h), flags=cv2.INTER_CUBIC,
                          borderMode=cv2.BORDER_REPLICATE)


# ── FIXED BADGE OVERLAY ───────────────────────────────────────────────────────

def load_badge(path, out_w, out_h, w_frac, left_frac, bottom_frac):
    """Pre-scale the badge PNG once. Returns (bgr, alpha, x, y) or None."""
    if not path:
        return None
    bd = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if bd is None or bd.ndim != 3 or bd.shape[2] != 4:
        return None
    bw = max(64, int(round(out_w * w_frac)))
    bh = int(round(bw * bd.shape[0] / bd.shape[1]))
    bd = cv2.resize(bd, (bw, bh), interpolation=cv2.INTER_AREA)
    x = int(round(out_w * left_frac))
    y = int(round(out_h - out_h * bottom_frac - bh))
    x = max(0, min(x, out_w - bw)); y = max(0, min(y, out_h - bh))
    bgr = bd[:, :, :3].astype(np.float32)
    alpha = (bd[:, :, 3:4].astype(np.float32)) / 255.0
    return bgr, alpha, x, y


def apply_badge(frame, badge):
    bgr, alpha, x, y = badge
    h, w = bgr.shape[:2]
    roi = frame[y:y + h, x:x + w].astype(np.float32)
    frame[y:y + h, x:x + w] = (bgr * alpha + roi * (1.0 - alpha)).astype(np.uint8)
    return frame


# ── PER-FRAME RENDERER ────────────────────────────────────────────────────────

def render_frame(img, zoom, pan_x_frac, pan_y_frac, out_w, out_h):
    """
    Render one video frame using a floating-point affine transform.
    cv2.warpAffine with INTER_CUBIC = sub-pixel bicubic interpolation.
    BORDER_REPLICATE avoids black borders if the crop window clips the edge.
    """
    src_h, src_w = img.shape[:2]

    # Crop window size in source pixels
    crop_w = src_w / zoom
    crop_h = src_h / zoom

    # Center of crop window with pan offset applied
    cx = src_w / 2.0 + pan_x_frac * src_w
    cy = src_h / 2.0 + pan_y_frac * src_h

    # Top-left of crop window (floating point — the key to smooth motion)
    x1 = cx - crop_w / 2.0
    y1 = cy - crop_h / 2.0

    # Affine: map source crop corners → output frame corners
    src_pts = np.float32([
        [x1,          y1         ],
        [x1 + crop_w, y1         ],
        [x1,          y1 + crop_h],
    ])
    dst_pts = np.float32([
        [0,     0    ],
        [out_w, 0    ],
        [0,     out_h],
    ])

    M = cv2.getAffineTransform(src_pts, dst_pts)

    return cv2.warpAffine(
        img, M, (out_w, out_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


def keep_in_frame(zoom, pan_x_frac, pan_y_frac):
    """
    Limit the pan to the spare margin the current zoom leaves, so the crop window
    never leaves the photo (which smears the edge pixels into stripes).
    Demo account only until released (--keep-in-frame).
    """
    limit = max(0.0, (1.0 - 1.0 / zoom) / 2.0)
    return (zoom, min(limit, max(-limit, pan_x_frac)), min(limit, max(-limit, pan_y_frac)))


# ── LABEL BADGE ───────────────────────────────────────────────────────────────

def draw_label_badge(frame, text):
    """
    Burns a text badge into the upper-left corner of a frame — e.g.
    "Original" on the Room Reveal opener, before the wipe. Semi-transparent
    dark background behind white text for legibility against any photo.
    Uses cv2 (already the renderer's own dependency — no new library needed).

    REVISED (July 21, 2026 — real render feedback: the opener wipes fast
    enough that the original bottom-left, smaller badge was missed ~95% of
    the time — Sam had to pause playback to find it at all). Moved to the
    UPPER section of the frame (out of the way of typical bottom-of-frame
    room content like floor/rugs, and the first place a viewer's eye lands)
    and enlarged substantially — font_scale 0.7→1.3, thickness 2→3 — so it
    reads clearly even across a sub-second opener before the wipe.
    """
    h, w = frame.shape[:2]
    font = cv2.FONT_HERSHEY_SIMPLEX
    font_scale = 1.3
    thickness = 3
    padding = 20

    (text_w, text_h), baseline = cv2.getTextSize(text, font, font_scale, thickness)

    if h > w:
        # Vertical canvas: scale down to fit 1080 wide and sit below the
        # platform top-UI safe zone (~7% from top) instead of the corner.
        font_scale, thickness, padding = 1.6, 4, 24
        (text_w, text_h), baseline = cv2.getTextSize(text, font, font_scale, thickness)
        x1, y1 = 48, int(h * 0.07)
    else:
        x1, y1 = 32, 32
    x2, y2 = x1 + text_w + 2 * padding, y1 + text_h + 2 * padding

    # Semi-transparent dark rectangle behind the text — alpha-blended onto
    # a copy of the region rather than drawn opaque, so it reads as a badge
    # rather than a hard block over the photo.
    overlay = frame.copy()
    cv2.rectangle(overlay, (x1, y1), (x2, y2), (20, 20, 20), thickness=-1)
    alpha = 0.6
    cv2.addWeighted(overlay, alpha, frame, 1 - alpha, 0, dst=frame)

    text_x = x1 + padding
    text_y = y2 - padding
    cv2.putText(frame, text, (text_x, text_y), font, font_scale,
                (255, 255, 255), thickness, lineType=cv2.LINE_AA)

    return frame


# ── FFMPEG PIPE ───────────────────────────────────────────────────────────────

def open_ffmpeg_pipe(output_path, fps, out_w, out_h, x264_preset="fast"):
    """Open FFmpeg subprocess accepting raw BGR24 frames on stdin."""
    cmd = [
        "ffmpeg", "-y",
        "-f",       "rawvideo",
        "-vcodec",  "rawvideo",
        "-s",       f"{out_w}x{out_h}",
        "-pix_fmt", "bgr24",
        "-r",       str(fps),
        "-i",       "pipe:0",
        "-c:v",     "libx264",
        "-pix_fmt", "yuv420p",
        "-preset",  x264_preset,
        "-crf",     "18",
        "-movflags", "+faststart",
        "-threads", "2",
        output_path,
    ]
    return subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


# ── MAIN ──────────────────────────────────────────────────────────────────────

def main():
    args     = parse_args()
    fps      = args.fps
    out_w    = args.output_w
    out_h    = args.output_h
    n_frames = round(args.duration * fps)

    vertical = out_h > out_w
    badge = None
    if args.badge_png:
        badge = load_badge(args.badge_png, out_w, out_h, args.badge_w_frac,
                           args.badge_left_frac, args.badge_bottom_frac)

    if vertical:
        img = cv2.imread(args.source)
        if img is None:
            raise ValueError(f"Could not load image: {args.source}")
        src_h, src_w = img.shape[:2]
        vcurve = build_vertical_curve(args.preset, n_frames, args.start_zoom,
                                      src_w, src_h, parse_focal(args.focal), args.fps)
        # ending zoom reported in the same 16:9-curve units so callers' carryZoom logic is unchanged
        ending_zoom = build_motion_curve(args.preset, n_frames, args.start_zoom)[-1][0]
        frames_iter = ((None, c) for c in vcurve)
    else:
        img   = load_and_crop(args.source, out_w, out_h)
        curve = build_motion_curve(args.preset, n_frames, args.start_zoom)
        if args.keep_in_frame:
            curve = [keep_in_frame(*c) for c in curve]
        ending_zoom = curve[-1][0]
        frames_iter = ((c, None) for c in curve)

    proc = open_ffmpeg_pipe(args.output, fps, out_w, out_h, args.x264_preset)

    try:
        for c, v in frames_iter:
            if vertical:
                frame = render_window(img, v[0], v[1], v[2], out_w, out_h)
            else:
                frame = render_frame(img, c[0], c[1], c[2], out_w, out_h)
            if args.label_text:
                frame = draw_label_badge(frame, args.label_text)
            elif badge is not None:
                frame = apply_badge(frame, badge)
            proc.stdin.write(frame.tobytes())

        proc.stdin.close()
        proc.wait()

        if proc.returncode != 0:
            raise RuntimeError(f"FFmpeg encoding failed (exit {proc.returncode})")

    except Exception:
        proc.kill()
        raise

    print(json.dumps({
        "path":       args.output,
        "endingZoom": ending_zoom,
        "duration":   args.duration,
    }))


if __name__ == "__main__":
    main()
