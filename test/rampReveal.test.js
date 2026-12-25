const test = require("node:test");
const assert = require("node:assert");
const { planRevealTransitions, rampFrames, revealOutcome } = require("../src/lib/rampReveal");

const reveal = (engine) => ({ useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "b.jpg", revealEngine: engine });
const plain = {};

test("opening and closing reveals keep the wipe", () => {
  assert.deepStrictEqual(planRevealTransitions([reveal("kling"), plain, reveal("kling")]), ["wipe", null, "wipe"]);
});

test("middle Ken Burns reveals rotate wipe, zoom, swipe; AI reveals do not use a turn", () => {
  const got = planRevealTransitions([plain, reveal("ken_burns"), reveal("kling"), reveal("ken_burns"), reveal("ken_burns"), reveal("ken_burns"), plain]);
  assert.deepStrictEqual(got, [null, "wipe", "ai", "zoom", "swipe", "wipe", null]);
});

test("unpaired AI Motion is left alone", () => {
  assert.deepStrictEqual(planRevealTransitions([plain, { useAiMotion: true }, plain]), [null, null, null]);
});

test("ramp variants keep the wipe scene's length", () => {
  for (const continuation of [6, 6.8]) {
    for (const kind of ["zoom", "swipe", "ai"]) {
      const f = rampFrames(kind, continuation, 20);
      assert.strictEqual(f.before + f.middle + f.after, Math.round((1.5 + continuation - 0.4) * 20));
    }
    assert.strictEqual(rampFrames("ai", continuation, 20).middle, 60);
  }
});

test("an AI reveal that fell back to Ken Burns is reported so its Images are returned", () => {
  assert.deepStrictEqual(revealOutcome({ sequenceOrder: 4 }, 1, false), { sequenceOrder: 4, outcome: "ken_burns_fallback" });
  assert.deepStrictEqual(revealOutcome({}, 2, true), { sequenceOrder: 2, outcome: "kling" });
});
