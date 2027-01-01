// server.js — Smart Stage PRO Plus Render Service
// Runs on Railway. Receives video render jobs from Netlify's video-job.js,
// processes them asynchronously, and calls back to a Netlify webhook
// when complete.
//
// This service NEVER writes to Supabase directly for credit/listing data.
// It only reports job status back via the webhook — Netlify owns all
// Supabase writes for shared tables.

require("dotenv").config();
const express = require("express");
const axios = require("axios");
const os = require("os");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { processRenderJob, setClipLengths, NARRATION_VOICE_LIBRARY } = require("./renderPipeline");
const narrationCheck = require("./lib/narrationCheck");
const approvedNarration = require("./lib/approvedNarration");
const { processCorrectBatch, correctOneImage } = require("./lib/correctPipeline");
const { createStoredCorrect } = require("./lib/storedCorrect");
const { generateLtxContinuationClip } = require("./lib/ltxMotion");
const { runHdrTest } = require("./lib/hdrTestPipeline");
// NEW (this session — /test-motion diagnostic route): isolated Ken Burns
// preset testing, same spirit as /test-ltx below but for the local
// OpenCV motion path instead of the fal.ai LTX path. See the route
// itself, further down, for the full usage/reasoning.
const { downloadFrames } = require("./lib/downloadFrames");
const { applyMotionPreset, VALID_PRESETS } = require("./lib/motionPresets");
const { uploadScratchFile } = require("./lib/s3Upload");
const { renderBrandedOverlay, renderBadgeLayer, renderQrLayer, compositeReel } = require("./lib/reelOverlay");
const storyboard = require("./lib/reelStoryboard");
const { renderReel } = require("./lib/reelRender");
const renderGate = require("./lib/renderGate");
const { notifyWebhook } = require("./lib/notify");

const app = express();
// UX-001 Phase 2: stored-file Smart Correct. Mounted before the general body parser because its signature covers the raw body.
createStoredCorrect({ correctOneImage }).mount(app);
app.use(express.json({ limit: "10mb" }));
// Smart Correct's per-image upload route needs a bigger body limit than
// every other route on this server — a single high-res iPhone photo's
// base64 can run 15-30MB+. Scoped to just this one path rather than
// raising the global 10mb limit for every route, most of which never
// need it.
app.use("/correct-image", express.json({ limit: "50mb" }));
// Same story for the HDR gain-map test route — real iPhone HDR JPEGs run
// large, and this route exists specifically to test real photos.
app.use("/hdr-gainmap-test", express.json({ limit: "50mb" }));

// ── SMART CORRECT DIRECT-UPLOAD TOKEN ───────────────────────────────────
// FIX (this session — real bug: Smart Correct batches with typical iPhone
// photos were failing with a generic "Failed to start batch correction"
// error). Root cause: the old flow sent every photo in a batch as raw
// base64 in ONE request to a Netlify Function — which, being a regular
// (non-background) Netlify Function, is hard-capped by AWS Lambda at 6MB
// per request (Netlify's platform, not something raiseable). Base64
// overhead + a batch of a few full-res iPhone photos crosses that easily;
// the failure surfaced as an unhelpful generic message because the
// rejected response often isn't valid JSON, and the frontend's catch
// block silently swallowed that parse failure.
//
// Fix: images no longer route through the Netlify Function's body at
// all. The browser uploads each photo AS ITS OWN separate request,
// directly to Railway (this server has no Lambda-style payload ceiling —
// just the express.json limit set above). Netlify's dispatch function
// now only mints a short-lived, single-use-per-batch token instead of
// relaying any image bytes — see smart-correct-batch-dispatch.js.
//
// Explicitly NOT reusing RAILWAY_SECRET directly in the browser — that
// secret must stay server-side only, or any real user could hit this
// endpoint directly with a fabricated batchId. Instead this is a
// stateless HMAC: Netlify signs `${batchId}:${expiresAt}` with
// RAILWAY_SECRET (which both sides already share — see requireSecret
// below), and Railway verifies the same computation. No token store,
// no database, no extra round-trip to mint or look anything up —
// verification is just recomputing one hash.
const SMART_CORRECT_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes — generous for a real upload batch, short enough that a leaked/logged token isn't useful for long

