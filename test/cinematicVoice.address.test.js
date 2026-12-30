const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const { recordLines } = require("../src/lib/cinematicVoice");

test("the engine's voice says house numbers the way people do", async () => {
  const sent = [];
  const request = async ({ text }) => { sent.push(text); return { audio_base64: "" }; };
  const workDir = fs.mkdtempSync(os.tmpdir() + "/voice-");
  await recordLines({ lines: [{ id: "a", line: "Come see it. This is 234 Oak St. Call today." }], workDir, probe: async () => 1, request });
  assert.strictEqual(sent[0], "Come see it. This is two thirty-four Oak St. Call today.");
});
