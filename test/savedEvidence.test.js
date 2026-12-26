const test = require("node:test");
const assert = require("node:assert");
const { loadSaved, mergeEvidence } = require("../src/lib/savedEvidence");

const photos = [{ id: "a", original: "/o/a.jpg" }, { id: "b", original: null }, { id: "c", original: "/o/c.jpg" }];
const saved = [
  { id: "a", proven: ["Tile floor", "No closet visible", "Second fixture (tub or vanity)"], enhancedOnly: ["Staged sofa"] },
  { id: "b", proven: ["Fireplace seen in another room"], enhancedOnly: [] },
];

test("reuses only scenes that have their own original", () => {
  const out = loadSaved({ photos, saved });
  assert.deepEqual(out.scenes.map((s) => s.id), ["a"]);
  assert.deepEqual(out.missing, ["b", "c"]);
  assert.deepEqual(out.scenes[0].features, [{ feature: "Tile floor", status: "verified", basis: "lineage", cites: ["a:paired"] }]);
  assert.deepEqual(out.scenes[0].enhancedOnly, ["Staged sofa"]);
  assert.equal(out.scenes[0].source, "reused");
  assert.equal(out.dropped.length, 2);
});

test("new analysis replaces reused analysis and is labelled", () => {
  const reused = loadSaved({ photos, saved });
  const fresh = { scenes: [{ id: "a", features: [] }, { id: "b", features: [] }, { id: "c", features: [] }], conflicts: [{ scene: "a" }] };
  assert.deepEqual(mergeEvidence(photos, reused, fresh).scenes.map((s) => s.source), ["new", "new", "new"]);
  const partial = mergeEvidence(photos, reused, { scenes: [{ id: "b", features: [] }, { id: "c", features: [] }] });
  assert.deepEqual(partial.scenes.map((s) => `${s.id}:${s.source}`), ["a:reused", "b:new", "c:new"]);
});
