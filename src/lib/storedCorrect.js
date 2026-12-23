// storedCorrect.js — UX-001 Phase 2: Smart Correct on a photograph that is already in private storage.
//
// Netlify sends a signed request naming the runs, a short-lived read link for each stored upload and short-lived write links for
// the outputs. This service runs the SAME correctOneImage() as /correct-image (no engine setting is passed or changed), uploads
// what it produced and reports back with a signed message. It holds no storage or database credentials for this.
// /correct-image and /correct-batch are untouched.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const axios = require("axios");

const WINDOW_MS = 5 * 60 * 1000;
const MAX_SOURCE_BYTES = 62 * 1024 * 1024;
const PROC = { dim: 3000, bytes: 4000000 };
const THUMB = { dim: 480, bytes: 400000 };
const RETRY_MS = [0, 2000, 8000, 30000, 90000];

// Same scheme as Netlify's lib/sc-stored.js. The key is derived, so the browser upload token (signed with the raw secret) can never pass.
const derived = (secret) => crypto.createHmac("sha256", String(secret)).update("ssp-sc-stored-v1").digest();
const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sign = (secret, purpose, ts, raw) => crypto.createHmac("sha256", derived(secret)).update(`${purpose}.${ts}.${sha256hex(raw)}`).digest("hex");
function verify(secret, purpose, headers, raw, now = Date.now()) {
  const ts = Number(headers["x-sc-timestamp"]);
  const given = String(headers["x-sc-signature"] || "");
  if (!secret || !raw || !Number.isFinite(ts) || Math.abs(now - ts) > WINDOW_MS || !/^[0-9a-f]{64}$/.test(given)) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(sign(secret, purpose, ts, raw)));
}

// Links may only point at our storage, and reports may only go to our site.
function urlAllowed(value, hosts, allowHttp) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) return false;
    return hosts.some((h) => (h.startsWith(".") ? u.hostname.endsWith(h) : u.hostname === h));
  } catch { return false; }
}

async function jpegWithin(sharp, buf, maxDim, maxBytes) {
  for (const quality of [88, 80, 70, 60, 50]) {
    const out = await sharp(buf).rotate().resize({ width: maxDim, height: maxDim, fit: "inside", withoutEnlargement: true }).jpeg({ quality }).toBuffer();
    if (out.length <= maxBytes) return out;
  }
  return null;
}