function verifySmartCorrectToken(batchId, expiresAt, token) {
  if (!batchId || !expiresAt || !token) return false;
  const expiresAtNum = Number(expiresAt);
  if (!Number.isFinite(expiresAtNum) || Date.now() > expiresAtNum) return false;
  const expected = crypto
    .createHmac("sha256", process.env.RAILWAY_SECRET || "")
    .update(`${batchId}:${expiresAtNum}`)
    .digest("hex");
  // Constant-time comparison — this is a real auth check, not just an
  // internal sanity check, so it shouldn't leak timing information about
  // how many leading characters matched.
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(String(token));
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

const PORT = process.env.PORT || 3000;

// NEW (July 15, 2026 — three consecutive silent renderer deaths, no
// application-level trace, no Railway-config explanation holding up:
// replica limits at plan max, no healthcheck configured, billing nowhere
// near the cap, memory graph never actually hitting the 8GB replica
// ceiling before dying). Every prior theory has been ruled out by
// checking Railway's own dashboard directly — this isn't more guessing,
// it's making sure the NEXT death actually leaves a trace to diagnose
// from, whatever the real cause turns out to be.
//
// uncaughtException/unhandledRejection: catches anything that would
// otherwise crash the process with zero log output. This won't catch a
// hard SIGKILL (nothing can — that's the OS ending the process with no
// chance for JS to run at all), but it WILL catch a genuine JS-level
// crash (a thrown error nothing awaited/caught upstream, a rejected
// promise nobody handled) that was previously indistinguishable from an
// OOM/platform-level kill in the logs.
process.on("uncaughtException", (err) => {
  console.error("[FATAL uncaughtException]", err.stack || err.message || err);
  // Deliberately NOT calling process.exit() here — let whatever's
  // in-flight finish logging/writing if it can. If the process is truly
  // unrecoverable, Railway's own restart behavior takes over regardless.
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("[FATAL unhandledRejection]", reason instanceof Error ? (reason.stack || reason.message) : reason);
});

// SIGTERM/SIGINT: if RAILWAY (not the OS OOM killer) is the one ending
// this process — a redeploy, a manual restart, a platform-initiated
// graceful shutdown — it sends SIGTERM first, before a harder kill. This
// logs that distinctly from an uncaught JS error, so future logs can
// tell "the platform told me to stop" apart from "something crashed."
["SIGTERM", "SIGINT"].forEach((signal) => {
  process.on(signal, () => {
    console.error(`[PROCESS SIGNAL] Received ${signal} — Railway or the OS is ending this process now. Any render in flight will not complete.`);
    process.exit(0);
  });
});

// Periodic memory snapshot — logs actual Node heap + RSS (total process
// memory, closer to what Railway's own Memory graph measures) every 30s.
// If the real cause is a slow climb toward SOME ceiling rather than a
// sudden spike, this shows it happening in real time in the render logs
// themselves, correlated with exactly which render step was running —
// something Railway's own graph, aggregated over a full hour, couldn't
// show clearly enough to pin down last time.
setInterval(() => {
  const mem = process.memoryUsage();
  console.log(`[MEMORY] rss=${(mem.rss / 1024 / 1024).toFixed(0)}MB heapUsed=${(mem.heapUsed / 1024 / 1024).toFixed(0)}MB heapTotal=${(mem.heapTotal / 1024 / 1024).toFixed(0)}MB external=${(mem.external / 1024 / 1024).toFixed(0)}MB`);
}, 30000).unref(); // .unref() — this timer should never be the reason the process stays alive on its own

// In-memory job tracking for active renders (process-local; Supabase is
// the source of truth for status, this is just for quick local debugging)
const activeJobs = new Map();

// ── AUTH MIDDLEWARE ──────────────────────────────────────────────────────
// Every request to /render must include the shared secret. This is the
// only thing standing between this service and the open internet.

function requireSecret(req, res, next) {
  const provided = req.headers["x-railway-secret"];
  if (!provided || provided !== process.env.RAILWAY_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

// ── HEALTH CHECK ──────────────────────────────────────────────────────────
// Netlify pings this before queuing a job, to confirm the service is alive.
// No auth required — this endpoint reveals nothing sensitive.

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "smart-stage-pro-plus-render",
    activeJobs: activeJobs.size,
    renderGate: renderGate.stats(),
    timestamp: new Date().toISOString(),
  });
});

// ── RENDER ENDPOINT ──────────────────────────────────────────────────────
// Receives a complete job payload, acknowledges immediately, and processes
// asynchronously. This endpoint must respond fast — actual rendering can
// take 30-90+ seconds, far longer than an HTTP client should wait.

app.post("/render", requireSecret, async (req, res) => {
  const job = req.body;

  if (!job.jobId || !job.frames || !Array.isArray(job.frames) || job.frames.length === 0) {
    return res.status(400).json({ error: "Missing jobId or frames array" });
  }

  // Acknowledge immediately — do not make Netlify/agent wait on this request
  res.status(202).json({ accepted: true, jobId: job.jobId });

  activeJobs.set(job.jobId, { startedAt: Date.now() });

  // Process in the background. Errors are caught and reported via webhook —
  // they must never crash the server process.
  // Shared gate (see lib/renderGate.js): waits here if other renders are running.
  renderGate.runExclusive(`video:${job.jobId}`, () => processRenderJob(job))
    .catch((err) => {
      console.error(`Job ${job.jobId} failed:`, err.message);
    })
    .finally(() => {
      activeJobs.delete(job.jobId);
    });
});

// ── VOICE CHECK ───────────────────────────────────────────────────────────
// Records the approved script and reports whether each group fits. No video. Only the demo account's site calls this.
app.post("/narration-check", requireSecret, (req, res) => {
  const job = req.body;
  if (!Array.isArray(job.frames) || !job.frames.length || !job.wantsNarration || !job.approvedNarration) {
    return res.status(400).json({ error: "Missing frames or approved narration" });
  }
  const { id } = narrationCheck.start(job, { setClipLengths, voices: NARRATION_VOICE_LIBRARY, record: approvedNarration.record, apiKey: process.env.ELEVENLABS_API_KEY });
  res.status(202).json({ checkId: id });
});

app.get("/narration-check/:id", requireSecret, (req, res) => {
  const result = narrationCheck.status(req.params.id);
  if (!result) return res.status(404).json({ error: "Not found" });
  res.json(result);
});

// ── SMART CORRECT BATCH ENDPOINT (SUPERSEDED for the browser-facing flow
// — see /correct-image below) ─────────────────────────────────────────
// Smart Connect™ — Module 1/2 deterministic image correction.
// Kept in place (not deleted) in case anything else still calls it
// server-to-server, but index.html's runSmartCorrectBatch() no longer
// uses this route as of this session — see the fix note on
// verifySmartCorrectToken above for why. New browser-facing traffic goes
// to POST /correct-image instead, one photo per request.

