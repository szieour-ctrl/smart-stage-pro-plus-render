// lib/approvedNarration.js — the finished video speaks the script the subscriber approved (demo jobs, job.approvedNarration).
// Each group is one continuous ElevenLabs passage, recorded BEFORE any picture is rendered, so a script that cannot fit
// stops the job before any paid motion. Nothing is rewritten, trimmed or sped up, and the video is never lengthened:
// only the cut between two photos inside a group may move, and only where both scenes can give or take the time.
const fs = require("fs");
const path = require("path");
const https = require("https");
const presetScene = require("./presetScene");
const { resolveDuration } = require("./motionPresets");
const { demoClipSeconds, isDemoAiMotion } = require("./klingMotion");
const { textForVoice } = require("./narrationGen");
const { cached } = require("./narrationCache");
const { probeDuration, computeClipTimeline, REVEAL_OPENER_DURATION, REVEAL_CONTINUATION_DURATION, REVEAL_WIPE_DURATION, NARRATION_END_BUFFER_SECONDS } = require("./assemble");

const MODEL = "eleven_v4";   // the model the renderer already narrates with
const MIN_SCENE = 4, MAX_SHIFT = 2, IGNORE_SHIFT = 0.3;

// ── THE PLAN ── the clip lengths and joins the frame loop in renderPipeline.js is about to produce.
function plannedClips(job, frames) {
  const durations = [], cuts = [];
  frames.forEach((frame, i) => {
    const isLast = i === frames.length - 1;
    const pads = (frame.introOutroPaddingSeconds || 0) + (frame.narrationClipPaddingSeconds || 0);
    let seconds, cut = false;
    if (presetScene.presetFor(job, frame) || frame.sceneStyle) { seconds = presetScene.clipSeconds(frame, isLast); cut = !isLast; }
    else if (frame.useAiMotion) seconds = job.demoMotion && isDemoAiMotion(frame.klingMotionPreset) ? demoClipSeconds(frame) : resolveDuration(frame);
    else if (frame.useRevealEffect && frame.isBeforeAfter && frame.beforeLocalPath) seconds = (frame.sceneBaseSeconds || REVEAL_OPENER_DURATION + REVEAL_CONTINUATION_DURATION - REVEAL_WIPE_DURATION) + pads;
    else seconds = resolveDuration(frame);
    durations.push(seconds);
    cuts.push(cut);
  });
  return { durations, cuts };
}

// ── RECORDING ── character timings come back with the audio. A voice model that refuses the timed request is asked
// again without it, and the timings are then estimated from the length of the recording.
function post(url, body, apiKey) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = https.request(url, { method: "POST", headers: { "xi-api-key": apiKey, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.setTimeout(3 * 60 * 1000, () => req.destroy(new Error("The voice service did not answer in time.")));
    req.on("error", reject);
    req.end(text);
  });
}

