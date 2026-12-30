// assemble.js — Concatenates motion clips with crossfade transitions,
// mixes in background music, and renders final output formats.

const path = require("path");
const fs = require("fs");
const ffmpeg = require("fluent-ffmpeg");
const { badgeGeometry } = require("./badgeAssets");
const { compositeEndCard } = require("./reelOverlay");

const CROSSFADE_DURATION = 0.6; // seconds between clips
const CUT_DURATION = 0.1;       // after a scene that ends on a shutter: a blink, not a dissolve
// Transition after clip i. cutAfter is only set by demo prototype scenes; every other job cross-fades.
const fadeAfter = (cutAfter, i) => (cutAfter && cutAfter[i] ? CUT_DURATION : CROSSFADE_DURATION);

// ── CONCURRENCY-LIMITED MAP (July 14, 2026 — real test failure) ────────
// Two separate real failures in the same render (a narration frame
// extraction and a clip normalization) both threw resource-exhaustion-
// flavored ffmpeg errors ("Resource temporarily unavailable", "Error
// while opening encoder" on a clip with perfectly clean, even
// dimensions — ruling out the odd-dimension theory from the prior fix).
// Both call sites were launching one ffmpeg process PER CLIP, all at
// once, via unbounded Promise.all — up to 9 simultaneous ffmpeg encodes
// for a 9-frame job. That's a real, plausible cause of exactly this
// class of intermittent failure on a resource-constrained container,
// regardless of which specific resource (CPU, memory, file descriptors)
// is actually the bottleneck. This caps how many run at once instead of
// firing all of them simultaneously — processes the rest as slots free
// up, rather than requiring every clip to fit in memory/CPU at the same
// instant.
async function mapWithConcurrencyLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}
const FFMPEG_CONCURRENCY_LIMIT = 3; // conservative default — revisit if Railway's plan tier is confirmed to have more headroom

// NEW (July 14, 2026 — real test failure) — mirrors
// NARRATION_END_BUFFER_SECONDS in generate-narration-background.js. That
// file sizes the SCRIPT to roughly fit before this buffer; this constant
// is the hard enforcement backstop at mix time, against the real, exact
// video duration rather than an estimate.
const NARRATION_END_BUFFER_SECONDS = 2;

// ── NORMALIZE CLIP (fixes the real root cause of the xfade crash) ────────
// CONFIRMED ROOT CAUSE of "Error reinitializing filters! / Failed to
// inject frame into filter network: Invalid argument" — a real crash from
// a real test job with 4 clips, 2 sourced from Kling (fal.ai's own output
// resolution/fps/codec) and 2 from the local Ken Burns fallback (OpenCV/
// FFmpeg, whatever this codebase already renders at). xfade requires every
// pair of inputs it chains together to share resolution, frame rate, and
// pixel format — concatenateClips() never enforced this, so any mix of
// Kling + Ken Burns clips (or even two Kling clips at different durations/
// fal.ai output settings) was one mismatch away from crashing the whole
// render.
//
// FIX: normalize every clip to identical parameters BEFORE it ever reaches
// the xfade chain, regardless of source. This is deliberately a fixed
// target (1920x1080/30fps/yuv420p) rather than "whatever Kling outputs" —
// Ken Burns clips would still need separate normalization to MATCH
// whatever Kling's native spec is, so pinning both to one target this
// codebase controls is no more work and is robust to fal.ai ever changing
// Kling's default output spec in the future. 1920x1080 matches the final
// 16:9 output exactly, so this adds no redundant scaling at renderFormat()
// time for the common case.
// CHANGE: fps corrected from an initial 30 to 20, to match the EXISTING
// normalization convention already established in klingMotion.js's own
// concatTwoClips() (used for the Before/After continuation feature) —
// confirmed by direct inspection: OUTPUT_W=1920, OUTPUT_H=1080, fps=20,
// format=yuv420p. Using a different fps here would have meant a
// continuation-combined clip (already normalized once, at 20fps, inside
// klingMotion.js) gets silently re-normalized to a SECOND, different fps
// the moment it reaches assemble.js — wasted re-encoding at best, and a
// new source of inconsistency at worst if other clips in the same job
// were normalized to yet a third value. One target, matched across both
// files, is the actual fix — not just "pick a fixed number and move on."
const NORMALIZE_WIDTH  = 1920;
const NORMALIZE_HEIGHT = 1080;
const NORMALIZE_FPS    = 20;

