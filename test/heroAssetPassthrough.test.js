const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");
const axios = require("axios");
const { downloadFrames } = require("../src/lib/downloadFrames");

test("Hero Shot metadata passes through unchanged and adds nothing to other frames", async () => {
  const get = axios.get;
  axios.get = async () => ({ data: Buffer.from("x") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hero-"));
  const heroAsset = { assetId: "a", assetType: "hero_shot", roomLabel: "Open Plan (Kitchen / Dining / Living)", featureLabel: "Marble Fireplace", heroStyle: "editorial_dof" };
  try {
    const [hero, plain] = await downloadFrames([{ imageUrl: "https://x.test/a.jpg", heroAsset, roomLabel: "Marble Fireplace" }, { imageUrl: "https://x.test/b.jpg", sequenceOrder: 1 }], dir);
    assert.deepStrictEqual(hero.heroAsset, heroAsset);
    assert.equal(hero.roomLabel, "Marble Fireplace");
    assert.ok(!("heroAsset" in plain));
  } finally { axios.get = get; fs.rmSync(dir, { recursive: true, force: true }); }
});