async function speak(text, voiceId, apiKey, send = post) {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`;
  const body = { text, model_id: MODEL };
  const timed = await send(`${url}/with-timestamps`, body, apiKey);
  if (timed.status === 200) {
    const data = JSON.parse(timed.body.toString("utf8"));
    return { audio: Buffer.from(data.audio_base64, "base64"), alignment: data.alignment || null };
  }
  if (![400, 404, 422].includes(timed.status)) throw new Error(`ElevenLabs error (status ${timed.status}): ${timed.body.toString("utf8").slice(0, 300)}`);
  const plain = await send(url, body, apiKey);
  if (plain.status !== 200) throw new Error(`ElevenLabs error (status ${plain.status}): ${plain.body.toString("utf8").slice(0, 300)}`);
  return { audio: plain.body, alignment: null };
}

// When the voice reaches a character, and when it stops speaking.
function timing(alignment, textLength, seconds) {
  const starts = alignment && alignment.character_start_times_seconds, ends = alignment && alignment.character_end_times_seconds;
  const usable = starts && ends && starts.length === textLength && ends.length === textLength;
  return {
    measured: !!usable,
    at: (offset) => (usable ? starts[Math.min(offset, textLength - 1)] : (seconds * offset) / Math.max(textLength, 1)),
    end: usable ? ends[textLength - 1] : seconds,
  };
}

// ── CHECK ── every passage must finish before the next one starts, and the last before the music-only ending.
function conflicts(passages, takes, timeline) {
  const last = timeline[timeline.length - 1], total = last.startTime + last.duration;
  return passages.map((p, i) => {
    const start = timeline[p.first].startTime, next = passages[i + 1];
    const window = (next ? timeline[next.first].startTime : total - NARRATION_END_BUFFER_SECONDS) - start;
    return takes[i] && takes[i].time.end > window + 0.05 ? { name: p.name, needed: takes[i].time.end, window } : null;
  }).filter(Boolean);
}
const conflictMessage = (list) => "The approved narration does not fit: " + list.map((c) =>
  `${c.name} takes ${c.needed.toFixed(1)} s to say and has ${c.window.toFixed(1)} s (${(c.needed - c.window).toFixed(1)} s over)`).join("; ") +
  ". Nothing was shortened or sped up. Trim those words in the storyboard, then render again.";

// ── ALIGN ── move a cut inside a group toward the moment the voice reaches that photo's words. A Scene Style, a Room
// Reveal and a Hero Shot keep their designed length, and an AI clip stays 3 s, so the group and the video keep theirs.
const flexible = (frame) => !frame.sceneStyle && !frame.aiStyle && !frame.isHeroShot && !(frame.useRevealEffect && frame.isBeforeAfter && frame.beforeLocalPath)
  && !(frame.useAiMotion && !frame.sceneBaseSeconds);
function resize(frame, delta) {
  if (frame.sceneBaseSeconds) frame.sceneBaseSeconds += delta;
  if (frame.durationSeconds) frame.durationSeconds += delta;
}
function align(job, frames, passages, takes) {
  const original = plannedClips(job, frames).durations, moved = frames.map(() => 0), log = [];
  passages.forEach((p, g) => {
    for (let k = 1; k < p.images.length; k++) {
      const left = p.first + k - 1, right = p.first + k;
      const offset = p.images[k].offset;
      if (offset === null || !takes[g] || !flexible(frames[left]) || !flexible(frames[right])) continue;
      const { durations, cuts } = plannedClips(job, frames);
      const timeline = computeClipTimeline(durations, cuts);
      const want = timeline[p.first].startTime + takes[g].time.at(offset) - timeline[right].startTime;
      const room = (i) => ({ grow: MAX_SHIFT - moved[i], shrink: Math.min(MAX_SHIFT + moved[i], Math.max(0, original[i] + moved[i] - MIN_SCENE)) });
      const delta = Math.round(Math.max(-Math.min(room(left).shrink, room(right).grow), Math.min(want, room(left).grow, room(right).shrink)) * 100) / 100;
      if (Math.abs(delta) < IGNORE_SHIFT) continue;
      resize(frames[left], delta); resize(frames[right], -delta);
      moved[left] += delta; moved[right] -= delta;
      log.push({ group: p.name, photo: right + 1, seconds: delta });
    }
  });
  return log;
}

// The approved groups, in video order, with where each photo's words begin in the text sent to the voice.
function passagesFrom(approved, frameCount, address) {
  const list = approved && approved.groups;
  if (!Array.isArray(list) || !list.length) throw new Error("The approved narration did not arrive with this video.");
  let next = 0;
  const passages = list.map((g) => {
    const images = g.images || [], first = next;
    next += images.length;
    const parts = images.map((i) => String(i.text || "").trim());
    const script = parts.filter(Boolean).join(" ");
    let before = "";
    const marked = parts.map((part) => {
      const spoken = textForVoice(before, address);
      const offset = part ? spoken.length + (spoken ? 1 : 0) : null;
      if (part) before = before ? `${before} ${part}` : part;
      return { offset };
    });
    return { name: String(g.name || `Group ${g.number}`), first, script, voice: textForVoice(script, address), images: marked };
  });
  if (next !== frameCount) throw new Error("The approved narration was written for a different set of photos.");
  return passages;
}

// Record, check and align. Returns place(timeline), which puts the recordings on the rendered video.
async function record({ job, frames, voiceId, workDir, apiKey, synth = cached(speak, MODEL), probe = probeDuration }) {
  if (!voiceId) throw new Error(`Voice "${job.voiceKey}" is not configured with a real ElevenLabs voice_id.`);
  const passages = passagesFrom(job.approvedNarration, frames.length, job.address || null);
  const takes = [];
  for (let i = 0; i < passages.length; i++) {   // one at a time: the voice service limits concurrent requests
    const p = passages[i];
    if (!p.voice) { takes.push(null); continue; }
    const { audio, alignment, reused } = await synth(p.voice, voiceId, apiKey);
    const audioPath = path.join(workDir, `approved_narration_${i}.mp3`);
    fs.writeFileSync(audioPath, audio);
    const seconds = await probe(audioPath);
    takes.push({ audioPath, seconds, reused: !!reused, time: timing(alignment, p.voice.length, seconds) });
  }
  // What each group needs and has, for the voice check and for the failure message.
  const groupsReport = (timeline) => {
    const total = timeline[timeline.length - 1].startTime + timeline[timeline.length - 1].duration;
    return passages.map((p, i) => {
      const next = passages[i + 1];
      const window = (next ? timeline[next.first].startTime : total - NARRATION_END_BUFFER_SECONDS) - timeline[p.first].startTime;
      return { name: p.name, needed: takes[i] ? Math.round(takes[i].time.end * 10) / 10 : 0, window: Math.round(window * 10) / 10 };
    });
  };
  const fits = (timeline) => {
    const bad = conflicts(passages, takes, timeline);
    if (bad.length) throw Object.assign(new Error(conflictMessage(bad)), { report: groupsReport(timeline) });
  };
  const planned = () => { const { durations, cuts } = plannedClips(job, frames); return computeClipTimeline(durations, cuts); };
  fits(planned());
  const shifts = align(job, frames, passages, takes);
  fits(planned());
  return {
    shifts,
    report: groupsReport(planned()),
    reused: takes.filter((t) => t && t.reused).length,
    recorded: takes.filter((t) => t && !t.reused).length,
    measured: takes.every((t) => !t || t.time.measured),
    script: passages.map((p) => p.script).filter(Boolean).join(" "),
    place(timeline) {
      fits(timeline);
      return passages.map((p, i) => takes[i] && { audioPath: takes[i].audioPath, startTime: timeline[p.first].startTime, duration: takes[i].seconds, text: p.script }).filter(Boolean);
    },
  };
}

module.exports = { record, plannedClips, passagesFrom, speak, timing, conflicts, conflictMessage, align };