function normalizeClip(clipPath, workDir, index, canvas) {
  const CW = (canvas && canvas.w) || NORMALIZE_WIDTH;
  const CH = (canvas && canvas.h) || NORMALIZE_HEIGHT;
  return new Promise(async (resolve, reject) => {
    const outputPath = path.join(workDir, `normalized_${index}.mp4`);

    // NEW (July 14, 2026 — real test failure) — a real render failed here
    // with "Error while opening encoder for output stream #0:0 - maybe
    // incorrect parameters such as bit_rate, rate, width or height" on
    // clip index 6, with no further detail on WHY. That error message is
    // FFmpeg's generic catch-all for the encoder rejecting the stream —
    // it doesn't say what was actually wrong with the source. Rather than
    // guess, probe the source clip FIRST and log its real properties, so
    // if this happens again the log states the actual cause (corrupt
    // file, zero duration, unusual dimensions) instead of a mystery.
    try {
      const meta = await new Promise((res, rej) => {
        ffmpeg.ffprobe(clipPath, (err, data) => err ? rej(err) : res(data));
      });
      const videoStream = meta.streams?.find(s => s.codec_type === "video");
      console.log(`[normalizeClip] clip ${index} (${clipPath}): ${videoStream?.width}x${videoStream?.height}, duration=${meta.format?.duration}, codec=${videoStream?.codec_name}`);
    } catch (probeErr) {
      // The clip is likely corrupt/unreadable if even ffprobe can't read
      // it — this IS useful diagnostic information, log it and continue
      // to the real normalization attempt below (which will then fail
      // with its own, now-better-understood error).
      console.error(`[normalizeClip] clip ${index} (${clipPath}) failed to probe — likely corrupt or incomplete: ${probeErr.message}`);
    }

    ffmpeg(clipPath)
      .videoFilters([
        // Scale to fit within target dimensions preserving aspect ratio,
        // then pad to exactly the target size — same safe-default pattern
        // already used in renderFormat() below, applied here instead at
        // the per-clip stage so xfade never sees a size mismatch.
        //
        // FIX (July 14, 2026 — real test failure): added
        // force_divisible_by=2. Without it, an unusual source aspect
        // ratio can make force_original_aspect_ratio=decrease compute an
        // intermediate ODD dimension (e.g. 1919 instead of 1920) —
        // libx264's yuv420p output requires both dimensions even, and an
        // odd intermediate size is a well-documented cause of exactly
        // this "Error while opening encoder" failure. This forces the
        // scale step itself to only ever produce even numbers, closing
        // off that failure mode regardless of the source clip's own
        // aspect ratio.
        `scale=${CW}:${CH}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
        `pad=${CW}:${CH}:(ow-iw)/2:(oh-ih)/2`,
        `fps=${NORMALIZE_FPS}`,
      ])
      .outputOptions(["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", canvas ? "ultrafast" : "fast"])
      // Audio is dropped here deliberately — concatenateClips' xfade only
      // ever operates on [x:v] video streams (see lastLabel/nextLabel
      // below), and mixAudio() adds the real soundtrack afterward across
      // the whole concatenated video. Carrying per-clip audio through this
      // step would be discarded work and a second source of format
      // mismatches (Kling clips may have audio tracks with different
      // sample rates than Ken Burns clips, which have none at all).
      .noAudio()
      .output(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(new Error(`Clip normalization failed for ${clipPath} (index ${index}): ${err.message}`)))
      .run();
  });
}

// ── PROBE ACTUAL CLIP DURATION ───────────────────────────────────────────
// The previous version assumed every clip was exactly 4.5s when calculating
// crossfade offsets. That assumption was wrong as soon as duration varied
// even slightly, and caused xfade offsets to be miscalculated — visually
// "swallowing" earlier clips in the sequence (only the last clip appeared
// in testing with 2 frames). Probing real duration fixes this at the root.

function probeDuration(clipPath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(clipPath, (err, metadata) => {
      if (err) return reject(new Error(`ffprobe failed for ${clipPath}: ${err.message}`));
      resolve(metadata.format.duration);
    });
  });
}

// NEW (July 16, 2026 — real render error: closing-card append failed with
// "Error reinitializing filters! ... Invalid argument" on stream #1:0 —
// a genuine format mismatch, not the old resource-exhaustion signature.
// No fps was ever explicitly enforced anywhere in this pipeline; the main
// concatenated video's effective fps just drifts from whatever the
// original clips + several rounds of xfadeChain re-encoding happen to
// produce, while a fresh -loop 1 single-image render defaults to
// whatever ffmpeg's own default is — those two don't reliably match.
// Probing the real value and forcing the closing card to it explicitly
// closes that gap instead of assuming a hardcoded number.
function probeFps(clipPath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(clipPath, (err, metadata) => {
      if (err) return reject(new Error(`ffprobe (fps) failed for ${clipPath}: ${err.message}`));
      const videoStream = (metadata.streams || []).find(s => s.codec_type === "video");
      const rateStr = videoStream?.r_frame_rate || "30/1";
      const [num, den] = rateStr.split("/").map(Number);
      resolve(den ? num / den : 30);
    });
  });
}

// ── COMPUTE CLIP TIMELINE (July 2026 — footage-grounded narration) ──────
// Extracted from concatenateClips' own offset math below — previously
// that math only existed inline, computed and discarded per-transition,
// with no way for anything outside this function to know where a given
// clip actually lands in the final timeline. Narration generation needs
// exactly that: a real start time per clip, to extract a representative
// frame from and to place a narration segment at. Single source of
// truth — concatenateClips now calls this instead of recomputing the
// same math a second time in a way that could drift out of sync with it.
function computeClipTimeline(durations, cutAfter) {
  const timeline = [];
  let cumulativeStart = 0;
  for (let i = 0; i < durations.length; i++) {
    timeline.push({ startTime: Math.max(0, cumulativeStart), duration: durations[i] });
    cumulativeStart += durations[i] - fadeAfter(cutAfter, i);
  }
  return timeline;
}

// Extracts one representative frame from a clip — its own local midpoint,
// independent of where it lands in the crossfaded final timeline (a
// crossfade blends the very start/end of adjacent clips, but the middle
// of any clip is always a clean, representative frame of that room).
function extractMidpointFrame(clipPath, duration, workDir, index) {
  return new Promise((resolve, reject) => {
    const outputPath = path.join(workDir, `narration_frame_${index}.jpg`);
    const midpoint = Math.max(0.1, duration / 2);
    ffmpeg(clipPath)
      .inputOptions([`-ss`, `${midpoint.toFixed(2)}`])
      .outputOptions(["-vframes", "1", "-q:v", "3"])
      .output(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(new Error(`extractMidpointFrame failed for clip ${index}: ${err.message}`)))
      .run();
  });
}

// ── CONCATENATE CLIPS WITH CROSSFADE ─────────────────────────────────────
// Chains xfade filters across all clips in sequence using REAL probed
// durations for offset calculation, not an assumed fixed length.

// ── SINGLE XFADE CHAIN ────────────────────────────────────────────────
// The actual crossfade-chaining logic, extracted so it can run both on a
// full clip set (small jobs) and on individual batches (large jobs) — see
// concatenateClips below for why batching exists. Behavior is identical
// either way: same CROSSFADE_DURATION overlap, same offset math, so
// total transition count and total overlap time stays consistent
// regardless of how many ffmpeg invocations it takes to get there —
// which matters because computeClipTimeline() (used separately, for
// narration placement in renderPipeline.js) assumes that consistency.
function xfadeChain(paths, durations, workDir, outputName, cutAfter = []) {
  if (paths.length === 1) return Promise.resolve(paths[0]);

  return new Promise((resolve, reject) => {
    const outputPath = path.join(workDir, outputName);
    const command = ffmpeg();
    paths.forEach((clip) => command.input(clip));

    let filterParts = [];
    let lastLabel = "0:v";
    let cumulativeOffset = durations[0] - fadeAfter(cutAfter, 0);

    for (let i = 1; i < paths.length; i++) {
      const nextLabel = `${i}:v`;
      const outLabel = i === paths.length - 1 ? "outv" : `v${i}`;
      filterParts.push(
        `[${lastLabel}][${nextLabel}]xfade=transition=fade:duration=${fadeAfter(cutAfter, i - 1)}:offset=${Math.max(0, cumulativeOffset).toFixed(2)}[${outLabel}]`
      );
      lastLabel = outLabel;
      cumulativeOffset += durations[i] - fadeAfter(cutAfter, i);
    }

    // NEW (July 15, 2026 — real render hang, 32+ minutes of total
    // silence with the process itself still healthy per the memory
    // logger): nothing previously bounded how long a single xfadeChain
    // ffmpeg call could run. If the process spawns and then genuinely
    // never emits 'end' OR 'error' — a real ffmpeg hang, not a crash —
    // this used to wait forever with zero recourse. XFADE_TIMEOUT_MS
    // gives it a generous window (this file's own batches are small,
    // ≤3 clips each) before force-killing the process and failing
    // cleanly instead of silently consuming Railway resources forever.
    const XFADE_TIMEOUT_MS = 300000; // 5 min — both formats now assemble concurrently, so ffmpeg runs slower under load
    let settled = false;
    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error(`[xfadeChain] TIMEOUT after ${XFADE_TIMEOUT_MS}ms — killing hung ffmpeg process for ${outputPath}.`);
      try { command.kill("SIGKILL"); } catch (err) { /* best-effort */ }
      reject(new Error(`xfadeChain timed out after ${XFADE_TIMEOUT_MS}ms for ${outputPath} — ffmpeg process spawned but never completed or errored.`));
    }, XFADE_TIMEOUT_MS);

    command
      .complexFilter(filterParts)
      .outputOptions(["-map", "[outv]", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"])
      .output(outputPath)
      .on("end", async () => {
        if (settled) return;
        // FIX (July 15, 2026 — real render failure): ffmpeg's 'end' event
        // firing means the PROCESS reported success, but on a container
        // filesystem under I/O load (which a render with several
        // sequential batch xfadeChain calls definitely has), that can
        // fire microseconds before the output file is actually durably
        // visible on disk. Confirmed real: a genuine 2-clip batch's
        // output (concat_r0_6.mp4) resolved successfully here, then
        // probeDuration's ffprobe call moments later got "No such file
        // or directory" on that exact path. This almost certainly
        // explains the prior silent deaths too — those likely hit this
        // same race, just before the process-level crash handlers
        // existed to catch and log the resulting unhandled rejection
        // instead of the process dying with zero trace.
        //
        // Polling a few times with a short delay before giving up gives
        // the filesystem a moment to catch up rather than trusting the
        // event's timing blindly.
        for (let attempt = 0; attempt < 5; attempt++) {
          if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
            settled = true;
            clearTimeout(timeoutHandle);
            resolve(outputPath);
            return;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        reject(new Error(`xfadeChain reported success but ${outputPath} never became visible on disk after 1s of polling.`));
      })
      .on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        reject(new Error(`Concatenation failed: ${err.message}`));
      })
      .run();
  });
}

// Keeps any single xfadeChain() call's simultaneous open-input count
// bounded. CONFIRMED CAUSE (July 15, 2026 — real render failure, 17
// clips): "Error reinitializing filters! Failed to inject frame into
// filter network: Resource temporarily unavailable" on the LAST stream
// of a 17-input complex filter graph — the exact same resource-
// exhaustion error signature already root-caused once before in this
// file (see mapWithConcurrencyLimit's header comment), but that earlier
// fix only covered too many concurrent ffmpeg PROCESSES (normalizeClip,
// extractMidpointFrame). It never covered this: one single process with
// 17 simultaneous input STREAMS chained through 16 xfade filters in one
// complex filter graph. An 11-clip job rendered fine; 17 didn't — a real
// scaling ceiling, not a one-off.
//
// LOWERED to 3 (July 15, 2026 — same exact death, second time in a row,
// now with even longer clips than the first failure — 11.2s padded vs
// 9.52s last time, same silent cutoff right after the last clip
// normalizes, right at the transition into concatenation's heaviest
// phase). Memory graph data was inconclusive on the first failure, but
// two consecutive identical deaths at growing clip sizes is a strong
// enough pattern to act on rather than wait for cleaner metrics.
const XFADE_BATCH_SIZE = 3;

// ── CONCATENATE CLIPS (batched) ───────────────────────────────────────
async function concatenateClips(clipPaths, workDir, canvas, cutAfter = []) {
  // NEW — normalize every clip BEFORE the single-clip early-return check
  // too. A single Kling clip still needs to end up at a known, consistent
  // resolution/fps/pixel format for mixAudio()/renderFormat() downstream,
  // even though there's no xfade chain to crash with only one clip.
  //
  // FIX (July 14, 2026 — real test failure): was Promise.all, unbounded —
  // see mapWithConcurrencyLimit's header comment for the full reasoning.
  const normalizedPaths = await mapWithConcurrencyLimit(
    clipPaths, FFMPEG_CONCURRENCY_LIMIT, (clip, i) => normalizeClip(clip, workDir, i, canvas)
  );

  if (normalizedPaths.length === 1) {
    return normalizedPaths[0];
  }

  const durations = await Promise.all(normalizedPaths.map(probeDuration));

  // Small jobs: one chain, same as before, no behavior change.
  if (normalizedPaths.length <= XFADE_BATCH_SIZE) {
    return xfadeChain(normalizedPaths, durations, workDir, "concatenated.mp4", cutAfter);
  }

  // Large jobs: divide-and-conquer. Chain each batch of XFADE_BATCH_SIZE
  // clips into an intermediate file (bounded input count per ffmpeg
  // call), probe each intermediate's REAL resulting duration (crossfade
  // overlap means it's shorter than a naive sum of its inputs), then
  // repeat on the intermediates. Keeps going until one file remains.
  //
  // FIX (July 15, 2026 — real render still failed after the first
  // batching attempt): batches were being run through
  // mapWithConcurrencyLimit at FFMPEG_CONCURRENCY_LIMIT=3 — the same
  // pool used for normalizeClip. That was the wrong reuse. normalizeClip
  // is one input per process, so 3 concurrent calls = 3 total open
  // streams, trivial. Each xfadeChain batch call is itself a heavy
  // multi-stream ffmpeg operation — running 3 of THOSE concurrently
  // meant up to 3 processes × 6 inputs ≈ 18 simultaneous streams on the
  // container at once, barely less aggregate load than the original
  // 20-in-one-process failure this was supposed to fix. Confirmed by a
  // real render crashing on batch 1 alone (stream #5:0) — under
  // contention from the other batches starting alongside it. Batches now
  // run strictly sequentially — one xfadeChain call at a time, nothing
  // else competing with it. Costs some wall-clock time; that's the right
  // trade for a step that's failed twice in production.
  let currentPaths = normalizedPaths;
  let currentDurations = durations;
  let currentCuts = normalizedPaths.map((_, i) => !!cutAfter[i]);
  let round = 0;

  while (currentPaths.length > 1) {
    const batches = [];
    for (let i = 0; i < currentPaths.length; i += XFADE_BATCH_SIZE) {
      batches.push({
        paths: currentPaths.slice(i, i + XFADE_BATCH_SIZE),
        durations: currentDurations.slice(i, i + XFADE_BATCH_SIZE),
        cuts: currentCuts.slice(i, i + XFADE_BATCH_SIZE),
      });
    }

    const batchOutputs = [];
    for (let i = 0; i < batches.length; i++) {
      console.log(`[concatenateClips] Round ${round}, batch ${i}/${batches.length - 1} starting (${batches[i].paths.length} clips)...`);
      const out = await xfadeChain(batches[i].paths, batches[i].durations, workDir, `concat_r${round}_${i}.mp4`, batches[i].cuts);
      console.log(`[concatenateClips] Round ${round}, batch ${i}/${batches.length - 1} done.`);
      batchOutputs.push(out);
    }

    // NEW (July 15, 2026 — same crash, second time in a row, at growing
    // clip sizes): every normalized clip and every prior round's
    // intermediate files were sitting on disk for the ENTIRE render with
    // zero cleanup — a real, growing footprint as clip durations
    // increased this session (padded clips went from 7.52s to 9.52s to
    // 11.2s across three consecutive test rounds). currentPaths here are
    // exactly what THIS round just consumed as input and will never be
    // read again — safe to delete now that their outputs exist on disk.
    // Best-effort: a failed cleanup should never crash the render over
    // something that was only ever a disk-space optimization.
    // NEW (July 15, 2026 — found while tracing the missing-file bug
    // above): a batch with a single leftover clip (odd clip counts)
    // passes that file through unchanged in xfadeChain rather than
    // creating a new one — so it ends up in BOTH currentPaths (about to
    // be deleted below) AND batchOutputs (what the NEXT round needs).
    // Excluding anything that's also a batch output from deletion, so a
    // passthrough file doesn't get deleted out from under the round that
    // still needs it.
    const outputSet = new Set(batchOutputs);
    for (const consumedPath of currentPaths) {
      if (outputSet.has(consumedPath)) continue;
      try { fs.unlinkSync(consumedPath); } catch (err) { /* non-fatal */ }
    }

    currentDurations = await Promise.all(batchOutputs.map(probeDuration));
    currentPaths = batchOutputs;
    currentCuts = batches.map((b) => b.cuts[b.cuts.length - 1]); // the join after each batch
    round++;
  }

  // Final result needs to land at the canonical path the rest of the
  // pipeline (mixAudio, renderFormat) already expects.
  const finalPath = path.join(workDir, "concatenated.mp4");
  if (currentPaths[0] !== finalPath) {
    fs.copyFileSync(currentPaths[0], finalPath);
  }
  return finalPath;
}

// ── REVEAL PRESETS — Ken Burns tier (July 17, 2026) ──────────────────────
// Replaces the old hardcoded buildBeforeAfterClip(), which produced the
// exact same wipeleft/0.8s/pull_back+push_in clip regardless of what a
// user picked — confirmed dead-end from the July 16 handoff ("Reveal
// presets... never actually implemented. buildBeforeAfterClip() still
// hardcodes one wipe transition/timing for every preset").
//
// Real, fixed 3-phase structure, locked via the reveal-preset spec
// session (see 06_DECISIONS in Notion):
//   Phase 1 — Opener (1.5s):       vacant/before image, motionRenderer.py
//                                  preset from REVEAL_PRESETS[key].openerMotion
//   Phase 2 — Wipe (0.4s):         ffmpeg xfade between opener and
//                                  continuation, transition type from
//                                  REVEAL_PRESETS[key].wipeTransition
//   Phase 3 — Continuation (4.0s): staged/after image, motionRenderer.py
//                                  preset = the user's End Motion choice
// Total clip duration: 1.5 + 4.0 - overlap... see buildRevealClip's own
// comment for the exact xfade-offset math (wipe duration is TIME SPENT
// crossfading, not extra time added on top of the two phase durations).
//
// pull_back is available as an End Motion on Classic Reveal and Cinematic
// Reveal ([DATE], Sam's explicit call: Ken Burns is deterministic/flat —
// no depth-hallucination risk the way Kling has, so the reasoning that
// gates AI Motion presets doesn't carry over here). Still excluded from
// Luxury Drift, matching that identity's existing push/tilt exclusion,
// pending confirmation either way.
//
// REAL MECHANICAL NOTE (found while making this change, not yet fixed):
// pull_back's own math in motionRenderer.py treats whatever start_zoom
// it's given as the CENTER of its range (max_zoom = start_zoom+0.5,
// min_zoom = start_zoom-0.5), not the literal starting composition.
// Since every Reveal continuation starts fresh at start_zoom=1.0
// (renderPipeline.js hardcodes this for every preset), pull_back as a
// continuation renders its first frame at 1.5x zoom, easing DOWN to 1.0
// — a real, visible jump right after the wipe, independent of the
// opener's own direction. Watch for this on the first real render;
// worth a motionRenderer.py fix if it reads badly.
// RAISED from 4.0 to 6.0 (this session — Sam's request: standardize Ken
// Burns clip duration to match AI Motion/LTX's ~6s continuation, closing
// the gap that was forcing every Ken Burns segment into a tighter
// narration budget than an LTX one got for the same room. New total
// reveal clip length: REVEAL_OPENER_DURATION(1.5) + 6.0 -
// REVEAL_WIPE_DURATION(0.4) = 7.1s — matches a real LTX reveal clip's
// observed 7.12s almost exactly. Confirmed via renderPipeline.js's own
// math (continuationDuration = this constant + any narration padding) —
// raising it here alone is sufficient; nothing else needs to change for
// the padding stack to keep working correctly.
const REVEAL_OPENER_DURATION = 1.5;
const REVEAL_WIPE_DURATION = 0.4;
const REVEAL_CONTINUATION_DURATION = 6.0;

// wipeTransition values are real ffmpeg xfade transition names.
// ASSUMPTION FLAGGED FOR SAM: the locked spec confirms opener motion +
// End Motion exclusions per preset, but did not lock an exact ffmpeg
// transition name per preset — these three are my proposed defaults,
// not yet confirmed. Easy to change, all in one place.
// NOTE (July 18, 2026; updated Sep 10, 2026 — full Kling revert):
// allowedEndMotions mixes two different renderers: Ken Burns presets
// (motionRenderer.py, unchanged names) and Kling presets
// (klingMotion.js's KLING_MOTION_TEMPLATES — previously LTX Fast presets
// from ltxMotion.js's LTX_MOTION_TEMPLATES, swapped out entirely as part
// of the Sep 10 revert). The two namespaces don't collide (confirmed: no
// shared preset names between the two lists), so renderPipeline.js can
// dispatch to the right renderer with a single lookup:
// KLING_MOTION_TEMPLATES[endMotion] existing means Kling, otherwise Ken
// Burns. Kling additions follow each preset's EXISTING characterological
// restriction, not just "add everything": luxury_drift already excludes
// push_in/pull_back/tilt_up/tilt_down (a deliberate lateral-only
// identity) — its Kling additions exclude cinematic_push for the
// identical reason (it's a push-in motion). water_motion/outdoor_breeze
// are exterior-only (enforced at runtime by klingMotion.js's
// enforceScopeRules, not filtered out of this static list) — the frontend
// dropdown still needs its own room-type-aware filtering as follow-up UI
// work, not done in this pass. pull_back_wide (named "room_reveal" until
// the Sep 10, 2026 rename — see klingMotion.js) is intentionally NOT
// included anywhere — Sam's call, "NO Open Plan AI Motion right now"
// (unchanged by the Kling revert — this was a scope decision about the
// preset itself, not about which engine renders it).
//
// REMOVED (Sep 10, 2026): micro_zoom_out and micro_dolly_back, from all
// three lists below. Both were LTX-only presets with no Kling equivalent
// — build-video-demo.html's standalone dropdown maps both to Kling's
// pull_back_wide as a same-visual substitute, but pull_back_wide is
// excluded from Reveal's End Motion namespace entirely (see above) — so
// for Reveal specifically, these two are dropped rather than substituted.
// Compound Ken Burns presets (added [DATE]) — available to every Reveal
// identity, including Luxury Drift (Sam's explicit call: these 11 NEW
// names override Luxury Drift's push/pull/tilt exclusion above — that
// exclusion is otherwise UNCHANGED, push_in/pull_back/tilt_up/tilt_down
// still stay out of Luxury Drift's list below). Mirrors autoSelect.js's
// and build-video-demo.html's COMPOUND_END_MOTIONS constant exactly —
// keep all three in sync.
const COMPOUND_END_MOTIONS = [
  "soft_push_float_push", "soft_push_float_diagonal",
  "soft_push_float_push_diagonal", "soft_push_float_gentle_diagonal",
  "soft_push_float_strong_push",
  "push_tilt_up", "push_tilt_down",
  "push_pan_left", "push_pan_right",
  "pan_left_push", "pan_right_push",
  // Oct 18, 2026 — pull-back + pan family (Ken Burns only; real photo pixels,
  // never AI Motion, which would invent content when pulling back).
  "pull_back_pan_left", "pull_back_pan_right",
  "pan_left_pull_back", "pan_right_pull_back",
];

const REVEAL_PRESETS = {
  // FINAL MODEL (July 19, 2026, Sam's explicit correction after two
  // wrong attempts — no more drift): there is no 4th preset. There are
  // exactly 3 reveal identities, same fixed Ken Burns opener + wipe each,
  // used under EITHER engine. What changes between engines is ONLY the
  // End Motion (continuation) — Ken Burns names when the clip's engine is
  // Ken Burns, Kling names when it's AI Motion (renamed from LTX names as
  // part of the Sep 10, 2026 full Kling revert). Billing is decided by the
  // engine alone (frame.motion), never by which specific preset or End
  // Motion was picked — see video-job.js's usesAiMotion() and
  // renderPipeline.js's reveal branch for where that's actually enforced.
  //
  // allowedEndMotions below therefore lists BOTH namespaces together —
  // this is the full set of continuations this preset identity supports
  // across either engine, not something shown all at once. The frontend
  // filters to just the Ken-Burns-named entries or just the Kling-named
  // entries depending on which engine tab is active (build-video-demo.html);
  // renderPipeline.js dispatches on the actual chosen endMotion's
  // namespace (KLING_MOTION_TEMPLATES[endMotion] existing means Kling),
  // which naturally agrees with whatever the filtered UI could have sent.
  classic_reveal: {
    label: "Classic Reveal",
    openerMotion: "soft_hold",
    wipeTransition: "wipeleft",
    allowedEndMotions: [
      "push_in", "pull_back", "float_pull_back", "pan_left", "pan_right", "tilt_up", "tilt_down", "drift", "float", "luxury_parallax",
      ...COMPOUND_END_MOTIONS,
      "cinematic_push", "luxury_drift", "floating_camera_drift", "architectural_glide", "corner_to_corner_drift",
      "orbit_arc", "rack_focus", "drone_boom_up", "crane_up", "crane_down", "parallax_push", "pan_zoom_reveal",
      "living_room_ambient", "fireplace_flicker", "water_motion", "outdoor_breeze",
    ],
  },
  luxury_drift: {
    label: "Luxury Drift",
    openerMotion: "soft_hold",
    // "circleopen" reads as a center-out reveal rather than a directional
    // wipe — matches the "elegant lateral drift" identity better than a
    // hard-left wipe would.
    wipeTransition: "circleopen",
    allowedEndMotions: [
      "drift", "float_pull_back", "pan_left", "pan_right", "float", "luxury_parallax",
      ...COMPOUND_END_MOTIONS,
      // Push-in-feeling motions (Ken Burns push_in/pull_back/tilt_up/
      // tilt_down, Kling cinematic_push/rack_focus) deliberately excluded
      // on both namespaces — this preset's identity is purely lateral.
      // The 11 compounds above, and float_pull_back, are the deliberate
      // exceptions (Sam's call) despite several containing a push phase.
      "luxury_drift", "floating_camera_drift", "architectural_glide", "corner_to_corner_drift",
      "orbit_arc", "drone_boom_up", "crane_up", "crane_down", "pan_zoom_reveal",
      "living_room_ambient", "fireplace_flicker", "water_motion", "outdoor_breeze",
    ],
  },
  cinematic_reveal: {
    label: "Cinematic Reveal",
    openerMotion: "restrained_push",
    // "smoothleft" (softer falloff than wipeleft) to differentiate from
    // Classic Reveal's harder wipe, and to match the gentler continuous-
    // push feel of a restrained_push opener.
    wipeTransition: "smoothleft",
    allowedEndMotions: [
      "push_in", "pull_back", "float_pull_back", "pan_left", "pan_right", "tilt_up", "tilt_down", "drift", "float", "luxury_parallax",
      ...COMPOUND_END_MOTIONS,
      "cinematic_push", "luxury_drift", "floating_camera_drift", "architectural_glide", "corner_to_corner_drift",
      "orbit_arc", "rack_focus", "drone_boom_up", "crane_up", "crane_down", "parallax_push", "pan_zoom_reveal",
      "living_room_ambient", "fireplace_flicker", "water_motion", "outdoor_breeze",
    ],
  },
};

// beforeClipPath is always a pre-rendered motionRenderer.py Ken Burns
// clip, at REVEAL_OPENER_DURATION using the preset's openerMotion.
// afterClipPath, at continuationDurationOverride (or
// REVEAL_CONTINUATION_DURATION if omitted), is EITHER another
// motionRenderer.py clip (Ken Burns continuation) OR a raw fal.ai Kling
// download (AI Motion continuation, via klingMotion.js's
// generateKlingRevealContinuation) — this function no longer assumes
// which, since both are normalized to identical format internally before
// the wipe (see the fix inside, Sep 11, 2026). This function ONLY does
// the wipe compositing; it does not call motionRenderer.py or Kling
// itself, so the caller (renderPipeline.js) controls exactly what source
// images/clips and durations went into each phase.
//
// continuationDurationOverride (July 18, 2026) — lets renderPipeline.js's
// intro/outro narration padding (+5s on the last clip) actually reach a
// Reveal Preset's continuation phase. Without this, a padded reveal clip
// silently rendered at the bare fixed duration anyway — confirmed as the
// real cause of a narration cutoff on a real render (see renderPipeline.js's
// padding-block comment for the full diagnosis). The xfade `offset` math
// doesn't need to change for this — offset only depends on opener/wipe
// durations, both still fixed, since it's measured from the start of the
// FIRST input regardless of how long the second input's trimmed clip is.
function buildRevealClip(beforeClipPath, afterClipPath, presetKey, workDir, outputName, continuationDurationOverride, canvas) {
  return new Promise(async (resolve, reject) => {
    const preset = REVEAL_PRESETS[presetKey];
    if (!preset) {
      reject(new Error(`buildRevealClip: unknown reveal preset "${presetKey}"`));
      return;
    }
    const outputPath = path.join(workDir, outputName);
    const continuationDuration = continuationDurationOverride || REVEAL_CONTINUATION_DURATION;

    // FIX (Sep 11, 2026 — real render failure, confirmed from a live job's
    // log: "Error reinitializing filters! / Failed to inject frame into
    // filter network: Invalid argument"). This is the EXACT same crash
    // signature normalizeClip's own header comment already diagnosed and
    // fixed for concatenateClips()/xfadeChain() on July 14, 2026 — xfade
    // requires every pair of inputs it chains to share resolution, frame
    // rate, and pixel format, and this function's xfade call below never
    // enforced that. It went unnoticed here specifically because until
    // today's full Kling revert, this function's afterClipPath was always
    // either a motionRenderer.py Ken Burns clip (same format as
    // beforeClipPath by construction) or an LTX-generated clip that
    // apparently happened to come back at a compatible format. Kling's
    // raw fal.ai output does not — same root cause as the July 14 crash,
    // just reappearing in a code path that was never given the fix that
    // already exists elsewhere in this same file.
    //
    // Reuses normalizeClip() directly rather than re-deriving a second
    // copy of the same scale/pad/fps/pixel-format logic — same "don't
    // duplicate what already exists" principle this codebase repeats
    // throughout. Named indices (not plain numbers) since workDir is
    // shared across every frame AND with concatenateClips()'s own
    // normalizeClip(clip, workDir, i) calls on the SAME job — a numeric
    // index here could silently collide with and overwrite an unrelated
    // clip's normalized output from elsewhere in the same render.
    const baseName = path.basename(outputName, path.extname(outputName));
    let normalizedBefore, normalizedAfter;
    try {
      [normalizedBefore, normalizedAfter] = await Promise.all([
        normalizeClip(beforeClipPath, workDir, `${baseName}_reveal_opener`, canvas),
        normalizeClip(afterClipPath, workDir, `${baseName}_reveal_continuation`, canvas),
      ]);
    } catch (err) {
      reject(new Error(`Reveal Preset "${presetKey}" clip normalization failed before the wipe could even run: ${err.message}`));
      return;
    }

    // xfade's `offset` is measured from the start of the FIRST input and
    // marks where the crossfade begins — so offset = openerDuration - wipeDuration
    // means the crossfade starts wipeDuration seconds before the opener
    // clip ends, and finishes exactly as the opener clip's trimmed length
    // runs out. Total output duration = openerDuration + continuationDuration - wipeDuration
    // (the wipe is time SHARED between the two phases, not added on top).
    const offset = REVEAL_OPENER_DURATION - REVEAL_WIPE_DURATION;

    ffmpeg()
      .input(normalizedBefore)
      .input(normalizedAfter)
      .complexFilter([
        `[0:v]trim=duration=${REVEAL_OPENER_DURATION},setpts=PTS-STARTPTS[opener]`,
        `[1:v]trim=duration=${continuationDuration},setpts=PTS-STARTPTS[continuation]`,
        `[opener][continuation]xfade=transition=${preset.wipeTransition}:duration=${REVEAL_WIPE_DURATION}:offset=${offset}[out]`,
      ])
      .outputOptions(["-map", "[out]", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"])
      .output(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(new Error(`Reveal Preset "${presetKey}" wipe failed: ${err.message}`)))
      .run();
  });
}

// ── MIX AUDIO — music + optional narration segments ────────────────────
//
// CHANGE (July 14, 2026 — footage-grounded narration rebuild): REPLACES
// the single continuous narrationPath model. Narration is now generated
// as separate segments, one per room/clip, each with its own real start
// time in the final timeline (computed via computeClipTimeline — see its
// header comment). Each segment gets adelay'd to its real position, all
// segments are mixed together into one combined narration stream, THEN
// that combined stream goes through the same sidechain-ducking-against-
// music approach as before. narrationSegments is an array of
// { audioPath, startTime } — empty/absent means music-only, same as the
// old narrationPath being absent.
//
// knownVideoDuration (new, July 17, 2026): assembleVideo now computes the
// real final duration from known values (see its header comment for the
// full race-condition reasoning) and passes it here explicitly, rather
// than this function re-probing videoPath itself via ffprobe on a file
// that may have just been written moments earlier. Falls back to probing
// if omitted, so this stays safe to call directly (e.g. future tooling,
// tests) without always needing a caller to compute it first.

function mixAudio(videoPath, musicPath, workDir, narrationSegments, knownVideoDuration) {
  return new Promise(async (resolve, reject) => {
    try {
      const outputPath = path.join(workDir, "with_music.mp4");
      const videoDuration = knownVideoDuration != null ? knownVideoDuration : await probeDuration(videoPath);
      const musicDuration = await probeDuration(musicPath);
      const fadeOutStart = Math.max(0, videoDuration - 1.5);
      const hasNarration = narrationSegments && narrationSegments.length > 0;

      // FIX (July 17, 2026 — third attempt at the same underlying bug):
      // music_fitted.mp3 is shorter than the real final videoDuration
      // (closing card + real per-clip duration variance both add time
      // AFTER music is generated in renderPipeline.js Step 2), so it
      // needs to be extended to cover the whole video. Two prior attempts
      // both failed on real renders: the `aloop` FILTER mishandles a
      // partial final loop on compressed audio; `-stream_loop` on the
      // INPUT then also produced dead silence on a real test — and
      // musicGen.js confirms music_fitted.mp3 has no baked-in silence at
      // all (fitTrackToDuration always loops+trims to a fully-packed
      // file), which rules out the "silent tail" theory the second fix
      // was chasing. Root cause of the stream_loop failure is unconfirmed
      // (possibly a version-specific quirk combining -stream_loop with
      // -filter_complex on this container's ffmpeg build), but rather
      // than debug that further, this switches to plain `concat` —
      // the exact same filter xfadeChain already uses reliably for every
      // clip transition in this codebase all session. The music file is
      // added as N separate inputs (enough copies to cover videoDuration)
      // and concatenated explicitly in the filtergraph, then atrim cuts
      // it to the exact needed length. No input-level looping involved.
      const musicCopies = Math.max(1, Math.ceil(videoDuration / musicDuration));

      const command = ffmpeg().input(videoPath);
      for (let i = 0; i < musicCopies; i++) {
        command.input(musicPath);
      }
      // Music occupies input indices 1..musicCopies; narration (if any)
      // starts right after.
      const narrationStartIndex = 1 + musicCopies;

      let filterParts;
      const musicInputLabels = [];
      for (let i = 0; i < musicCopies; i++) {
        musicInputLabels.push(`[${i + 1}:a]`);
      }
      // Single copy needs no concat at all — just alias it directly so
      // the rest of the graph can always reference [music_looped]
      // uniformly regardless of how many copies were needed.
      const musicLoopedFilter =
        musicCopies === 1
          ? `[1:a]anull[music_looped]`
          : `${musicInputLabels.join("")}concat=n=${musicCopies}:v=0:a=1[music_looped]`;

      if (hasNarration) {
        narrationSegments.forEach((seg) => command.input(seg.audioPath));

        filterParts = [
          musicLoopedFilter,
          // FIX #2 (Sam's feedback, real render — still too loud): 0.35
          // wasn't enough headroom. Dropping further to 0.2, and
          // tightening the sidechain ducking itself (lower threshold =
          // engages more easily, higher ratio = ducks harder once
          // engaged) so music is genuinely a soft bed under narration,
          // not competing with it.
          `[music_looped]atrim=0:${videoDuration.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=1.5,volume=0.35[music_faded]`,
        ];

        // Each segment: fade in/out on its OWN local timeline (0..its own
        // duration), THEN adelay shifts the whole faded clip to its real
        // position in the final video. Order matters — afade's st= values
        // are relative to the stream's own start, so they have to be
        // applied before the stream gets shifted forward.
        //
        // NEW (July 14, 2026 — Sam's speed-correction suggestion): each
        // segment is ALSO hard-capped (atrim) at the real gap before the
        // next segment starts. narrationGen.js already corrects for this
        // by regenerating a too-long segment at a faster ElevenLabs
        // `speed` — but that correction is clamped to ElevenLabs' real
        // 0.7–1.2 range, so a segment whose natural length wildly exceeds
        // its window even at max speed could still theoretically overrun.
        // This is the backstop that guarantees no audible overlap between
        // adjacent room narrations regardless — defense in depth, not the
        // primary fix.
        const delayedLabels = [];
        narrationSegments.forEach((seg, i) => {
          const inputIndex = narrationStartIndex + i; // 0=video, 1..musicCopies=music, rest=narration segments
          const delayMs = Math.round(seg.startTime * 1000);
          const label = `narr_${i}`;
          const nextSeg = narrationSegments[i + 1];
          const capDuration = nextSeg ? Math.max(0.1, nextSeg.startTime - seg.startTime) : seg.duration;
          const fadeOutAt = Math.max(0, Math.min(seg.duration, capDuration) - 0.4);
          filterParts.push(
            `[${inputIndex}:a]afade=t=in:st=0:d=0.3,atrim=end=${capDuration.toFixed(2)},afade=t=out:st=${fadeOutAt.toFixed(2)}:d=0.4,adelay=${delayMs}|${delayMs}[${label}]`
          );
          delayedLabels.push(`[${label}]`);
        });

        // Combine all per-room segments onto the shared timeline into one
        // narration stream — each already sits at its correct offset via
        // adelay above, so amix here is just summing them, not blending
        // overlapping speech (segments shouldn't overlap in practice,
        // since they're spaced by real, non-overlapping clip positions).
        filterParts.push(
          `${delayedLabels.join("")}amix=inputs=${narrationSegments.length}:duration=longest:dropout_transition=0[narration_mixed]`
        );

        // FIX #4 (Sam's feedback, real render — "narration is barely
        // heard" after the loudnorm-removal fix): removing loudnorm from
        // the COMBINED mix was correct — it was undoing the music
        // balance work. But that also removed the only thing that was
        // guaranteeing narration ITSELF sat at a strong, consistent
        // level regardless of what ElevenLabs happened to output raw.
        // With nothing boosting narration up, the whole mix could end up
        // too quiet overall even with music correctly balanced under it.
        // Normalizing HERE — narration alone, before it ever touches
        // music — fixes that without reintroducing the original bug:
        // this loudnorm only ever sees narration, so it has no way to
        // rebalance music back up the way normalizing the combined mix
        // did.
        filterParts.push(`[narration_mixed]loudnorm=I=-16:TP=-1.5:LRA=11[narration_all]`);

        // Defensive cap — same reasoning as the single-track version this
        // replaces: even with real per-clip timestamps, guarantee nothing
        // plays into the final buffer before the video ends.
        //
        // FIX (July 18, 2026 — real render, Sam's report: "music stops
        // with narration, and there's still 2s of dead space"): this used
        // to atrim+asplit WITHOUT padding, then rely on the final
        // amix=duration=longest below to extend the mix out to match
        // music_ducked's full length. In practice, amix's duration=longest
        // isn't reliably extending past the point where the SHORTER input
        // (this narration stream, intentionally short by narrationEndCap)
        // ends — a known real-world FFmpeg quirk, not just a theoretical
        // one. The old apad(whole_dur=videoDuration) at the very end of
        // this function (see below) was padding the ALREADY-truncated
        // mix out to the right total length — with silence, not
        // continued music, since by then the real music content inside
        // the mix was already gone. That's exactly the reported bug:
        // music dying early, then dead air filling the rest, instead of
        // narration-free music genuinely continuing through the reserved
        // end buffer. Padding narration to the FULL videoDuration HERE —
        // before it ever reaches sidechaincompress or the final amix —
        // makes both audio streams provably the same length going in, so
        // neither filter's own duration-matching behavior can truncate
        // anything early regardless of how reliable that behavior is.
        const narrationEndCap = Math.max(0, videoDuration - NARRATION_END_BUFFER_SECONDS);
        filterParts.push(`[narration_all]atrim=end=${narrationEndCap.toFixed(2)},apad=whole_dur=${videoDuration.toFixed(2)},asplit=2[narration_for_sidechain][narration_for_mix]`);

        filterParts.push(
          `[music_faded][narration_for_sidechain]sidechaincompress=threshold=0.03:ratio=10:attack=5:release=300[music_ducked]`,
          `[music_ducked][narration_for_mix]amix=inputs=2:duration=longest:dropout_transition=2[premix]`,
          // FIX #3 (Sam's feedback, real render — still no noticeable
          // volume change despite two real upstream fixes): loudnorm
          // here was normalizing the COMBINED mix's overall integrated
          // loudness to -16 LUFS, with zero awareness of the internal
          // music/narration balance everything upstream was carefully
          // tuning. If hitting that target meant boosting music's
          // relative contribution back up, loudnorm would do exactly
          // that — silently undoing the volume=0.2 + sidechain ducking
          // work above. Replaced with alimiter, which only prevents
          // clipping (a safety ceiling) and does nothing to re-balance
          // the mix — so the upstream tuning actually survives to the
          // final output now.
          `[premix]alimiter=limit=0.95[audio_out]`,
        );
      } else {
        filterParts = [
          musicLoopedFilter,
          // Same concat-based extension as the narration branch above —
          // music needs to cover the real full videoDuration (including
          // any closing card), not just its own original fitted length.
          `[music_looped]atrim=0:${videoDuration.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=1.5,volume=0.6[music_faded]`,
          `[music_faded]loudnorm=I=-16:TP=-1.5:LRA=11[audio_out]`,
        ];
      }

      // FIX (July 17, 2026 — real render, closing card silently truncated):
      // videoPath here is probed AFTER assembleVideo's optional closing-card
      // step, so videoDuration already reflects the full video INCLUDING the
      // appended card. But [audio_out] above (music via amix duration=longest,
      // or narration) only ever spans the ORIGINAL clip timeline — music's own
      // length comes from generateMusic({durationSeconds: totalDuration}) back
      // in renderPipeline.js Step 2, computed before the closing card exists,
      // and narration never extends past its own last segment + buffer either.
      // The old "-shortest" output flag then truncated the OUTPUT to whichever
      // mapped stream was shorter — which was always the audio, landing almost
      // exactly at the end of narration/buffer and silently cutting off the
      // entire closing card that had already rendered fine on the video track.
      // Explicitly padding audio with silence out to the real video duration
      // means -shortest (kept below as a defensive rounding backstop, not the
      // active truncation mechanism) has nothing left to cut.
      filterParts.push(`[audio_out]apad=whole_dur=${videoDuration.toFixed(2)}[audio_out_padded]`);

      command
        .complexFilter(filterParts)
        .outputOptions(["-map", "0:v", "-map", "[audio_out_padded]", "-c:v", "copy", "-c:a", "aac", "-shortest"])
        .output(outputPath)
        .on("end", () => resolve(outputPath))
        .on("error", (err) => reject(new Error(`Audio mix failed: ${err.message}`)))
        .run();
    } catch (err) {
      reject(err);
    }
  });
}

// ── RENDER FORMAT (16:9 master, 9:16 reframe) ────────────────────────────

function renderFormat(inputPath, dimensions, workDir, outputName, nativeVertical) {
  return new Promise((resolve, reject) => {
    const outputPath = path.join(workDir, outputName);
    const [w, h] = dimensions.split("x");

    // Legacy 9:16 reframe crops to the centre of the 16:9 master (only used when native
    // 9:16 is off, i.e. legacy payloads).
    const legacyCrop = dimensions === "1080x1920" && !nativeVertical;
    const filter = legacyCrop
      ? `crop=ih*9/16:ih,scale=${w}:${h}`
      : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;

    // SPEED: when the assembled video is ALREADY the target size (the normal case now —
    // 16:9 clips are 1920x1080 and native 9:16 clips are 1080x1920), the scale/pad is a
    // no-op, so stream-copy instead of re-encoding the entire video a final time.
    ffmpeg.ffprobe(inputPath, (probeErr, meta) => {
      const vs = !probeErr && meta && meta.streams && meta.streams.find((x) => x.codec_type === "video");
      const alreadyTarget = !legacyCrop && vs && String(vs.width) === w && String(vs.height) === h;

      const cmd = ffmpeg(inputPath);
      if (alreadyTarget) {
        cmd.outputOptions(["-c", "copy", "-movflags", "+faststart"]);
      } else {
        cmd.videoFilters(filter)
           .outputOptions(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "copy", "-movflags", "+faststart"]);
      }
      cmd.output(outputPath)
        .on("end", () => resolve(outputPath))
        .on("error", (err) => reject(new Error(`Format render failed (${dimensions}): ${err.message}`)))
        .run();
    });
  });
}

// ── ENTRY POINT ────────────────────────────────────────────────────────

// ── CLOSING CARD (Sam's idea, built July 15, 2026) ──────────────────────
// Text fades in the instant narration's LAST spoken word actually ends
// (not the clip's nominal duration — the real, possibly speed-corrected
// end timestamp, passed in from renderPipeline.js), holds through the
// video's own natural tail. That tail already exists by design: mixAudio
// reserves NARRATION_END_BUFFER_SECONDS (2s) of narration-free video at
// the very end specifically so speech never gets cut off by the video
// ending — this reuses that exact same reserved window rather than
// adding new video length on top of it.
//
// Background is the LAST frame's real source still (not a video-
// extracted frame) at reduced opacity, overlaid on whatever's already
// playing at that point in the timeline (the tail of the last clip's own
// motion) rather than a hard cut to a static image — reads as the shot
// settling into a closing card, not an abrupt swap.
//
// Gracefully skipped (returns the input path unchanged) if timing
// doesn't make sense — e.g. narration ran long enough that there's no
// real tail left to show a card in. A closing card is a nice-to-have;
// it should never be the reason a render fails.
function escapeDrawtext(text) {
  // ffmpeg drawtext treats \ : ' as filter-syntax-significant — escape
  // them so an address with an apostrophe or a colon doesn't break the
  // filter graph or get silently mangled.
  return text.replace(/\\/g, "\\\\\\\\").replace(/:/g, "\\:").replace(/'/g, "\u2019");
}

// ── CLOSING CARD (Sam's idea, rebuilt July 16, 2026; revived + restyled
// this session) ─────────────────────────────────────────────────────
// REPLACES the live-overlay version entirely, which hung THREE separate
// times despite three different targeted fixes (duration cap, font
// family, no font at all) — the last fix (removing the font parameter)
// still hung with total silence for the full 60s timeout, which rules
// out font as the cause and points at something structural in blending
// a looped image live with ongoing video via overlay.
//
// New approach: render the closing card as its own small, completely
// standalone clip — a single still image, no loop-duration ambiguity, no
// second video stream to reconcile via overlay/shortest — using the same
// kind of simple one-input render every normal clip in this pipeline
// already does successfully. Then APPEND it using xfadeChain, the exact
// same proven concatenation machinery that's handled every other
// transition in this video without issue all session. Reuses working
// code instead of patching the same fragile filter graph a fourth time.
//
// REVIVED (this session): this whole system existed and even had
// assembleVideo's own call-site logic ready, but was never actually
// invoked — renderPipeline.js never passed a closingCard object in. Now
// it is (see renderPipeline.js Step 4), using the actual last room
// photo as the background instead of a placeholder.
//
// RESTYLED (this session, Sam's explicit ask): was a flat whole-frame
// darken (eq=brightness=-0.28) — replaced with a real stacked-band
// gradient (see buildGradientBandFilters) so the photo reads through
// clearly outside the text band instead of the entire frame dimming.
// Text color is now configurable (END_FRAME_TEXT_COLOR), not hardcoded
// white. Duration cut from 4.0s to 2.5s per Sam's "2-3s max."
const CLOSING_CARD_DURATION_SECONDS = 2.5;
const CLOSING_CARD_FADE_SECONDS = 0.5;
const CLOSING_CARD_TEXT_COLOR = process.env.END_FRAME_TEXT_COLOR || "white";
const CLOSING_CARD_GRADIENT_STEPS = 16;
const CLOSING_CARD_GRADIENT_PEAK_ALPHA = 0.55;
const CLOSING_CARD_BAND_Y_START_FRAC = 0.35;
const CLOSING_CARD_BAND_HEIGHT_FRAC = 0.30;

// Same stacked-band soft-fade approach as endFrame.js's overlay builder —
// ffmpeg has no simple single-filter "soft gradient box," and N thin
// bands with a half-cosine alpha curve is a plain, well-understood
// primitive rather than a fragile geq expression. Kept local to this
// function (not imported from endFrame.js) since this file has no
// dependency on that one and the two are simple enough not to warrant a
// shared module for four lines of math.
function buildCardGradientFilters(bandY, bandH, inputLabel, canvasW) {
  const filters = [];
  let prevLabel = inputLabel;
  for (let i = 0; i < CLOSING_CARD_GRADIENT_STEPS; i++) {
    const sliceY = bandY + Math.round((bandH * i) / CLOSING_CARD_GRADIENT_STEPS);
    const sliceH = Math.ceil(bandH / CLOSING_CARD_GRADIENT_STEPS) + 1;
    const posInBand = (i + 0.5) / CLOSING_CARD_GRADIENT_STEPS;
    const alpha = (CLOSING_CARD_GRADIENT_PEAK_ALPHA * (1 - Math.cos(posInBand * Math.PI * 2))) / 2;
    const alphaClamped = Math.max(0, Math.min(CLOSING_CARD_GRADIENT_PEAK_ALPHA, alpha)).toFixed(3);
    const outLabel = `cg${i}`;
    filters.push(`[${prevLabel}]drawbox=x=0:y=${sliceY}:w=${canvasW || 1920}:h=${sliceH}:color=black@${alphaClamped}:t=fill[${outLabel}]`);
    prevLabel = outLabel;
  }
  return { filters, outLabel: prevLabel };
}

// Greedy word wrap for the vertical card; prefers breaking after commas.
function wrapCardText(text, maxChars) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (!cur) { cur = w; continue; }
    if ((cur + " " + w).length <= maxChars) { cur += " " + w; }
    else { lines.push(cur); cur = w; }
    if (cur.endsWith(",") && cur.length >= maxChars * 0.5) { lines.push(cur); cur = ""; }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

// Composites the fixed AB 723 badge onto an existing clip (used for Kling
// output, which is generated from the CLEAN staged image). Returns the new
// clip path; on any failure returns the original path (never breaks a render
// — but logs loudly, since an un-badged staged clip is a compliance gap).
function overlayBadgeOnClip(clipPath, badgePng, workDir, outputName, vertical) {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(clipPath, (err, meta) => {
      const vs = !err && meta && meta.streams && meta.streams.find((x) => x.codec_type === "video");
      if (!vs) {
        console.error(`[overlayBadgeOnClip] [BADGE MISSING] could not probe ${clipPath}: ${err && err.message}`);
        return resolve(clipPath);
      }
      const W = vs.width, H = vs.height, geo = badgeGeometry(!!vertical);
      const outputPath = path.join(workDir, outputName);
      ffmpeg(clipPath)
        .input(badgePng)
        .complexFilter([
          `[1:v]scale=${Math.round(W * geo.wFrac)}:-1[bdg]`,
          `[0:v][bdg]overlay=x=${Math.round(W * geo.leftFrac)}:y=H-h-${Math.round(H * geo.bottomFrac)}[outv]`,
        ])
        .outputOptions(["-map", "[outv]", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "fast", "-crf", "18"])
        .noAudio()
        .output(outputPath)
        .on("end", () => resolve(outputPath))
        .on("error", (e) => {
          console.error(`[overlayBadgeOnClip] [BADGE MISSING] overlay failed for ${clipPath}: ${e.message}`);
          resolve(clipPath);
        })
        .run();
    });
  });
}

function renderClosingCardClip(stillImagePath, addressLine, ctaLine, workDir, fps, opts) {
  const vertical = !!(opts && opts.vertical);
  const focalX = vertical && opts && opts.focal && Number.isFinite(opts.focal.fx) ? opts.focal.fx : 0.5;
  const badgePng = (opts && opts.badgePng) || null;
  return new Promise((resolve, reject) => {
    const outputPath = path.join(workDir, "closing_card.mp4");
    const command = ffmpeg()
      .input(stillImagePath)
      // Single input, fixed finite duration from the start — no second
      // stream, no "shortest" semantics to get wrong. This is the same
      // -loop 1 -t pattern that already works correctly everywhere else
      // in this codebase; the old version's bug was never this pattern
      // itself, it was combining it with a live overlay onto a SECOND,
      // independently-timed video stream.
      .inputOptions(["-loop", "1", "-t", CLOSING_CARD_DURATION_SECONDS.toFixed(2)]);

    // Text fades in over the first CLOSING_CARD_FADE_SECONDS of this
    // card's own timeline, then holds for the rest — no dependency on
    // narration timing at all anymore, since the card only ever starts
    // after the main video (narration + its buffer) has already ended.
    const alphaExpr = `min(1,t/${CLOSING_CARD_FADE_SECONDS})`;
    const CW = vertical ? 1080 : 1920;
    const CH = vertical ? 1920 : 1080;
    // Vertical: band centred at ~45% of the height so text clears the
    // platform caption/UI zone at the bottom of Reels/Shorts/TikTok.
    const bandStartFrac = vertical ? 0.30 : CLOSING_CARD_BAND_Y_START_FRAC;
    const bandY = Math.round(CH * bandStartFrac);
    const bandH = Math.round(CH * CLOSING_CARD_BAND_HEIGHT_FRAC);

    const { filters: gradientFilters, outLabel: gradientOut } = buildCardGradientFilters(bandY, bandH, "scaled", CW);
    const filterParts = [];
    if (vertical) {
      // Cover-scale then crop a 9:16 window centred on the subject focal
      // point (same focal the Ken Burns clips use) instead of a blind centre crop.
      filterParts.push(
        `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920:x='min(max(iw*${focalX.toFixed(4)}-540,0),iw-1080)':y='(ih-1920)/2'[scaled]`
      );
    } else {
      filterParts.push(`[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080[scaled]`);
    }
    filterParts.push(...gradientFilters);

    // FIX (July 17, 2026 — real render, first card ever seen on screen):
    // two stacked drawtext blocks — address smaller above, CTA larger
    // below. Vertical wraps each onto short centred lines (1080px wide).
    let textLabel = gradientOut;
    if (!vertical) {
      textLabel = "withtext";
      if (addressLine) {
        filterParts.push(
          `[${gradientOut}]drawtext=text='${escapeDrawtext(addressLine)}':fontcolor=${CLOSING_CARD_TEXT_COLOR}:fontsize=42:borderw=2:bordercolor=black@0.6:x=(w-text_w)/2:y=(h/2)-60:alpha='${alphaExpr}'[with_addr]`,
          `[with_addr]drawtext=text='${escapeDrawtext(ctaLine)}':fontcolor=${CLOSING_CARD_TEXT_COLOR}:fontsize=68:borderw=3:bordercolor=black@0.6:x=(w-text_w)/2:y=(h/2)+10:alpha='${alphaExpr}'[withtext]`
        );
      } else {
        filterParts.push(
          `[${gradientOut}]drawtext=text='${escapeDrawtext(ctaLine)}':fontcolor=${CLOSING_CARD_TEXT_COLOR}:fontsize=68:borderw=3:bordercolor=black@0.6:x=(w-text_w)/2:y=(h-text_h)/2:alpha='${alphaExpr}'[withtext]`
        );
      }
    } else {
      const addrLines = addressLine ? wrapCardText(addressLine, 24) : [];
      const ctaLines  = wrapCardText(ctaLine, 16);
      const ADDR_FS = 54, ADDR_LH = 70, CTA_FS = 84, CTA_LH = 104, GAP = addrLines.length ? 36 : 0;
      const blockH = addrLines.length * ADDR_LH + GAP + ctaLines.length * CTA_LH;
      let y = Math.round(bandY + bandH / 2 - blockH / 2);
      let prev = gradientOut;
      let n = 0;
      const addLine = (txt, fs, lh, bw) => {
        const out = `vt${n++}`;
        filterParts.push(
          `[${prev}]drawtext=text='${escapeDrawtext(txt)}':fontcolor=${CLOSING_CARD_TEXT_COLOR}:fontsize=${fs}:borderw=${bw}:bordercolor=black@0.6:x=(w-text_w)/2:y=${y}:alpha='${alphaExpr}'[${out}]`
        );
        prev = out; y += lh;
      };
      addrLines.forEach((l) => addLine(l, ADDR_FS, ADDR_LH, 2));
      y += GAP;
      ctaLines.forEach((l) => addLine(l, CTA_FS, CTA_LH, 3));
      textLabel = prev;
    }

    // Fixed AB 723 badge overlay (clean-copy architecture) — drawn last, never faded.
    if (badgePng) {
      const geo = badgeGeometry(vertical);
      command.input(badgePng);
      filterParts.push(
        `[1:v]scale=${Math.round(CW * geo.wFrac)}:-1[bdg]`,
        `[${textLabel}][bdg]overlay=x=${Math.round(CW * geo.leftFrac)}:y=H-h-${Math.round(CH * geo.bottomFrac)}[outv]`
      );
    } else {
      filterParts.push(`[${textLabel}]null[outv]`);
    }

    // Standalone single-image render — much simpler than the old
    // overlay version, so 30s is generous rather than needing the full
    // 60s the old, more complex filter graph was given.
    const CLOSING_CARD_TIMEOUT_MS = 120000; // was 30s — raised: both formats assemble concurrently
    let settled = false;
    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn(`[renderClosingCardClip] TIMEOUT after ${CLOSING_CARD_TIMEOUT_MS}ms — killing process, proceeding without closing card.`);
      try { command.kill("SIGKILL"); } catch (err) { /* best-effort */ }
      reject(new Error("Closing card render timed out"));
    }, CLOSING_CARD_TIMEOUT_MS);

    command
      .complexFilter(filterParts)
      .outputOptions(["-map", "[outv]", "-r", fps.toFixed(3), "-pix_fmt", "yuv420p"])
      .output(outputPath)
      .on("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        resolve(outputPath);
      })
      .on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        reject(new Error(`Closing card render failed: ${err.message}`));
      })
      .run();
  });
}

// ── CLOSING CARD AUDIO (decoupled from the main mix, July 17, 2026) ──────
// REPLACES four straight failed attempts to extend/loop the MAIN mix's
// audio to cover the card (aloop filter, -stream_loop input, multi-input
// concat loop, then an analytically-computed duration to dodge a probe
// race) — each change produced literally no observable difference across
// real tests, and Sam confirmed the deciding fact: the card audio/music
// was fine BEFORE the closing card existed at all; adding the card is
// what broke the LAST MOTION CLIP's own audio, not just the card's.
// That means the bug was never really about which looping technique
// extends the audio, or which duration number targets it — it's that
// folding the card into the SAME big mixAudio filter graph as a moving
// target kept perturbing something in a working system. Rather than
// hunt for a fifth fix inside that shared graph, this decouples the two
// concerns entirely: mixAudio runs on the ORIGINAL video only, exactly
// as it did before the closing card existed (zero behavior change to the
// part that was already proven working) — then the card gets appended
// afterward, in total isolation, with its own small independent music
// stinger rather than being threaded through the main mix's timing math
// at all. Costs a slightly-less-than-perfectly-continuous fade across
// the boundary (main mix's own natural fade-out, then a fresh fade-in on
// the stinger) in exchange for the main video's audio being structurally
// unable to regress from the card's presence ever again.
const CARD_AUDIO_FADE_IN_SECONDS = 0.6;
const CARD_AUDIO_FADE_OUT_SECONDS = 1.2;
const CARD_AUDIO_VOLUME = 0.3;

function buildCardAudioStinger(musicPath, workDir) {
  return new Promise((resolve, reject) => {
    const outputPath = path.join(workDir, "card_audio.mp3");
    ffmpeg(musicPath)
      .setDuration(CLOSING_CARD_DURATION_SECONDS)
      .audioFilters([
        `afade=t=in:st=0:d=${CARD_AUDIO_FADE_IN_SECONDS}`,
        `afade=t=out:st=${(CLOSING_CARD_DURATION_SECONDS - CARD_AUDIO_FADE_OUT_SECONDS).toFixed(2)}:d=${CARD_AUDIO_FADE_OUT_SECONDS}`,
        `volume=${CARD_AUDIO_VOLUME}`,
      ])
      .audioCodec("libmp3lame")
      .output(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(new Error(`Card audio stinger failed: ${err.message}`)))
      .run();
  });
}

// mainPath already has final mixed audio (music + narration) muxed in —
// this appends the visual card via the same proven xfade transition, and
// concats the card's own short stinger onto the end of the main audio
// track. No dependency on the main track's internal duration/fade math
// at all; the two audio pieces are simply placed back to back.
function appendClosingCardWithAudio(mainPath, closingCard, musicPath, workDir, opts) {
  return new Promise(async (resolve, reject) => {
    try {
      const outputPath = path.join(workDir, "with_closing_card.mp4");
      const mainDuration = await probeDuration(mainPath);
      const fps = await probeFps(mainPath);
      const cardPath = await renderClosingCardClip(closingCard.stillImagePath, closingCard.addressLine, closingCard.ctaLine, workDir, fps, {
        vertical: !!(opts && opts.vertical),
        focal: closingCard.focal || null,
        badgePng: closingCard.badgePng || null,
      });
      const cardAudioPath = await buildCardAudioStinger(musicPath, workDir);

      const command = ffmpeg().input(mainPath).input(cardPath).input(cardAudioPath);
      const xfadeOffset = Math.max(0, mainDuration - CROSSFADE_DURATION);
      const filterParts = [
        `[0:v][1:v]xfade=transition=fade:duration=${CROSSFADE_DURATION}:offset=${xfadeOffset.toFixed(2)}[outv]`,
        `[0:a][2:a]concat=n=2:v=0:a=1[outa]`,
      ];

      const CARD_APPEND_TIMEOUT_MS = 300000; // was 60s — re-encodes the whole video and now shares CPU with the other format's assembly
      let settled = false;
      const timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        console.warn(`[appendClosingCardWithAudio] TIMEOUT after ${CARD_APPEND_TIMEOUT_MS}ms — killing process, proceeding without closing card.`);
        try { command.kill("SIGKILL"); } catch (err) { /* best-effort */ }
        reject(new Error("Closing card append timed out"));
      }, CARD_APPEND_TIMEOUT_MS);

      command
        .complexFilter(filterParts)
        .outputOptions(["-map", "[outv]", "-map", "[outa]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-pix_fmt", "yuv420p"])
        .output(outputPath)
        .on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          resolve(outputPath);
        })
        .on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          reject(new Error(`Closing card append failed: ${err.message}`));
        })
        .run();
    } catch (err) {
      reject(err);
    }
  });
}

// nativeVertical (new): clipPaths are already native 1080x1920 clips (rendered
// from the full photo by motionRenderer.py) — the canvas is 1080x1920 end to
// end and the final step is a plain scale/pad pass-through, NOT the legacy
// centre-crop of a 16:9 master. Default (undefined) = exactly the old behaviour.
async function assembleVideo({ clipPaths, musicPath, narrationSegments, formats, workDir, closingCard, nativeVertical, endOverlay, altEndOverlay, cutAfter }) {
  const canvas = nativeVertical ? { w: 1080, h: 1920 } : undefined;
  let concatenated = await concatenateClips(clipPaths, workDir, canvas, cutAfter);

  // CHANGE (July 17, 2026 — see appendClosingCardWithAudio's header
  // comment above for the full reasoning): mixAudio now runs on the
  // ORIGINAL video only, exactly as it did before the closing card ever
  // existed — no card-extended duration threaded through it, no special
  // casing here at all. This is a deliberate return to the last known-
  // good state for the main video's audio.
  let withMusic = await mixAudio(concatenated, musicPath, workDir, narrationSegments || []);

  // Closing card is appended AFTER audio mixing now, as a fully separate,
  // isolated step with its own independent audio stinger — see
  // appendClosingCardWithAudio's header comment for why. Wrapped in
  // try/catch: a closing card is a nice-to-have, never the reason a
  // render fails.
  // FIXED (August 2026 — real bug found via a real render: end frame +
  // music fade silently never appeared on a narration-off render, with no
  // log line explaining why). This used to also require
  // `narrationSegments && narrationSegments.length > 0` — but
  // appendClosingCardWithAudio (above) never actually reads
  // narrationSegments at all; it works purely off mainPath's already-
  // mixed audio (narration or not) and musicPath for its own independent
  // stinger. The narration check was an unnecessary, incorrect gate — the
  // closing card and its music fade should appear whenever the flag/
  // address/frame checks upstream in renderPipeline.js already passed,
  // regardless of whether narration happens to be on for this render.
  // END CARD AS OVERLAY (Oct 2026): endOverlay = { panelPng, qrPng } fades the closing panel in over
  // the last ~3.5s of the finished video and adds the compliance QR for the final second. No
  // appended clip and no audio change (mixAudio's output is only re-muxed, audio stream copied).
  // If it fails, fall back to the legacy appended card (or nothing) — never fail the render.
  // Legacy centre-crop 9:16 (not nativeVertical) can't share a landscape overlay (it would be
  // cropped), so that format keeps the legacy appended card.
  let cardInput = null; // video used for formats that take the overlay version
  let usedOverlay = false;
  if (endOverlay && (endOverlay.panelPng || endOverlay.qrPng) && process.env.END_FRAME_STYLE !== "appended") {
    try {
      console.log("[assembleVideo] Compositing end-card overlay (panel + QR) onto the final video...");
      cardInput = await compositeEndCard(withMusic, endOverlay, path.join(workDir, "with_end_overlay.mp4"));
      usedOverlay = true;
    } catch (err) {
      console.error(`[END CARD MISSING] overlay end card failed (${err.message}); falling back to legacy appended card if configured.`);
    }
  }
  const masterNoCard = withMusic; // pre-legacy-card master, used for the unbranded variant
  const needLegacyCrop = usedOverlay && !nativeVertical && formats.includes("9x16");
  if (closingCard && (!usedOverlay || needLegacyCrop)) {
    try {
      console.log("[assembleVideo] Appending closing card with music stinger...");
      try {
        withMusic = await appendClosingCardWithAudio(withMusic, closingCard, musicPath, workDir, { vertical: !!nativeVertical });
      } catch (firstErr) {
        // One retry — a transient failure (e.g. CPU contention) shouldn't silently drop the end card.
        console.warn(`Closing card attempt 1 failed (${firstErr.message}) — retrying once...`);
        withMusic = await appendClosingCardWithAudio(withMusic, closingCard, musicPath, workDir, { vertical: !!nativeVertical });
      }
    } catch (err) {
      console.error(`[END CARD MISSING] Closing card skipped (non-fatal, video proceeds without it): ${err.message}`);
    }
  }

  const outputs = {};
  // Overlay version feeds 16x9 and native 9x16; the legacy crop 9x16 uses withMusic (legacy card).
  const mainSrc = usedOverlay ? cardInput : withMusic;

  if (formats.includes("16x9")) {
    outputs["16x9"] = await renderFormat(mainSrc, "1920x1080", workDir, "output_16x9.mp4");
  }
  if (formats.includes("9x16")) {
    outputs["9x16"] = await renderFormat(nativeVertical ? mainSrc : withMusic, "1080x1920", workDir, "output_9x16.mp4", !!nativeVertical);
  }

  // UNBRANDED (MLS) variant of the same video: same master, different end-card overlay. Costs one
  // extra overlay + encode per format, no extra footage render. Non-fatal. The legacy centre-crop
  // 9:16 never gets one.
  if (altEndOverlay && usedOverlay && process.env.UNBRANDED_VARIANT !== "false") {
    try {
      const altSrc = await compositeEndCard(masterNoCard, altEndOverlay, path.join(workDir, "with_end_overlay_unbranded.mp4"));
      if (formats.includes("16x9")) {
        outputs["16x9_unbranded"] = await renderFormat(altSrc, "1920x1080", workDir, "output_16x9_unbranded.mp4");
      }
      if (formats.includes("9x16") && nativeVertical) {
        outputs["9x16_unbranded"] = await renderFormat(altSrc, "1080x1920", workDir, "output_9x16_unbranded.mp4", true);
      }
    } catch (err) {
      console.error(`[UNBRANDED VARIANT MISSING] could not build the unbranded version (non-fatal): ${err.message}`);
    }
  }

  return outputs;
}

module.exports = { overlayBadgeOnClip, assembleVideo, buildRevealClip, REVEAL_PRESETS, REVEAL_OPENER_DURATION, REVEAL_WIPE_DURATION, REVEAL_CONTINUATION_DURATION, concatenateClips, mixAudio, renderFormat, computeClipTimeline, extractMidpointFrame, probeDuration, mapWithConcurrencyLimit, FFMPEG_CONCURRENCY_LIMIT, NARRATION_END_BUFFER_SECONDS };
