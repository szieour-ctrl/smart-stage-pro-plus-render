// The finished video speaks the approved script: one recording per group, checked before any picture is made.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const N = require("../src/lib/approvedNarration");
const { computeClipTimeline } = require("../src/lib/assemble");
const presetScene = require("../src/lib/presetScene");

const job = { demoMotion: true, wantsNarration: true, voiceKey: "voice_female_1", address: "3912 Crete Island Ln, Sacramento" };
// Frames as the pipeline holds them after scene lengths and narration padding.
function frames(extra = []) {
  const list = [{ roomType: "exterior" }, { roomType: "openplan" }, { roomType: "openplan" }, { roomType: "exterior" }].map((f, i) => ({ ...f, motionPreset: "push_in", ...extra[i] }));
  presetScene.setSceneLengths(job, list);
  list.forEach((f, i) => {
    f.introOutroPaddingSeconds = i === 0 ? 6 : i === list.length - 1 ? 17 : 0;
    f.narrationClipPaddingSeconds = 0.8;
    if (!f.sceneStyle) f.durationSeconds = f.durationSeconds + 0.8 + f.introOutroPaddingSeconds;
  });
  return list;
}
const approved = (texts) => ({ groups: [[texts[0]], [texts[1], texts[2]], [texts[3]]].map((g, i) => ({ number: i + 1, name: `Group ${i + 1}`, images: g.map((text) => ({ text })) })) });
const timelineOf = (j, list) => { const p = N.plannedClips(j, list); return computeClipTimeline(p.durations, p.cuts); };
// A stand-in voice: 0.4 s a word, with character timings.
const synth = (said) => async (text) => {
  said.push(text);
  const seconds = text.split(/\s+/).length * 0.4;
  const starts = [...text].map((_, i) => (seconds * i) / text.length);
  return { audio: Buffer.from(String(seconds)), alignment: { character_start_times_seconds: starts, character_end_times_seconds: starts.map((s) => s + seconds / text.length) } };
};
const probe = async (p) => Number(fs.readFileSync(p, "utf8"));
const run = (list, texts, said = []) => N.record({ job: { ...job, approvedNarration: approved(texts) }, frames: list, voiceId: "v", apiKey: "k",
  workDir: fs.mkdtempSync(path.join(os.tmpdir(), "an-")), synth: synth(said), probe });

test("one continuous passage per group, in the approved words, placed at each group's first photo", async () => {
  const said = [], list = frames();
  const r = await run(list, ["Welcome home.", "The kitchen opens to", "the dining room.", "Call today."], said);
  assert.deepStrictEqual(said, ["Welcome home.", "The kitchen opens to the dining room.", "Call today."]);
  assert.strictEqual(r.script, "Welcome home. The kitchen opens to the dining room. Call today.");
  const timeline = timelineOf(job, list), placed = r.place(timeline);
  assert.deepStrictEqual(placed.map((s) => s.startTime), [timeline[0].startTime, timeline[1].startTime, timeline[3].startTime]);
});

test("only the house number in the closing sentence is respelled for the voice", async () => {
  const said = [];
  const r = await run(frames(), ["Welcome.", "Here.", "There.", "This is 3912 Crete Island Ln. Call today."], said);
  assert.match(said.at(-1), /^This is thirty-nine twelve Crete Island Ln\./);
  assert.match(r.script, /This is 3912 Crete Island Ln\./);
});

test("a passage that cannot fit stops the job and says by how much; nothing is shortened", async () => {
  const long = Array.from({ length: 60 }, () => "word").join(" ");
  await assert.rejects(run(frames(), ["Hi.", long, "", "Bye."]), /Group 2 takes 24\.0 s to say and has [\d.]+ s \([\d.]+ s over\)\. Nothing was shortened/);
});

test("the last passage must finish before the music-only ending", async () => {
  const list = frames(), timeline = timelineOf(job, list), last = timeline.at(-1);
  const words = Math.ceil((last.duration - 1) / 0.4);
  await assert.rejects(run(list, ["Hi.", "a", "b", Array.from({ length: words }, () => "w").join(" ")]), /Group 3 takes/);
});

test("a cut inside a group follows the words; the group and the video keep their length", async () => {
  const list = frames(), before = timelineOf(job, list);
  const r = await run(list, ["Hi.", "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty", "then.", "Bye."]);
  const after = timelineOf(job, list);
  assert.strictEqual(r.shifts.length, 1);
  assert.ok(r.shifts[0].seconds > 0 && r.shifts[0].seconds <= 2);
  assert.ok(Math.abs(after[3].startTime - before[3].startTime) < 0.02, "the next group starts when it did");
  assert.ok(Math.abs(after.at(-1).startTime + after.at(-1).duration - before.at(-1).startTime - before.at(-1).duration) < 0.02);
});

test("designed lengths never move: Scene Styles, Room Reveals and Hero Shots", async () => {
  for (const extra of [{ motionPreset: "kb_zoom" }, { isHeroShot: true }, { useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "/x" }]) {
    const list = frames([{}, {}, extra]);
    const r = await run(list, ["Hi.", "one two three four five six seven eight nine ten eleven twelve", "then.", "Bye."]);
    assert.deepStrictEqual(r.shifts, [], JSON.stringify(extra));
  }
});

test("a script written for other photos is refused", async () => {
  await assert.rejects(N.record({ job: { ...job, approvedNarration: approved(["a", "b", "c", "d"]) }, frames: frames().slice(1), voiceId: "v", workDir: os.tmpdir() }), /different set of photos/);
});

test("the timed request falls back to the plain one when the voice model refuses it", async () => {
  const urls = [];
  const out = await N.speak("Hi", "v1", "k", async (url) => { urls.push(url); return url.endsWith("with-timestamps") ? { status: 422, body: Buffer.from("no") } : { status: 200, body: Buffer.from("mp3") }; });
  assert.strictEqual(out.alignment, null);
  assert.strictEqual(urls.length, 2);
  await assert.rejects(N.speak("Hi", "v1", "k", async () => ({ status: 401, body: Buffer.from("bad key") })), /status 401/);
});

test("the pipeline records before any picture is made, and legacy narration is untouched without an approved script", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/renderPipeline.js"), "utf8");
  assert.ok(src.indexOf("approvedNarration.record(") < src.indexOf("presetScene.startClip("));
  assert.ok(src.indexOf("approvedNarration.record(") < src.indexOf("generateMusic({"));
  assert.match(src, /if \(job\.wantsNarration && job\.approvedNarration\)/);
  assert.match(src, /\} else if \(job\.wantsNarration\) \{/);
});
