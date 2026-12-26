"""Engine tests on generated pictures (no listing photos, no paid generation)."""
import os
import subprocess
import sys
import tempfile
import unittest

import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src", "lib", "cinematic"))
import engine as E  # noqa: E402
import planner as P  # noqa: E402
import render as R  # noqa: E402
import styles as S  # noqa: E402
from label import Label  # noqa: E402


def picture(seed, w=1500, h=1000):
    rng = np.random.default_rng(seed)
    img = cv2.resize(rng.integers(0, 255, (50, 75, 3), np.uint8), (w, h), interpolation=cv2.INTER_NEAREST)
    return img


class EngineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.after, cls.before = os.path.join(cls.dir, "after.png"), os.path.join(cls.dir, "before.png")
        cv2.imwrite(cls.after, picture(1))
        cv2.imwrite(cls.before, picture(2))
        cls.clip = os.path.join(cls.dir, "clip.mp4")
        subprocess.check_call(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", cls.after, "-t", "3", "-r", "24",
                               "-vf", "scale=1280:720", "-pix_fmt", "yuv420p", cls.clip])

    def scene(self, style, pair=True, **extra):
        scene = {"style": style, "image": self.after, "original": self.before if pair else None,
                 "disclosure": "enhanced", "clip": self.clip if style == "ai_zoom" else None}
        scene.update(extra)
        return scene

    def test_every_style_lasts_exactly_as_asked(self):
        for style, (target, needs_pair, _) in S.STYLES.items():
            for pair in ([True] if needs_pair else [True, False]):
                for seconds in (target, target + 2.5):
                    frames = list(R.scene_frames(self.scene(style, pair, seconds=seconds), 10, 320, 180))
                    self.assertEqual(len(frames), round(seconds * 10), (style, pair, seconds))
                    self.assertTrue(frames[-1][1])

    def test_label_only_once_enhanced_pixels_show(self):
        flags = [e for _, e in R.scene_frames(self.scene("wipe_zoom"), 10, 320, 180)]
        self.assertFalse(flags[0])
        self.assertEqual(flags, sorted(flags))
        self.assertTrue(all(e for _, e in R.scene_frames(self.scene("wipe_zoom", pair=False), 10, 320, 180)))

    def test_pair_and_clip_rules(self):
        for bad in (self.scene("half_half", pair=False), self.scene("ai_zoom", clip=None),
                    self.scene("bloom", clip=self.clip), self.scene("bloom", disclosure=None)):
            with self.assertRaises(ValueError):
                R.check(bad)
        with self.assertRaises(ValueError):
            list(R.scene_frames(self.scene("ai_zoom", seconds=4.0), 10, 320, 180))

    def test_shutters_rotate_through_all_five_without_neighbour_repeats(self):
        scenes = [{"style": "wipe_zoom"} for _ in range(10)]
        looks = R.assign_shutters(scenes)
        self.assertEqual(set(looks), set(E.SHUTTERS))
        self.assertTrue(all(a != b for a, b in zip(looks, looks[1:])))
        for look in E.SHUTTERS:
            shut = E.shutter(picture(3, 320, 180), look, 1.0, False)
            self.assertLess(float(shut.std()), 20.0, look)

    def test_zoom_follows_the_photo(self):
        sharp = picture(4, 3000, 2000)
        soft = cv2.GaussianBlur(sharp, (0, 0), 12)
        self.assertGreater(E.zoom_limit(sharp, (0.5, 0.5), 1920), E.zoom_limit(soft, (0.5, 0.5), 1920))
        self.assertLess(E.zoom_limit(picture(4, 1200, 800), (0.5, 0.5), 1920), 1.2)
        self.assertLessEqual(E.zoom_limit(sharp, (0.5, 0.5), 1920), E.MAX_ZOOM)

    def test_label_has_no_panel(self):
        frame = np.full((1080, 1920, 3), 200, np.uint8)
        out = Label("enhanced_recomposed", 1920, 1080)(frame.copy())
        changed = np.any(np.abs(out.astype(int) - frame.astype(int)) > 30, axis=2)
        ys, xs = np.nonzero(changed)
        box = changed[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
        self.assertLess(box.mean(), 0.6)       # letters and their shadow, not a filled shape
        self.assertGreater(int(out.max()), 240)  # white text
        self.assertLess(xs.max(), 700)
        self.assertGreater(ys.min(), 800)

    def item(self, **extra):
        item = {"image": self.after, "original": self.before, "pair_verified": True, "disclosure": "enhanced"}
        item.update(extra)
        return item

    def test_planner_reveals_once_per_verified_room_and_varies_styles(self):
        scenes = P.plan([self.item(room="kitchen"), self.item(room="kitchen"), self.item(pair_verified=False),
                         self.item(reveal=False)] + [self.item() for _ in range(10)])["scenes"]
        self.assertEqual([bool(s["original"]) for s in scenes[:4]], [True, False, False, False])
        self.assertTrue(all(s["original"] and s["style"] != "four_move" for s in scenes[4:]))
        self.assertTrue(all(a["style"] != b["style"] for a, b in zip(scenes, scenes[1:])))
        for scene in scenes:
            R.check(scene)

    def test_planner_follows_narration_and_overrides(self):
        scenes = P.plan([self.item(narration_seconds=9.0), self.item(narration_seconds=1.0, style="bloom")])["scenes"]
        self.assertEqual(scenes[0]["seconds"], 9.6)
        self.assertEqual(scenes[1]["seconds"], S.minimum_seconds("bloom", False))
        with self.assertRaises(ValueError):
            P.plan([self.item(original=None, style="half_half")])
        with self.assertRaises(ValueError):
            P.plan([self.item()] * 31)

    def test_rejected_clip_becomes_camera_moves(self):
        first = P.plan([self.item(ai=True, clip=self.clip), self.item()])
        second = P.reject_clip(first, 0)
        self.assertEqual((second["scenes"][0]["style"], second["scenes"][0]["clip"]), ("kb_zoom", None))
        self.assertEqual(second["scenes"][0]["original"], self.before)
        self.assertEqual(second["scenes"][1], first["scenes"][1])
        R.check(second["scenes"][0])
        self.assertEqual(first["scenes"][0]["style"], "ai_zoom")

    def test_renders_a_video(self):
        out = os.path.join(self.dir, "out.mp4")
        result = R.render({"fps": 10, "width": 320, "height": 180,
                           "scenes": [self.scene("wipe_zoom"), self.scene("ai_zoom", pair=False)]}, out)
        self.assertEqual(result["frames"], 120)
        self.assertGreater(os.path.getsize(out), 1000)


if __name__ == "__main__":
    unittest.main()
