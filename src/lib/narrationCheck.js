// lib/narrationCheck.js — stage one of the demo test: record the approved script and see that it fits, with no picture,
// no AI motion and no video. The render that follows reuses the recording (lib/narrationCache.js).
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const checks = new Map();
const KEEP_MS = 30 * 60 * 1000;

async function runCheck(job, { setClipLengths, voices, record, apiKey }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "narration-check-"));
  try {
    // The render knows a pair by the downloaded Original; lengths only need to know that there is one.
    const frames = job.frames.map((f) => ({ ...f, beforeLocalPath: f.beforeUrl || null }));
    setClipLengths(job, frames);
    const r = await record({ job, frames, workDir, voiceId: voices[job.voiceKey], apiKey });
    return { status: "done", fits: true, groups: r.report, measured: r.measured, recorded: r.recorded, reused: r.reused, cutsMoved: r.shifts.length };
  } catch (e) {
    if (e.report) return { status: "done", fits: false, groups: e.report, message: e.message };
    return { status: "error", error: e.message };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function start(job, deps) {
  for (const [id, c] of checks) if (Date.now() - c.at > KEEP_MS) checks.delete(id);
  const id = crypto.randomBytes(16).toString("hex");
  checks.set(id, { at: Date.now(), result: { status: "processing" } });
  const done = runCheck(job, deps).then((result) => { checks.set(id, { at: Date.now(), result }); });
  return { id, done };
}

const status = (id) => (checks.get(id) ? checks.get(id).result : null);

module.exports = { start, status, runCheck };
