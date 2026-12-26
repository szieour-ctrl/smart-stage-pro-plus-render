const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");
const { identifyFeatures } = require("../src/lib/cinematicVision");
const { writeScript, withAddress } = require("../src/lib/cinematicScript");
const { cueSeconds } = require("../src/lib/cinematicVoice");
const { draft, produce } = require("../src/lib/cinematicProduction");

const hasCv = spawnSync("python3", ["-c", "import cv2, numpy"]).status === 0;

test("feature answers are validated and matched by id", async () => {
  const out = await identifyFeatures({
    photos: [{ id: "a" }, { id: "b" }],
    ask: async () => [{ id: "b", features: [{ name: "island", box: [0.5, 0.5, 0.9, 0.2] }, { name: "bad", box: [2, 0, 1, 1] }], ai_score: 40, ai_motion: "spin" }],
  });
  assert.deepStrictEqual(out[0].features, []);
  assert.deepStrictEqual(out[1].features, [{ name: "island", box: [0.5, 0.5, 0.5, 0.2] }]);
  assert.strictEqual(out[1].aiScore, 10);
  assert.strictEqual(out[1].aiMotion, "dolly_forward");
});

test("script lines stay on their scenes, keep allowed tags, and close with address then call to action", async () => {
  const lines = await writeScript({
    scenes: [{ id: "a", features: [], seconds: 7 }, { id: "b", features: [], seconds: 7 }],
    ask: async () => [{ id: "b", line: "[warm] Gather at [shouting] the island.", cue: "the island", cta: "Come see it." }],
  });
  assert.deepStrictEqual(lines, [{ id: "a", line: "", cue: null }, { id: "b", line: "[warm] Gather at the island.", cue: "the island", cta: "Come see it." }]);
  assert.strictEqual(withAddress(lines, "12 Oak Ct, Lincoln, CA")[1].line, "[warm] Gather at the island. This is 12 Oak Ct. Come see it.");
  assert.match(withAddress([{ id: "a", line: "Rest." }], "")[0].line, /^Rest\. Reach out today/);
});

test("cue time comes from the voice timings", () => {
  const text = "The island.";
  const alignment = { characters: [...text], character_start_times_seconds: [...text].map((_, i) => i / 10) };
  assert.strictEqual(cueSeconds(text, "island", alignment, 1.1), 0.4);
  assert.ok(Math.abs(cueSeconds(text, "island", null, 1.1) - 0.4) < 0.1);
  const tagged = "[warm] The island.";
  const spoken = { characters: [...tagged], character_start_times_seconds: [...tagged].map((_, i) => i / 10) };
  assert.strictEqual(cueSeconds(tagged, "the island", spoken, 1.8), 0.7);
});

test("draft then produce: narration sets the length and a rejected clip needs no new one", { skip: hasCv ? false : "python3 with OpenCV not installed" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cine-"));
  const file = (n) => path.join(dir, n);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1500x1000", "-frames:v", "1", file("a.png")]);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=8", file("voice.mp3")]);
  const ask = async ({ system }) => (system.startsWith("You are the camera")
    ? [{ id: "one", ai_score: 9, features: [{ name: "island", box: [0.3, 0.4, 0.2, 0.2] }, { name: "table", box: [0.1, 0.4, 0.2, 0.2] }] }, { id: "two" }]
    : [{ id: "one", line: "Meet at the island.", cue: "the island" }, { id: "two", line: "Then rest." }]);
  const photos = ["one", "two"].map((id) => ({ id, image: file("a.png"), disclosure: "enhanced" }));
  const d = await draft({ photos, address: "1515 Demo St, Rocklin", aiLimit: 1, workDir: dir, ask });
  assert.deepStrictEqual(d.aiClips.map((c) => [c.id, c.singleReferenceShortClip]), [["one", true]]);
  await assert.rejects(produce({ draft: d, lines: d.lines, workDir: dir }), /no accepted or rejected clip/);

  const audio = fs.readFileSync(file("voice.mp3")).toString("base64");
  const out = await produce({ draft: d, lines: d.lines, rejected: ["one"], workDir: dir, voiceRequest: async () => ({ audio_base64: audio }), size: { fps: 10, width: 320, height: 180 } });
  assert.deepStrictEqual(out.plan.scenes.map((s) => s.clip), [null, null]);
  const lengths = out.plan.scenes.map((s) => s.seconds);
  assert.ok(Math.abs(lengths[0] - 10.3) < 0.2 && Math.abs(lengths[1] - 11.3) < 0.2, JSON.stringify(lengths));
  assert.ok(Math.abs(out.narration[0].startTime - 2) < 0.01);
  assert.ok(out.seconds - (out.narration[1].startTime + out.narration[1].duration) > 2.8);
  assert.strictEqual(out.narration.length, 2);
  assert.ok(Math.abs(out.narration[1].startTime - (out.plan.scenes[0].seconds + 0.3)) < 0.11);
  const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out.path]).toString();
  assert.match(probe, /video[\s\S]*audio/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Scene Details stay with their scene when reordered and reach the one script call in order", async () => {
  const seen = [];
  const ask = async ({ system, content }) => {
    seen.push({ system, text: content.map((c) => c.text || "").join("") });
    return [];
  };
  const scenes = [
    { id: "bed", features: [], seconds: 7, details: "Freshly painted" },
    { id: "kitchen", features: [], seconds: 7, details: "Remodeled in 2025", summary: "island in front" },
  ];
  for (const order of [scenes, [...scenes].reverse()]) await writeScript({ scenes: order, propertyInfo: "Single story", ask });
  assert.match(seen[0].text, /Property information: Single story[\s\S]*Scene id: bed[\s\S]*Freshly painted[\s\S]*Scene id: kitchen[\s\S]*Remodeled in 2025/);
  assert.match(seen[1].text, /Scene id: kitchen[^\n]*\n[^\n]*\n[^\n]*island in front\nScene Details from the subscriber: Remodeled in 2025[\s\S]*Scene id: bed[\s\S]*Freshly painted/);
  assert.match(seen[0].system, /one cohesive narrative/);
});

test("only the approved movement prompts may use the 3 second single-reference clip", () => {
  const { enforceScopeRules, buildPrompt, klingClipSeconds } = require("../src/lib/klingMotion");
  const { AI_MOTION_PROMPTS } = require("../src/lib/cinematicVision");
  const frame = { singleReferenceShortClip: true, roomType: "living room", customPrompt: AI_MOTION_PROMPTS.push_center };
  enforceScopeRules(frame);
  assert.strictEqual(buildPrompt(frame), AI_MOTION_PROMPTS.push_center);
  assert.strictEqual(klingClipSeconds(frame), 3);
  assert.throws(() => enforceScopeRules({ ...frame, customPrompt: "add furniture" }));
});