function createStoredCorrect(deps) {
  const {
    correctOneImage, sharp = require("sharp"), http = axios, secret = () => process.env.RAILWAY_SECRET,
    storageHosts = [".amazonaws.com"], callbackHosts = (process.env.SC_CALLBACK_HOSTS || "smartstagepro.com").split(",").map((s) => s.trim()),
    allowHttp = false, concurrency = 4, retryMs = RETRY_MS, log = console,
  } = deps;
  const seen = new Map(); // runId -> time accepted, so a repeated or replayed request never runs twice
  const queue = [];
  let active = 0;
  let idle = [];

  function pump() {
    while (active < concurrency && queue.length) {
      const { job, callbackUrl } = queue.shift();
      active++;
      process_(job, callbackUrl).catch((e) => log.error(`[correct-stored] ${job.runId}: ${e.message}`)).finally(() => {
        active--;
        pump();
        if (!active && !queue.length) { idle.forEach((f) => f()); idle = []; }
      });
    }
  }

  async function report(callbackUrl, body) {
    const raw = JSON.stringify(body);
    for (const wait of retryMs) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const ts = Date.now();
      try {
        const res = await http.post(callbackUrl, raw, {
          headers: { "Content-Type": "application/json", "x-sc-timestamp": String(ts), "x-sc-signature": sign(secret(), "report", ts, raw) },
          timeout: 30000, maxRedirects: 0, validateStatus: () => true, transformRequest: [(d) => d],
        });
        if (res.status < 500) return res.status;
        log.error(`[correct-stored] ${body.runId}: report answered ${res.status}`);
      } catch (e) {
        log.error(`[correct-stored] ${body.runId}: report failed: ${e.message}`);
      }
    }
    return 0; // the run closes on its own after 30 minutes; nothing is charged
  }

  const put = (target, buf) => http.put(target.url, buf, { headers: { "Content-Type": target.type }, maxBodyLength: Infinity, timeout: 120000, maxRedirects: 0 });

  async function process_(job, callbackUrl) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-stored-"));
    try {
      const src = await http.get(job.sourceUrl, { responseType: "arraybuffer", maxContentLength: MAX_SOURCE_BYTES, timeout: 120000, maxRedirects: 0 });
      const result = await correctOneImage({ id: job.runId, imageBase64: Buffer.from(src.data).toString("base64"), mimeType: job.mimeType }, workDir);
      if (result.status !== "done") return await report(callbackUrl, { runId: job.runId, ok: false, error: String(result.error || "ENGINE_FAILED").slice(0, 300) });

      const out = Buffer.from(result.correctedBase64, "base64");
      const meta = await sharp(out).metadata();
      const isJpeg = out[0] === 0xff && out[1] === 0xd8;
      const flags = { hasProcessing: false, hasThumb: false, hasDownload: false };
      await put(job.uploads.result, out);
      if (!(isJpeg && Math.max(meta.width, meta.height) <= PROC.dim && out.length <= PROC.bytes)) {
        const proc = await jpegWithin(sharp, out, PROC.dim, PROC.bytes);
        if (proc) { await put(job.uploads.processing, proc); flags.hasProcessing = true; }
      }
      const thumb = await jpegWithin(sharp, out, THUMB.dim, THUMB.bytes);
      if (thumb) { await put(job.uploads.thumb, thumb); flags.hasThumb = true; }
      if (!isJpeg && job.uploads.download) {
        await put(job.uploads.download, await sharp(out).flatten({ background: "#ffffff" }).jpeg({ quality: 95 }).toBuffer());
        flags.hasDownload = true;
      }
      const { modulesApplied, modulesSkipped, perspectiveCorrectionDegrees, level0Scene, level4QC } = result;
      return await report(callbackUrl, {
        runId: job.runId, ok: true, resultSha256: sha256hex(out), width: meta.width, height: meta.height, ...flags,
        report: { modulesApplied, modulesSkipped, perspectiveCorrectionDegrees, level0Scene, level4QC },
      });
    } catch (e) {
      log.error(`[correct-stored] ${job.runId}: ${e.message}`);
      return await report(callbackUrl, { runId: job.runId, ok: false, error: "PROCESSING_FAILED" });
    } finally {
      fs.rm(workDir, { recursive: true, force: true }, () => {});
    }
  }

  const rawParser = express.json({ limit: "1mb", verify: (req, _res, buf) => { req.rawBody = buf.toString("utf8"); } });

  function handler(req, res) {
    if (!verify(secret(), "dispatch", req.headers, req.rawBody)) return res.status(401).json({ error: "Unauthorized" });
    const { jobs, callbackUrl } = req.body || {};
    const link = (v) => urlAllowed(v, storageHosts, allowHttp);
    const valid = Array.isArray(jobs) && jobs.length > 0 && jobs.length <= 50 && urlAllowed(callbackUrl, callbackHosts, allowHttp) &&
      jobs.every((j) => /^[0-9a-f-]{36}$/i.test(j.runId || "") && link(j.sourceUrl) && j.uploads &&
        ["result", "processing", "thumb"].every((k) => j.uploads[k] && link(j.uploads[k].url)) && (!j.uploads.download || link(j.uploads.download.url)));
    if (!valid) return res.status(400).json({ error: "Invalid request" });
    const now = Date.now();
    for (const [id, at] of seen) if (now - at > 60 * 60 * 1000) seen.delete(id);
    let accepted = 0;
    for (const job of jobs) {
      if (seen.has(job.runId)) continue;
      seen.set(job.runId, now);
      queue.push({ job, callbackUrl });
      accepted++;
    }
    res.status(202).json({ accepted });
    setImmediate(pump);
  }

  return {
    mount: (app) => app.post("/correct-stored", rawParser, handler),
    drain: () => new Promise((r) => (active || queue.length ? idle.push(r) : r())),
  };
}

module.exports = { createStoredCorrect, sign, verify, urlAllowed };
