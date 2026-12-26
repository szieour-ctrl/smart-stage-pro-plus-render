const test = require("node:test");
const assert = require("node:assert");
const { marketingBrief, writeStory } = require("../src/lib/cinematicIntelligence");

const scenes = [{ id: "a", room: "kitchen", features: [{ name: "island" }], seconds: 8, details: "Kitchen remodeled in 2025." }];

test("direction and record reach the brief; the brief reaches the writer with the same word budget", async () => {
  const calls = [];
  const brief = await marketingBrief({ scenes, direction: "Entertaining", ask: async (c) => (calls.push(c), [{ proposition: "Host here." }]) });
  assert.match(calls[0].content[0].text, /direction from the subscriber: Entertaining/);
  assert.match(calls[0].content[0].text, /Property record: none available/);
  const lines = await writeStory({ scenes, brief, ask: async (c) => (calls.push(c), [{ id: "a", line: "The island hosts.", cue: "island", cta: "Come see it." }]) });
  assert.match(calls[1].content[0].text, /Host here\./);
  assert.match(calls[1].content[1].text, /at most 16 words/);
  assert.strictEqual(lines[0].cta, "Come see it.");
});

test("an empty brief stops the run", async () => {
  await assert.rejects(marketingBrief({ scenes, ask: async () => [] }), /no marketing brief/);
});
