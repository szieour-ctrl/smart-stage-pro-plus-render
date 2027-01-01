const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { cached } = require("../src/lib/narrationCache");
const approvedNarration = require("../src/lib/approvedNarration");
const narrationCheck = require("../src/lib/narrationCheck");
const { setClipLengths, NARRATION_VOICE_LIBRARY } = require("../src/renderPipeline");

const job = (words) => ({
  jobId: "t", demoMotion: true, wantsNarration: true, voiceKey: "voice_female_1",
  approvedNarration: { groups: [{ number: 1, name: "Opening", images: [{ text: words }] }, { number: 2, name: "Closing", images: [{ text: "Come see it." }] }] },
  frames: [{ imageUrl: "a", roomType: "exterior", motionPreset: "auto", sequenceOrder: 0 }, { imageUrl: "b", roomType: "exterior", motionPreset: "auto", sequenceOrder: 1 }],
});
// A stand-in voice: ten characters a second.
const voice = (calls) => async (text) => {
  calls.push(text);
  return { audio: Buffer.from(text), alignment: { character_start_times_seconds: [...text].map((_, i) => i / 10), character_end_times_seconds: [...text].map((_, i) => (i + 1) / 10) } };
};
function setup() {
  const calls = [], folder = fs.mkdtempSync(path.join(os.tmpdir(), "nc-"));
  const synth = cached(voice(calls), "m", { folder, remote: () => null });
  const record = (a) => approvedNarration.record({ ...a, synth, probe: async () => 1 });
  return { calls, deps: { setClipLengths, voices: NARRATION_VOICE_LIBRARY, record, apiKey: "k" }, record };
}

test("the voice check records once and the render reuses the recording", async () => {
  const s = setup();
  const first = await narrationCheck.runCheck(job("Welcome home."), s.deps);
  assert.equal(first.fits, true);
  assert.deepEqual([first.recorded, first.reused], [2, 0]);
  const frames = job("Welcome home.").frames.map((f) => ({ ...f }));
  const j = job("Welcome home.");
  setClipLengths(j, frames);
  const render = await s.record({ job: j, frames, voiceId: NARRATION_VOICE_LIBRARY.voice_female_1, workDir: os.tmpdir(), apiKey: "k" });
  assert.deepEqual([render.recorded, render.reused], [0, 2]);
  assert.equal(s.calls.length, 2);
});

test("an edited passage is the only one recorded again", async () => {
  const s = setup();
  await narrationCheck.runCheck(job("Welcome home."), s.deps);
  const again = await narrationCheck.runCheck(job("Welcome in."), s.deps);
  assert.deepEqual([again.recorded, again.reused], [1, 1]);
});

test("a script that does not fit is reported group by group", async () => {
  const r = await narrationCheck.runCheck(job("long words ".repeat(40).trim()), setup().deps);
  assert.equal(r.fits, false);
  assert.match(r.message, /Opening takes/);
  assert.ok(r.groups[0].needed > r.groups[0].window);
});

test("the voice check lengths are the render's lengths", () => {
  const j = job("x"), frames = j.frames.map((f) => ({ ...f }));
  setClipLengths(j, frames);
  assert.deepEqual(frames.map((f) => [f.introOutroPaddingSeconds, f.narrationClipPaddingSeconds]), [[6, 0.8], [17, 0.8]]);
});
