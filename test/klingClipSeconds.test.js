const test = require("node:test");
const assert = require("node:assert");
const { klingClipSeconds } = require("../src/lib/klingMotion");

test("only the new single-reference clip is 3 seconds", () => {
  assert.strictEqual(klingClipSeconds({ singleReferenceShortClip: true }), 3);
  assert.strictEqual(klingClipSeconds({ singleReferenceShortClip: true, durationSeconds: 9 }), 3);
  assert.strictEqual(klingClipSeconds({ singleReferenceShortClip: true, endImageUrl: "x", durationSeconds: 5 }), 5);
  assert.strictEqual(klingClipSeconds({ durationSeconds: 3 }), 3);
  assert.strictEqual(klingClipSeconds({ durationSeconds: 1 }), 3);
  assert.strictEqual(klingClipSeconds({}), 5);
  assert.strictEqual(klingClipSeconds({ durationSeconds: 40 }), 15);
});
