"use strict";
const test = require("node:test");
const assert = require("node:assert");
const k = require("../src/lib/klingMotion");

test("live jobs keep the long prompts, including Living Room Ambient", () => {
  for (const p of Object.keys(k.DEMO_MOTION_TEMPLATES)) {
    assert.strictEqual(k.buildPrompt({ klingMotionPreset: p }), k.KLING_MOTION_TEMPLATES[p]);
    assert.notStrictEqual(k.KLING_MOTION_TEMPLATES[p], k.DEMO_MOTION_TEMPLATES[p]);
  }
  assert.match(k.buildPrompt({ klingMotionPreset: "living_room_ambient" }), /ambient cinematic motion/);
});

test("demo jobs get the short prompts; transformations are unchanged", () => {
  assert.strictEqual(k.buildPrompt({ demoMotion: true, klingMotionPreset: "pan_zoom_reveal" }), "Smooth cinematic lateral pan with a gentle push-in.");
  assert.strictEqual(k.buildPrompt({ demoMotion: true, klingMotionPreset: "living_room_ambient" }), k.DEMO_MOTION_TEMPLATES.cinematic_push);
  assert.strictEqual(k.buildPrompt({ demoMotion: true, klingMotionPreset: "day_to_twilight" }), k.KLING_MOTION_TEMPLATES.day_to_twilight);
  assert.strictEqual(k.isDemoAiMotion("day_to_twilight"), false);
});

test("demo length is 3 s, plus production padding on opening and closing", () => {
  assert.strictEqual(k.demoClipSeconds({}), 3);
  assert.strictEqual(k.demoClipSeconds({ narrationClipPaddingSeconds: 0.8 }), 3.8);
  assert.strictEqual(k.demoClipSeconds({ introOutroPaddingSeconds: 6, narrationClipPaddingSeconds: 0.8 }), 9.8);
});