app.post("/correct-batch", requireSecret, async (req, res) => {
  const job = req.body;

  if (!job.batchId || !job.images || !Array.isArray(job.images) || job.images.length === 0) {
    return res.status(400).json({ error: "Missing batchId or images array" });
  }

  // Acknowledge immediately — Module 1/2 correction across a batch can take
  // real time even with parallelism; the Netlify side must not hold this
  // HTTP connection open waiting for it.
  res.status(202).json({ accepted: true, batchId: job.batchId });

  activeJobs.set(job.batchId, { startedAt: Date.now(), type: "smart-correct" });

  processCorrectBatch(job)
    .catch((err) => {
      console.error(`Smart Correct batch ${job.batchId} failed:`, err.message);
    })
    .finally(() => {
      activeJobs.delete(job.batchId);
    });
});

// ── SMART CORRECT — PER-IMAGE DIRECT UPLOAD (this session) ─────────────
// Replaces the old combined-batch-in-one-request flow. The browser calls
// this once per photo, in parallel across the whole batch — see the fix
// note on verifySmartCorrectToken above for the full "why". Auth is the
// short-lived HMAC token minted by Netlify's smart-correct-batch-dispatch,
// NOT the permanent x-railway-secret (that must never reach the browser).
//
// Deliberately SYNCHRONOUS — unlike /render and /correct-batch, which
// ack fast and report results later via webhook, this processes the one
// image and returns its real result directly in the response. A single
// image's OpenCV correction is fast enough (seconds, not the minutes a
// video render takes) that there's no need for the extra job-store/
// webhook/poll machinery /correct-batch used — the browser's own
// Promise.allSettled across N parallel requests to this route IS the
// "batch", with no server-side batch bookkeeping required at all.
//
// CORS: this is the first route on this server ever called directly
// from a browser rather than server-to-server (Netlify → Railway) — the
// video and old batch-correct routes never needed it. Scoped to just
// this path, restricted to the real production origin (configurable via
// SMART_CORRECT_ALLOWED_ORIGIN so preview/staging domains can be added
// without a code change).
const SMART_CORRECT_ALLOWED_ORIGIN = process.env.SMART_CORRECT_ALLOWED_ORIGIN || "https://smartstagepro.com";

app.use("/correct-image", (req, res, next) => {
  res.header("Access-Control-Allow-Origin", SMART_CORRECT_ALLOWED_ORIGIN);
  res.header("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.post("/correct-image", async (req, res) => {
  const { batchId, expiresAt, token, id, imageBase64, mimeType } = req.body || {};

  if (!verifySmartCorrectToken(batchId, expiresAt, token)) {
    return res.status(401).json({ error: "Invalid or expired upload token" });
  }
  if (!id || !imageBase64) {
    return res.status(400).json({ error: "Missing id or imageBase64" });
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `smart-correct-${batchId}-`));
  try {
    const result = await correctOneImage({ id, imageBase64, mimeType }, workDir);
    // correctOneImage never rejects (resolves with status:"error" on
    // per-image failure) — so this always returns 200 with the real
    // outcome in the body, never a 500 for a normal correction failure.
    // The route itself only 4xx/5xxs for auth/request-shape problems.
    res.json(result);
  } catch (err) {
    // Should be unreachable given correctOneImage's own contract, but
    // fail loud rather than hang the request if something upstream
    // (workDir creation, etc.) throws unexpectedly.
    console.error(`[correct-image] ${batchId}/${id}: unexpected error: ${err.message}`);
    res.status(500).json({ id, status: "error", error: err.message });
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, (err) => {
      if (err) console.error(`Cleanup failed for ${workDir}:`, err.message);
    });
  }
});

