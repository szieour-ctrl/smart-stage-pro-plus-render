// "My scene image" (Nov 29, 2026): the scene's own talking clip fills the whole frame of that scene's background, for exactly that scene's frames.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");
const sharp = require("sharp");
const { execFileSync } = require("child_process");
const L = require("../src/lib/agentMarketingLipSync");

test("a scene clip chosen per format; none for a format it was not made for", () => {
  const sc = { lipsync: { mode: "scene", clip_keys: { "9x16": "a", "16x9": "b" } } };
  assert.deepStrictEqual(L.requestFor(sc, "9x16"), { clipKey: "a", mode: "scene" });
  assert.strictEqual(L.requestFor({ lipsync: { mode: "scene", clip_keys: { "9x16": "a" } } }, "16x9"), null);
});
test("a full-frame clip covers the picture after its short delay and keeps the scene's exact length", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sceneclip-"));
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=red:s=540x960:r=25:d=2", "-pix_fmt", "yuv420p", `${dir}/base.mp4`], { stdio: "ignore" });
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=s=360x640:r=25:d=1", "-pix_fmt", "yuv420p", `${dir}/clip.mp4`], { stdio: "ignore" });
  await L.overlayClips(`${dir}/base.mp4`, [{ n: 1, clip: `${dir}/clip.mp4`, start: 0.2, end: 2, place: { x: 0, y: 0, w: 540, h: 960, shape: "rect", rx: 0 } }], `${dir}/out.mp4`, dir);
  const mean = async (t) => { execFileSync("ffmpeg", ["-y", "-ss", String(t), "-i", `${dir}/out.mp4`, "-frames:v", "1", `${dir}/f.png`], { stdio: "ignore" }); return (await sharp(`${dir}/f.png`).stats()).channels.map((c) => c.mean); };
  const before = await mean(0.04), during = await mean(1.0);
  assert.ok(before[0] > 200 && before[1] < 30, "the still picture shows first");
  assert.ok(!(during[0] > 200 && during[1] < 30), "then the clip covers the whole frame");
  assert.strictEqual(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", `${dir}/out.mp4`]).toString().trim(), "50");
});
test("scene-image cards keep only the title (opening) or the call to action (closing)", () => {
  const { sceneCardText } = require("../src/lib/agentMarketingRender");
  const o = sceneCardText({ composition: "opening_headline_focus", data: { market: "My Proven Process", headline: "Most sellers...", eyebrow: "X" } });
  assert.deepStrictEqual([o.data.market, o.data.headline, o.data.eyebrow], ["My Proven Process", "", ""]);
  const c = sceneCardText({ composition: "closing_headline_focus", data: { headline: ["Drop a question", "in the comments"], support: "Message me", tagline: "T" } });
  assert.deepStrictEqual([c.data.headline.length, c.data.support, c.data.tagline], [2, "", ""]);
});
