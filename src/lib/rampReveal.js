// rampReveal.js — which join each walkthrough Room Reveal gets, and the builder for the ramp ones.
//
//   opening / closing scene        → wipe (unchanged)
//   middle reveal, Ken Burns       → wipe, zoom ramp, swipe ramp, in rotation by final order
//   middle reveal, AI Motion       → Original → zoom ramp → 3 s AI clip → swipe back to Original
//
// Every variant has the same total length as the wipe version, so narration timing does not move.

const path = require("path");
const { spawn } = require("child_process");
const { normalizeClip, NORMALIZE_FPS, REVEAL_OPENER_DURATION, REVEAL_WIPE_DURATION } = require("./assemble");

const AI_CLIP_SECONDS = 3;
const OPENING_SHARE = 0.55; // of the time around the AI clip, the part spent on the Original before it
const KB_ROTATION = ["wipe", "zoom", "swipe"];

function planRevealTransitions(frames) {
  let turn = 0;
  return frames.map((f, i) => {
    const isReveal = !f.useAiMotion && f.useRevealEffect && f.isBeforeAfter && f.beforeLocalPath;
    if (!isReveal) return null;
    if (i === 0 || i === frames.length - 1) return "wipe";
    if (f.revealEngine === "kling") return "ai";
    return KB_ROTATION[turn++ % KB_ROTATION.length];
  });
}

// Frame counts for one reveal. Total matches buildRevealClip: opener + continuation - wipe.
function rampFrames(transition, continuationDuration, fps = NORMALIZE_FPS) {
  const n = (seconds) => Math.round(seconds * fps);
  const total = n(REVEAL_OPENER_DURATION + continuationDuration - REVEAL_WIPE_DURATION);
  if (transition === "ai") {
    const middle = n(AI_CLIP_SECONDS);
    const before = Math.round((total - middle) * OPENING_SHARE);
    return { total, before, middle, after: total - middle - before };
  }
  const before = n(REVEAL_OPENER_DURATION) - n(REVEAL_WIPE_DURATION);
  return { total, before, middle: total - before, after: 0 };
}

function segmentsFor(transition, openerClip, continuationClip, frames) {
  if (transition === "ai") {
    return [[openerClip, frames.before, "cut"], [continuationClip, frames.middle, "zoom"], [openerClip, frames.after, "swipe"]];
  }
  return [[openerClip, frames.before, "cut"], [continuationClip, frames.middle, transition]];
}

async function buildRampClip(openerPath, continuationPath, transition, workDir, outputName, continuationDuration, canvas) {
  const base = path.basename(outputName, path.extname(outputName));
  const [opener, continuation] = await Promise.all([
    normalizeClip(openerPath, workDir, `${base}_ramp_opener`, canvas),
    normalizeClip(continuationPath, workDir, `${base}_ramp_continuation`, canvas),
  ]);
  const outputPath = path.join(workDir, outputName);
  const args = [path.join(__dirname, "rampTransition.py"), "--fps", String(NORMALIZE_FPS), "--out", outputPath];
  for (const [clip, count, join] of segmentsFor(transition, opener, continuation, rampFrames(transition, continuationDuration))) {
    args.push("--seg", clip, String(count), join);
  }
  await new Promise((resolve, reject) => {
    const proc = spawn("python3", args);
    let err = "";
    proc.stderr.on("data", (d) => { err += d; });
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ramp "${transition}" failed (${code}): ${err.slice(-500)}`))));
  });
  return outputPath;
}

// What the site is told about an AI Motion reveal, in the same shape as a standalone AI Motion frame.
const revealOutcome = (frame, i, aiDelivered) => ({
  sequenceOrder: frame.sequenceOrder !== undefined ? frame.sequenceOrder : i,
  outcome: aiDelivered ? "kling" : "ken_burns_fallback",
});

module.exports = { planRevealTransitions, rampFrames, buildRampClip, revealOutcome, AI_CLIP_SECONDS };
