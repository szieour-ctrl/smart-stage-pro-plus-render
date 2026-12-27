const test = require("node:test");
const assert = require("node:assert");
const v3 = require("../src/lib/writerV3");

const scenes = [
  { id: "hall-01", room: "Hall", seconds: 5, maxWords: 9, features: ["Stove"] },
  { id: "stove-detail-01", room: "Stove detail", seconds: 5, maxWords: 9, features: ["Iron stove"] },
  { id: "yard-01", room: "Yard", seconds: 6, maxWords: 5, features: ["Lawn"] },
];
const records = [
  { cloudinary_staged_url: "https://x/finals/hall-01.jpg?v=1", room_type: "Hall", cloudinary_original_url: "https://x/originals/hall-01.jpg" },
  { cloudinary_staged_url: "https://x/finals/stove-detail-01.jpg", room_type: "Stove", parent_room_label: "Hall", is_hero_shot: true, cloudinary_original_url: "https://x/originals/hall-02.jpg" },
];
const direction = "  Quiet luxury,  \"as is\" — don't change\n";
const input = { prompts: { mi: "MI prompt", writer: "Writer prompt" }, propertyRecord: "R", subscriberFacts: "F", scenes, records };

test("recorded close-up and room links are passed; unknown ones are left out", () => {
  const { rooms, scenes: s } = v3.structure(input);
  assert.deepStrictEqual(rooms, [{ id: "hall", name: "Hall" }]);
  assert.strictEqual(s[1].closeUpOfRoomId, "hall");
  assert.strictEqual(s[1].sourcePhotoId, "hall-02");
  assert.ok(!("parentAssetId" in s[1]));
  assert.deepStrictEqual(Object.keys(s[2]), ["id", "room", "features"]);
  assert.notStrictEqual(s[0].features[0].id, s[1].features[0].id);
});

test("a feature is shared only when stated, and must exist on the scene", () => {
  const link = [{ in: { "hall-01": "Stove", "stove-detail-01": "Iron stove" } }];
  const s = v3.structure({ ...input, sharedFeatures: link }).scenes;
  assert.strictEqual(s[0].features[0].id, s[1].features[0].id);
  assert.throws(() => v3.structure({ ...input, sharedFeatures: [{ in: { "hall-01": "Sauna" } }] }));
});

test("only the last scene is the closing invitation, at 10 words", () => {
  const plan = JSON.parse(v3.timing(scenes).split("\n")[1]);
  assert.deepStrictEqual(plan.map((p) => p.maxWords), [9, 9, 10]);
  assert.deepStrictEqual(plan.map((p) => p.role), [undefined, undefined, "closing invitation"]);
});

test("prompts and direction reach both engines unchanged", () => {
  for (const r of [v3.miRequest(input, direction), v3.writerRequest(input, direction, "S")]) {
    assert.ok(r.user.startsWith(`Marketing direction from the subscriber: ${direction}\n\n`));
  }
  assert.strictEqual(v3.miRequest(input, direction).system, "MI prompt");
  assert.strictEqual(v3.writerRequest(input, direction, "S").system, "Writer prompt");
});

test("two calls per direction, no retries, and the cap stops a call before it is sent", async () => {
  let sent = 0;
  const send = async () => { sent++; return { text: "not json", input_tokens: 10, output_tokens: 10 }; };
  const full = await v3.run(input, ["a", "b"], { send, cap: 1 });
  assert.strictEqual(sent, 4);
  assert.strictEqual(full.calls[1].user.includes("not json"), true);
  sent = 0;
  const capped = await v3.run(input, ["a"], { send, cap: 0.001 });
  assert.strictEqual(sent, 0);
  assert.strictEqual(capped.errors.length, 1);
});