// ── TEMPORARY DIAGNOSTIC — TEST LTX ─────────────────────────────────────
// Added (July 20, 2026) to test the REAL, deployed ltxMotion.js directly —
// not a parallel/reimplemented script that could quietly drift from what
// production actually runs (exactly the kind of gap several of today's
// bugs turned out to be). Same secret-auth as /render and /correct-batch:
// this makes a real, billed fal.ai call, so it can't be left open.
//
// Usage (GET, so it's testable from a browser address bar or Postman,
// no request body needed):
//   /test-ltx?imageUrl=<url>&preset=<presetKey>&duration=<seconds>
//     &x-railway-secret header required, same as /render
//
// Bypasses the entire render pipeline on purpose — no Ken Burns opener,
// no wipe, no narration, no job/webhook plumbing. Just the one thing
// actually being tested: does the real LTX call succeed end to end.
//
// Remove this route once LTX is confirmed reliably working in real
// renders and no longer needs this kind of direct, isolated testing.
app.get("/test-ltx", requireSecret, async (req, res) => {
  const { imageUrl, preset, duration, roomType, isOpenPlan } = req.query;

  if (!imageUrl || !preset) {
    return res.status(400).json({
      error: "Missing required query params.",
      required: ["imageUrl", "preset"],
      optional: ["duration (seconds, snaps to nearest valid LTX value)", "roomType (default: 'default')", "isOpenPlan ('true' or omit)"],
      example: "/test-ltx?imageUrl=https://res.cloudinary.com/.../staged.jpg&preset=cinematic_push&duration=6",
    });
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-ltx-"));

  try {
    // Minimal frame object — only the fields generateLtxContinuationClip
    // and enforceLtxScopeRules actually read. Real production frames
    // carry far more (reveal state, motion presets, etc.); none of that
    // is relevant here.
    const frame = {
      remoteImageUrl: imageUrl,
      continuationDurationSeconds: duration ? Number(duration) : 6,
      isOpenPlan: isOpenPlan === "true",
      roomType: roomType || "default",
    };

    const result = await generateLtxContinuationClip(frame, preset, workDir, "test-ltx-route");

    res.json({
      success: true,
      preset,
      requestedDuration: duration ? Number(duration) : 6,
      actualDuration: result.duration,
      videoUrl: result.videoUrl,
      note: "videoUrl is hosted directly by fal.ai — open it in a browser to watch the clip. Full [LTX] log detail for this request is also in this service's regular logs, same as a real render.",
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    // Clean up the local download even on success — this route only
    // needs to confirm the real API call works and hand back fal.ai's
    // own hosted URL, not keep a local copy on this container.
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
});

// ── TEMPORARY DIAGNOSTIC — TEST MOTION PRESET (Ken Burns) ────────────────
// Added (this session) — same spirit as /test-ltx above, but for the
// local OpenCV Ken Burns path (motionPresets.js → motionRenderer.py)
// instead of the fal.ai LTX path. Unlike LTX, this makes NO external API
// call and incurs NO billing — it just runs the real, deployed
// applyMotionPreset() directly against one image, bypassing the entire
// /render job/webhook pipeline (no job tracking, no narration, no music,
// no S3-finals upload, no Netlify callback).
//
// The one wrinkle: applyMotionPreset()'s output is a local file on this
// Railway container, which isn't served anywhere — there's no way to
// just hand back a path. uploadToS3() (the production video uploader)
// isn't the right tool either, since it deliberately writes to a PRIVATE
// prefix as part of the credit-gating system (see s3Upload.js's header
// comment) and only returns a bare S3 key, not a clickable URL. So this
// route uses the new uploadScratchFile() helper instead — same
// smart-stage-scratch/ prefix already used for temporary per-render
// crop/resize files, already public, already on a 1-2 day lifecycle
// expiry. Nothing about the private video-finals storage path is
// touched by this route.
//
// Usage (GET, so it's testable from a browser address bar or Postman,
// no request body needed):
//   /test-motion?imageUrl=<url>&preset=<presetKey>&duration=<seconds>
//     &x-railway-secret header required, same as /render and /test-ltx
//
// Remove this route once pan_zoom/soft_hold/restrained_push (and any
// other newly added Ken Burns presets) are confirmed matching production
// output.
app.get("/test-motion", requireSecret, async (req, res) => {
  const { imageUrl, preset, duration } = req.query;

  if (!imageUrl || !preset) {
    return res.status(400).json({
      error: "Missing required query params.",
      required: ["imageUrl", "preset"],
      optional: ["duration (seconds, default 6.0)"],
      validPresets: Array.from(VALID_PRESETS),
      example: "/test-motion?imageUrl=https://smart-stage-finals.s3.amazonaws.com/.../staged.jpg&preset=pan_zoom&duration=6",
    });
  }

  if (!VALID_PRESETS.has(preset)) {
    return res.status(400).json({
      error: `Unknown preset "${preset}"`,
      validPresets: Array.from(VALID_PRESETS),
    });
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-motion-"));

  try {
    // downloadFrames.js expects each frame's image link under
    // `imageUrl` (not `remoteImageUrl` — that's the name it RETURNS
    // things under, for Kling's benefit, not what it reads coming in).
    // Reused as-is here — same download logic production uses, rather
    // than a parallel fetch implementation that could drift.
    const [localFrame] = await downloadFrames([{ imageUrl }], workDir);

    const frame = {
      ...localFrame,
      motionPreset: preset,
      durationSeconds: duration ? Number(duration) : null,
    };

    const result = await applyMotionPreset(frame, workDir, 1.0);

    const videoUrl = await uploadScratchFile(
      result.path,
      `test-motion_${preset}_${Date.now()}.mp4`,
      "video/mp4"
    );

    res.json({
      success: true,
      preset,
      duration: duration ? Number(duration) : 6.0,
      endingZoom: result.endingZoom,
      videoUrl,
      note: "Uploaded to the smart-stage-scratch/ S3 prefix — auto-expires in 1-2 days.",
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
});

// ── TEMPORARY DIAGNOSTIC — REELS v1 OVERLAY TEMPLATE SPIKE ──────────────
// Renders ONE room photo as a native 9:16 Ken Burns base (no text), then runs
// the overlay pass twice: BRANDED (Just Listed template + licensed identity
// footer) and UNBRANDED (MLS: AB 723 badge + compliance QR only). Both mp4s go
// to the smart-stage-scratch/ S3 prefix (1-2 day expiry). Nothing here touches
// credits, Supabase, or the private video-finals prefix.
//
//   /test-reel-overlay?imageUrl=<url>&address=<street>&cityLine=<city>
//     &price=<text>&beds=<n>&baths=<n>&sqft=<n>&name=<licensed name>
//     &dre=<DRE#>&brokerage=<name>&duration=<seconds, default 8>
//     &logoUrl=<public image url>&headshotUrl=<public image url>   (both optional)
//   x-railway-secret header required, same as /test-motion.
//
// Remove once the Reels overlay engine is promoted out of spike status.
app.get("/test-reel-overlay", requireSecret, async (req, res) => {
  const q = req.query;
  if (!q.imageUrl) {
    return res.status(400).json({
      error: "Missing required query param: imageUrl",
      optional: ["address", "cityLine", "price", "beds", "baths", "sqft", "name", "dre", "brokerage", "duration", "logoUrl", "headshotUrl"],
    });
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-reel-overlay-"));
  try {
    const t0 = Date.now();
    const [localFrame] = await downloadFrames([{ imageUrl: q.imageUrl }], workDir);
    const duration = q.duration ? Math.min(Math.max(Number(q.duration) || 8, 4), 15) : 8;
    const base = await applyMotionPreset(
      { ...localFrame, vertical: true, focal: { fx: 0.5, fy: 0.5 }, motionPreset: "push_in", durationSeconds: duration },
      workDir, 1.0
    );
    const baseMs = Date.now() - t0;

    const details = [q.price, q.beds && `${q.beds} Bd`, q.baths && `${q.baths} Ba`, q.sqft && `${Number(q.sqft).toLocaleString("en-US")} Sq Ft`];
    const t1 = Date.now();
    // Optional Marketing Profile images (public URLs). A failed fetch just falls back to text-only.
    const warnings = [];
    const fetchImg = async (label, u) => {
      if (!u) return { buf: null, type: "" };
      try {
        const r = await axios.get(u, { responseType: "arraybuffer", timeout: 15000 });
        return { buf: Buffer.from(r.data), type: String(r.headers["content-type"] || "") };
      } catch (e) {
        warnings.push(`${label} skipped: could not fetch (${e.message})`);
        return { buf: null, type: "" };
      }
    };
    const [logo, headshot] = await Promise.all([fetchImg("logo", q.logoUrl), fetchImg("headshot", q.headshotUrl)]);
    const brandedParams = {
      headline: "JUST LISTED",
      address: q.address || "123 Example Street",
      cityLine: q.cityLine || "",
      details,
      cta: "Schedule a Private Tour",
      brand: { licensedName: q.name || "", dre: q.dre || "", brokerage: q.brokerage || "" },
      logoBuf: logo.buf, logoType: logo.type, headshotBuf: headshot.buf, headshotType: headshot.type,
      warnings,
    };
    const openingPng = await renderBrandedOverlay(brandedParams, path.join(workDir, "overlay_opening.png"), "opening");
    const closingPng = await renderBrandedOverlay(brandedParams, path.join(workDir, "overlay_closing.png"), "closing");
    // UNBRANDED (MLS) keeps headline/address/details only: no CTA, name, DRE, brokerage, headshot or logo.
    const unbrandedParams = { ...brandedParams, unbranded: true, brand: {}, logoBuf: null, headshotBuf: null };
    const uOpeningPng = await renderBrandedOverlay(unbrandedParams, path.join(workDir, "overlay_u_opening.png"), "opening");
    const uClosingPng = await renderBrandedOverlay(unbrandedParams, path.join(workDir, "overlay_u_closing.png"), "closing");
    const badgePng = await renderBadgeLayer({ badgeType: "virtually_staged" }, path.join(workDir, "overlay_badge.png"));
    const QRCode = require("qrcode");
    const qrBuf = await QRCode.toBuffer("https://smartstagepro.com", { margin: 1, width: 300 });
    const qrPng = await renderQrLayer({ qrPng: qrBuf }, path.join(workDir, "overlay_qr.png"));
    const overlayMs = Date.now() - t1;

    // BRANDED = opening (headline/address/details) + closing overlay on the last photo (details/CTA/
    // identity) + badge + end QR. UNBRANDED (MLS) = same minus identity.
    const t2 = Date.now();
    const brandedMp4 = await compositeReel(base.path, { openingPng, closingPng, badgePng, qrPng }, path.join(workDir, "reel_branded.mp4"));
    const unbrandedMp4 = await compositeReel(base.path, { openingPng: uOpeningPng, closingPng: uClosingPng, badgePng, qrPng }, path.join(workDir, "reel_unbranded.mp4"));
    const compositeMs = Date.now() - t2;

    const stamp = Date.now();
    const brandedUrl = await uploadScratchFile(brandedMp4, `test-reel-branded_${stamp}.mp4`, "video/mp4");
    const unbrandedUrl = await uploadScratchFile(unbrandedMp4, `test-reel-unbranded_${stamp}.mp4`, "video/mp4");

    res.json({
      success: true,
      timingsMs: { baseKenBurns: baseMs, overlayPngs: overlayMs, compositeBothVariants: compositeMs },
      warnings,
      brandedUrl,
      unbrandedUrl,
      note: "Uploaded to the smart-stage-scratch/ S3 prefix — auto-expires in 1-2 days.",
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
});

// ── REELS v1 PRODUCTION RENDER (beta, Oct 17 2026) ────────────────────────
// POST /render-reel  → 202 {accepted, jobId}; the render runs in the background.
// GET  /reel-status/:jobId → {status: "queued"|"running"|"done"|"error", step, result?, error?}
// Job state is in memory (single Railway instance); entries are dropped after 2 hours. A restart
// loses in-flight jobs — the client then sees "not found" and offers a retry. No charging here.
const reelJobs = new Map();
const REEL_MAX_PENDING = Math.max(2, Number(process.env.REEL_MAX_PENDING) || 4); // running + waiting Reels, all users
setInterval(() => { const cut = Date.now() - 2 * 3600 * 1000; for (const [id, j] of reelJobs) if (j.updatedAt < cut) reelJobs.delete(id); }, 15 * 60 * 1000).unref();

// Reel completion webhook: same host and secret as video-notify, different function (reel-notify).
// Fire-and-forget; notifyWebhook never throws. Netlify counting is idempotent, so a missed call is
// harmless (the status poll in reel-render.js counts the render too).
function notifyReel(payload) {
  const base = process.env.REEL_WEBHOOK_URL || (process.env.VIDEO_WEBHOOK_URL || "").replace("video-notify", "reel-notify");
  if (!base || base === process.env.VIDEO_WEBHOOK_URL) { console.warn("[reel-notify] no webhook URL; skipped", payload.jobId); return; }
  notifyWebhook(payload, base).catch((e) => console.error("[reel-notify] failed:", e.message));
}

app.post("/render-reel", requireSecret, (req, res) => {
  const job = req.body || {};
  if (!job.jobId || !job.event || !Array.isArray(job.scenes) || !job.scenes.length) {
    return res.status(400).json({ error: "Missing jobId, event or scenes" });
  }
  // Reels now queue behind the shared render gate instead of failing both jobs.
  // Still refuse when too many Reels are already waiting, so nobody waits past
  // the client's 10-minute patience.
  const pending = [...reelJobs.values()].filter((j) => j.status === "queued" || j.status === "running").length;
  if (pending >= REEL_MAX_PENDING) {
    const g = renderGate.stats();
    return res.status(429).json({ error: "Reel renderer is busy", busy: true, running: g.running, waiting: g.waiting });
  }
  const state = { status: "queued", step: "Waiting for another render to finish", startedAt: Date.now(), updatedAt: Date.now() };
  reelJobs.set(job.jobId, state);
  res.status(202).json({ accepted: true, jobId: job.jobId });
  renderGate.runExclusive(`reel:${job.jobId}`, () => {
    state.status = "running";
    return renderReel(job, (step) => { state.step = step; state.updatedAt = Date.now(); });
  }, {
    onQueued: (pos) => { state.step = pos > 1 ? `Waiting for ${pos} renders ahead` : "Waiting for another render to finish"; state.updatedAt = Date.now(); },
    onStart: () => { state.status = "running"; state.step = "Starting"; state.updatedAt = Date.now(); },
  })
    .then((result) => {
      state.status = "done"; state.result = result; state.step = "Done";
      // Tell Netlify so the render is counted (5 undownloaded renders = 1 Image) even if the user left the page.
      notifyReel({ jobId: job.jobId, status: "done", keys: (result && result.keys) || {} });
    })
    .catch((err) => {
      console.error(`Reel ${job.jobId} failed:`, err.message); state.status = "error"; state.error = err.message;
      notifyReel({ jobId: job.jobId, status: "error" });
    })
    .finally(() => { state.updatedAt = Date.now(); });
});

// Queue position for any render (video or Reel) — Netlify shows it to the user.
app.get("/queue/:jobId", requireSecret, (req, res) => {
  const id = req.params.jobId;
  const pos = renderGate.position(`video:${id}`).state !== "none" ? renderGate.position(`video:${id}`) : renderGate.position(`reel:${id}`);
  res.json({ ...pos, ...renderGate.stats() });
});

app.get("/reel-status/:jobId", requireSecret, (req, res) => {
  const j = reelJobs.get(req.params.jobId);
  if (!j) return res.status(404).json({ status: "not_found" });
  res.json({ status: j.status, step: j.step, result: j.result || null, error: j.error || null, elapsedMs: Date.now() - j.startedAt });
});

// ── AGENT MARKETING REELS (beta) ─────────────────────────────────────────
// POST /render-agent-marketing → 202. Body: {jobId, manifest (am-manifest-2), assets: {key: presignedUrl}, musicStyle?}.
// The renderer makes no outside calls other than downloading the listed assets, so a failed render can be retried
// from the same manifest without regenerating images or narration. Netlify's job record is the source of truth;
// this in-memory map is only a cache. Separate map from Reels v1; shares the render gate. /render-reel is untouched.
const amJobs = new Map();
setInterval(() => { const cut = Date.now() - 2 * 3600 * 1000; for (const [id, j] of amJobs) if (j.updatedAt < cut) amJobs.delete(id); }, 15 * 60 * 1000).unref();

// POST /agent-marketing-excerpt  { url (presigned narration link), start, end }  ->  audio/mpeg
// The exact seconds of SSP's narration for one scene, for the optional lip-sync clips. Cuts only; makes no outside call but the download.
app.post("/agent-marketing-excerpt", requireSecret, async (req, res) => {
  try {
    const mp3 = await require("./lib/agentMarketingExcerpt").cutExcerpt(req.body || {});
    res.set("Content-Type", "audio/mpeg").send(mp3);
  } catch (e) {
    res.status(e.status || 500).json({ error: String(e.message).slice(0, 200) });
  }
});

// POST /agent-marketing-measure  { formats: ["9x16","16x9"], items: [{ id, kind: "opening"|"expert"|"closing", data }] }  ->  { results: [{ id, format, ok, reason, ... }] }
// Measures each card's words at the approved font size, in every requested format (Nov 28, 2026). Draws nothing and makes no outside call.
app.post("/agent-marketing-measure", requireSecret, async (req, res) => {
  try {
    const out = await require("./lib/agentMarketingMeasure").measureItems(req.body || {});
    res.json({ results: out });
  } catch (e) {
    res.status(e.status || 500).json({ error: String(e.message).slice(0, 200) });
  }
});

app.post("/render-agent-marketing", requireSecret, (req, res) => {
  const job = req.body || {};
  if (!job.jobId || !job.manifest || job.manifest.version !== "am-manifest-2") {
    return res.status(400).json({ error: "Missing jobId or an am-manifest-2 manifest" });
  }
  const existing = amJobs.get(job.jobId);
  if (existing && (existing.status === "queued" || existing.status === "running")) {
    return res.status(202).json({ accepted: true, jobId: job.jobId, duplicate: true }); // idempotent retry
  }
  const pending = [...amJobs.values(), ...reelJobs.values()].filter((j) => j.status === "queued" || j.status === "running").length;
  if (pending >= REEL_MAX_PENDING) {
    const g = renderGate.stats();
    return res.status(429).json({ error: "Reel renderer is busy", busy: true, running: g.running, waiting: g.waiting });
  }
  const state = { status: "queued", step: "Waiting for another render to finish", startedAt: Date.now(), updatedAt: Date.now() };
  amJobs.set(job.jobId, state);
  res.status(202).json({ accepted: true, jobId: job.jobId });
  const { renderAgentMarketing } = require("./lib/agentMarketingRender");
  renderGate.runExclusive(`am:${job.jobId}`, () => {
    state.status = "running";
    return renderAgentMarketing(job, (step) => { state.step = step; state.updatedAt = Date.now(); });
  }, {
    onQueued: (pos) => { state.step = pos > 1 ? `Waiting for ${pos} renders ahead` : "Waiting for another render to finish"; state.updatedAt = Date.now(); },
    onStart: () => { state.status = "running"; state.step = "Starting"; state.updatedAt = Date.now(); },
  })
    .then((result) => {
      state.status = "done"; state.result = result; state.step = "Done";
      notifyReel({ jobId: job.jobId, status: "done", kind: "agent_marketing", keys: (result && result.keys) || {} });
    })
    .catch((err) => {
      console.error(`Agent Marketing ${job.jobId} failed:`, err.message); state.status = "error"; state.error = err.message;
      notifyReel({ jobId: job.jobId, status: "error", kind: "agent_marketing" });
    })
    .finally(() => { state.updatedAt = Date.now(); });
});

app.get("/agent-marketing-status/:jobId", requireSecret, (req, res) => {
  const j = amJobs.get(req.params.jobId);
  if (!j) return res.status(404).json({ status: "not_found" });
  res.json({ status: j.status, step: j.step, result: j.result || null, error: j.error || null, elapsedMs: Date.now() - j.startedAt, queue: renderGate.position(`am:${req.params.jobId}`) });
});

// ── TEMPORARY DIAGNOSTIC — REELS v1 STORYBOARD ENGINE TEST ──────────────
// Renders a six-scene (or five-scene) Reel for any of the 12 events: Ken Burns clips (one per
// photo, hard-cut), then the storyboard overlay pass (scene text, details, highlights, closing
// panel, AB 723 badge, end QR). BRANDED and UNBRANDED (MLS) mp4s go to smart-stage-scratch/.
//
//   /test-reel-storyboard?event=teaser|coming_soon|just_listed|for_sale|for_lease|feature_spotlight|
//     under_contract|back_on_market|price_drop|price_improvement|open_house|just_sold
//     &imageUrls=<url1,url2,...up to 6 public photo urls>  &scenes=6|5  &duration=<seconds, default 30>
//     &address= &city= &neighborhood= &price= &beds= &baths= &sqft= &h1= &h2= &h3=
//     &headline= &cta= &availability= &date= &startTime= &endTime= &newPrice= &oldPrice= &rent=
//     &s1= &s2= &s3= (feature supporting) &feature= &closingMessage= &thankYou= &statusMessage=
//     &name= &dre= &brokerage= &logoUrl= &headshotUrl=
//   x-railway-secret header required. Remove once promoted out of spike status.
app.get("/test-reel-storyboard", requireSecret, async (req, res) => {
  const q = req.query;
  const urls = String(q.imageUrls || q.imageUrl || "").split(",").map((u) => u.trim()).filter(Boolean).slice(0, 6);
  if (!urls.length || !q.event) {
    return res.status(400).json({ error: "Missing required query params: event, imageUrls", events: storyboard.EVENTS });
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-reel-storyboard-"));
  try {
    const sceneCount = Math.min(8, Math.max(3, Math.round(Number(q.scenes)) || 6));
    const duration = q.duration ? Math.min(Math.max(Number(q.duration) || 30, 10), 60) : 30;
    const frames = await downloadFrames(urls.map((imageUrl) => ({ imageUrl })), workDir);
    // One photo per scene; fewer photos than scenes cycle.
    const clipDur = duration / sceneCount;
    const t0 = Date.now();
    const clips = [];
    for (let i = 0; i < sceneCount; i++) {
      const f = frames[i % frames.length];
      const c = await applyMotionPreset(
        { ...f, vertical: true, focal: { fx: 0.5, fy: 0.5 }, motionPreset: i % 2 ? "pull_back" : "push_in", durationSeconds: clipDur },
        workDir, 1.0
      );
      clips.push(c.path);
    }
    const listFile = path.join(workDir, "clips.txt");
    fs.writeFileSync(listFile, clips.map((c) => `file '${c}'`).join("\n"));
    const basePath = path.join(workDir, "base.mp4");
    await new Promise((resolve, reject) => {
      require("child_process").execFile("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-an", basePath],
        (e) => (e ? reject(e) : resolve()));
    });
    const baseMs = Date.now() - t0;

    const warnings = [];
    const fetchImg = async (label, u) => {
      if (!u) return { buf: null, type: "" };
      try {
        const r = await axios.get(u, { responseType: "arraybuffer", timeout: 15000 });
        return { buf: Buffer.from(r.data), type: String(r.headers["content-type"] || "") };
      } catch (e) { warnings.push(`${label} skipped: could not fetch (${e.message})`); return { buf: null, type: "" }; }
    };
    const [logo, headshot] = await Promise.all([fetchImg("logo", q.logoUrl), fetchImg("headshot", q.headshotUrl)]);
    const num = (v) => (v && !isNaN(Number(v)) ? Number(v).toLocaleString("en-US") : v);
    const data = {
      address: q.address, city: q.city, neighborhood: q.neighborhood, price: q.price, beds: q.beds, baths: q.baths,
      sqft: num(q.sqft), highlights: [q.h1, q.h2, q.h3], headline: q.headline, cta: q.cta, availability: q.availability,
      date: q.date, startTime: q.startTime, endTime: q.endTime, newPrice: q.newPrice, oldPrice: q.oldPrice, rent: q.rent,
      supporting: [q.s1, q.s2, q.s3], feature: q.feature, closingMessage: q.closingMessage, thankYou: q.thankYou,
      statusMessage: q.statusMessage, positioning: q.positioning, sellingPoint: q.sellingPoint,
    };
    const scenes = storyboard.resolveScenes(String(q.event), data, sceneCount);

    const t1 = Date.now();
    const params = { address: q.address || "", brand: { licensedName: q.name || "", dre: q.dre || "", brokerage: q.brokerage || "" },
      logoBuf: logo.buf, logoType: logo.type, headshotBuf: headshot.buf, headshotType: headshot.type, warnings };
    const bPngs = [], uPngs = [];
    for (let i = 0; i < scenes.length; i++) {
      bPngs.push(await storyboard.renderScenePng(scenes[i], params, path.join(workDir, `scene_b_${i}.png`), workDir, `b${i}`));
      uPngs.push(await storyboard.renderScenePng(scenes[i], { ...params, unbranded: true, brand: {}, logoBuf: null, headshotBuf: null }, path.join(workDir, `scene_u_${i}.png`), workDir, `u${i}`));
    }
    const badgePng = await renderBadgeLayer({ badgeType: "virtually_staged" }, path.join(workDir, "overlay_badge.png"));
    const QRCode = require("qrcode");
    const qrBuf = await QRCode.toBuffer("https://smartstagepro.com", { margin: 1, width: 300 });
    const qrPng = await renderQrLayer({ qrPng: qrBuf }, path.join(workDir, "overlay_qr.png"));
    const overlayMs = Date.now() - t1;

    const t2 = Date.now();
    const windows = Array.from({ length: sceneCount }, (_, i) => ({ start: i * clipDur, end: (i + 1) * clipDur }));
    const brandedMp4 = await storyboard.compositeStoryboard(basePath, bPngs, path.join(workDir, "reel_branded.mp4"), { badgePng, qrPng, windows });
    const unbrandedMp4 = await storyboard.compositeStoryboard(basePath, uPngs, path.join(workDir, "reel_unbranded.mp4"), { badgePng, qrPng, windows });
    const compositeMs = Date.now() - t2;

    const stamp = Date.now();
    const brandedUrl = await uploadScratchFile(brandedMp4, `test-storyboard-${q.event}-branded_${stamp}.mp4`, "video/mp4");
    const unbrandedUrl = await uploadScratchFile(unbrandedMp4, `test-storyboard-${q.event}-unbranded_${stamp}.mp4`, "video/mp4");
    res.json({
      success: true, event: q.event, scenes: scenes.map((s) => ({ role: s.role, suggestedImage: s.image, top: s.top || null, caption: s.caption || null, closing: s.closing || null })),
      timingsMs: { baseKenBurns: baseMs, overlayPngs: overlayMs, compositeBothVariants: compositeMs },
      warnings, brandedUrl, unbrandedUrl,
      note: "Uploaded to the smart-stage-scratch/ S3 prefix — auto-expires in 1-2 days.",
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
});

// ── TEMPORARY DIAGNOSTIC — HDR GAIN-MAP TEST TOOL ───────────────────────
// Added (July 29, 2026), per the July 28 architecture review's agreed
// first step: a standalone test tool, fully decoupled from production
// Smart Correct — inspect-only pass reporting HDR presence/type per
// file, then attempt decode and output recovered-vs-standard-decode
// side by side. This route, hdrTestPipeline.js, and hdrGainMapTest.py
// are the only files involved — none of them import from or are
// imported by correctPipeline.js / smartCorrect.py. No MLS guard, no
// Mertens, no brightness lift touched.
//
// Auth: same permanent x-railway-secret pattern as /test-ltx — this is
// Sam's own diagnostic tool, not browser-facing production traffic, so
// the short-lived HMAC token machinery /correct-image needs doesn't
// apply here. A companion static HTML page posts to this route with the
// secret pasted in by hand.
//
// Usage (POST, JSON body):
//   { imageBase64, mimeType, targetDisplayHeadroom?, highlightReserve? }
//   header: x-railway-secret: <RAILWAY_SECRET>
//
// Remove once the HDR decode investigation is done and either
// folded into production or abandoned.
//
// CORS: permissive on purpose. Unlike /correct-image (locked to the real
// production origin because it has no other auth on top of a short-lived
// token), this route is gated by the permanent x-railway-secret — origin
// restriction would add nothing here, and the companion test page may be
// opened from a local file, a Netlify preview, anywhere. Never make this
// pattern permissive on a route that lacks its own real auth.
app.use("/hdr-gainmap-test", (req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, x-railway-secret");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.post("/hdr-gainmap-test", requireSecret, async (req, res) => {
  const { imageBase64, mimeType, targetDisplayHeadroom, highlightReserve } = req.body || {};

  if (!imageBase64) {
    return res.status(400).json({ error: "Missing imageBase64" });
  }

  try {
    const result = await runHdrTest({ imageBase64, mimeType }, targetDisplayHeadroom, highlightReserve);
    res.json(result);
  } catch (err) {
    console.error("[hdr-gainmap-test] unexpected error:", err.message);
    res.status(500).json({ status: "error", error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Smart Stage PRO Plus render service listening on port ${PORT}`);
});
