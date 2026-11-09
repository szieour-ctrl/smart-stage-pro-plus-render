// agentMarketingRender.js — renders an Agent Marketing Reel from a frozen manifest (Oct 26, 2026).
//
// Reads ONLY the manifest and the prepared assets (backgrounds, narration, headshot); it makes no calls to GPT Image 2, ElevenLabs or any
// other outside service, so a failed render can be run again without paying for anything twice. One output per selected format.
// Everything with words or numbers is a transparent PNG drawn by agentMarketingCards.js; this file only moves them through time:
//   background plate -> slow Ken Burns clip per scene (exact frame counts, from the narration windows)
//   narration + music -> one audio bed
//   cards + caption lines -> faded onto the video by reelOverlay.compositeLayers (the same function Reel v1 uses, unchanged)
// Afterwards the finished file is checked: frames are pulled at the opening and closing and the MetroList notice is compared
// with the one the code drew.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { execFile } = require("child_process");
const cards = require("./agentMarketingCards");
const zones = require("./agentMarketingZones");
const styleMod = require("./agentMarketingStyle");
const lipSync = require("./agentMarketingLipSync");
const lipAlign = require("./agentMarketingLipAlign");
const { compositeLayers, probeDuration } = require("./reelOverlay");

const FPS = 25;
const FORMAT_CANVAS = { "9x16": "portrait", "16x9": "landscape" };
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { maxBuffer: 1 << 26 }, (e, so, se) => (e ? reject(new Error(`${cmd} failed: ${String(se).slice(-500)}`)) : resolve(so))));

// ── background motion ─────────────────────────────────────────────────────────────────────────────────────────
const CENTER_X = "iw/2-(iw/zoom/2)", CENTER_Y = "ih/2-(ih/zoom/2)";
function motionExpr(preset, frames) {
  const N = Math.max(1, frames - 1);
  switch (preset) {
    case "pull_back": return { z: `1.08-0.08*on/${N}`, x: CENTER_X, y: CENTER_Y };
    case "pan_left": return { z: "1.08", x: `(iw-iw/zoom)*(1-on/${N})`, y: CENTER_Y };
    case "pan_right": return { z: "1.08", x: `(iw-iw/zoom)*on/${N}`, y: CENTER_Y };
    case "tilt_up": return { z: "1.08", x: CENTER_X, y: `(ih-ih/zoom)*(1-on/${N})` };
    case "tilt_down": return { z: "1.08", x: CENTER_X, y: `(ih-ih/zoom)*on/${N}` };
    case "static_hold": return { z: "1", x: CENTER_X, y: CENTER_Y };
    default: return { z: `1+0.08*on/${N}`, x: CENTER_X, y: CENTER_Y }; // push_in
  }
}
/** One scene's background: the plate, slowly moving, exactly `frames` frames at 25 fps. */
async function backgroundClip(imagePath, frames, preset, size, outPath) {
  const { z, x, y } = motionExpr(preset, frames);
  const vf = `scale=${size.w * 2}:${size.h * 2}:force_original_aspect_ratio=increase,crop=${size.w * 2}:${size.h * 2},` +
    `zoompan=z='${z}':x='${x}':y='${y}':d=${frames}:s=${size.w}x${size.h}:fps=${FPS},format=yuv420p`;
  await run("ffmpeg", ["-y", "-threads", "2", "-i", imagePath, "-vf", vf, "-frames:v", String(frames), "-r", String(FPS), "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-an", outPath]);
  return outPath;
}

// ── captions ──────────────────────────────────────────────────────────────────────────────────────────────────
/** A caption line as a transparent full-frame PNG, drawn inside caption_zone: white text on a soft dark pill. */
async function captionLayer(text, canvas, brandFont, outPath) {
  const cv = cards.CANVAS[canvas], zone = zones.zonesFor("stat", canvas).caption_zone, portrait = canvas === "portrait";
  const size = portrait ? 54 : 44, family = brandFont || "Montserrat", maxW = portrait ? 900 : 1500;
  const words = String(text).split(/\s+/).filter(Boolean);
  const approx = (s) => s.length * size * 0.55;
  let lines = [words.join(" ")];
  if (approx(lines[0]) > maxW) { // two balanced lines
    let best = null;
    for (let k = 1; k < words.length; k++) {
      const a = words.slice(0, k).join(" "), b = words.slice(k).join(" ");
      const score = Math.max(a.length, b.length);
      if (!best || score < best.score) best = { a, b, score };
    }
    lines = best ? [best.a, best.b] : lines;
  }
  const lh = Math.round(size * 1.22), blockH = lines.length * lh;
  const w = Math.min(cv.w - 100, Math.round(Math.max(...lines.map(approx)) + 80));
  const x0 = Math.round((cv.w - w) / 2), y0 = Math.round(zone.y + (zone.h - blockH) / 2 - 14), h = blockH + 28;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  <rect x="${x0}" y="${y0}" width="${w}" height="${h}" rx="18" fill="#000000" fill-opacity="0.58"/>
  ${lines.map((l, i) => `<text x="${cv.w / 2}" y="${Math.round(y0 + 14 + size * 0.88 + i * lh)}" text-anchor="middle" font-family="${family}" font-weight="700" font-size="${size}" fill="#FFFFFF">${esc(l)}</text>`).join("\n  ")}
</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(outPath);
  return outPath;
}

// ── narration voice shaping ──────────────────────────────────────────────────────────────
// manifest.audio.voice_shape = { semitones: -1.5, bass_db: 3 }: lowers the narration's pitch (a little deeper, bigger voice) and adds
// low-end warmth. Timing is untouched: the pitch drop is a sample-rate change that atempo cancels, so every word stays where the
// timestamps say it is. Absent or zero = the voice as ElevenLabs made it.
function voiceShapeFilter(shape) {
  const st = Math.max(-4, Math.min(0, Number(shape && shape.semitones) || 0));
  const bass = Math.max(0, Math.min(8, Number(shape && shape.bass_db) || 0));
  const parts = [];
  if (st < 0) { const f = Math.pow(2, st / 12); parts.push(`aresample=44100,asetrate=${(44100 * f).toFixed(2)},aresample=44100,atempo=${(1 / f).toFixed(6)}`); }
  if (bass > 0) parts.push(`bass=g=${bass}:f=150:w=0.6`);
  return parts.length ? parts.join(",") + "," : "";
}

// ── cards from the manifest ───────────────────────────────────────────────────────────────────────────────────
// text_style "image" (default): ink, accent and soft fades follow the picture behind each scene; the brand contributes only the
// headshot, name and brokerage. "brand" keeps the legacy look (Brand DNA colours + font).
const imageMode = (m) => !(m.brand && m.brand.text_style === "brand");
// AI-image disclosure (Sam, Oct 29, 2026): a scene shows it in a format when the manifest records that scene's picture as AI-generated for that
// format. The wording comes only from the manifest (built by Netlify); a manifest without it (older jobs) draws nothing.
const FORMAT_OF_CANVAS = { portrait: "9x16", landscape: "16x9" };
function disclosureFor(m, scene, canvas) {
  const text = m && m.disclosure && typeof m.disclosure.text === "string" ? m.disclosure.text.trim() : "";
  const prov = scene && scene.visual && scene.visual.image_provenance;
  return text && prov && prov[FORMAT_OF_CANVAS[canvas]] === "ai" ? text : "";
}
// Article credit (Nov 12, 2026): a Reel that carries the MetroList notice credits the approved article on the scene(s) the manifest names. The text comes only from
// the manifest (built and checked by Netlify). That scene draws on the article, not the MetroList report, so its footer drops the MetroList label.
function creditFor(m, scene) {
  const c = m && m.notice_required !== false ? m.source_credit : null;
  const text = c && typeof c.text === "string" ? c.text.trim() : "";
  const isMiddle = scene && !/^(opening|closing)_/.test(scene.composition || "");
  return text && isMiddle && Array.isArray(c.scenes) && c.scenes.includes(scene.n) && scene.source_role === "article" ? text : "";
}
function noSourceLine(m) { return !!m && m.notice_required === false && m.no_source_line === true && !(m.source_line && m.source_line.text); }
function cardParams(m, scene, headshotBuf, style, canvas, logoBuf) {
  const b = m.brand || {};
  const brand = style ? { border: b.border } : { primary: b.primary, secondary: b.secondary, border: b.border, font: b.font };
  // A web-research Reel carries a code-built source line instead of the MetroList notice (notice_required:false); the card's footer
  // names the publishers, not MetroList.
  const sl = m.notice_required === false ? m.source_line : null;
  // A professional-introduction or education Reel has nothing to cite (Nov 28, 2026): the manifest says so explicitly with no_source_line, and no notice, source line or footer label is drawn.
  const noSource = noSourceLine(m);
  if (m.notice_required === false && !noSource && !(sl && sl.text)) throw new Error("This Reel has no source line and no MetroList notice; one of them is required.");
  // A MetroList Market Summary has no date range, only its printed publication line; the Netlify-built notice text carries that line word for word.
  const printed = !sl && m.notice && m.notice.disclosure && m.notice.text ? m.notice.text : null;
  const common = { period: sl || printed ? undefined : m.notice && m.notice.period, ...(printed ? { noticeText: printed } : {}), ...(sl ? { noticeText: sl.text, sourceLabel: sl.label || "Sources" } : {}), brand, agent: b.agent, headshotBuf, ...(logoBuf ? { logoBuf } : {}), style: style || undefined };
  return { ...scene.data, ...common, ...(noSource ? { noNotice: true, hideFooter: true } : {}), disclosure: disclosureFor(m, scene, canvas), ...(creditFor(m, scene) ? { hideFooter: true } : {}) };
}
/** Zones where words sit directly on the picture (opaque panels and the notice bar are not part of it). */
function textZones(scene, canvas, opts) {
  const z = zones.zonesFor(scene.composition, canvas, opts);
  const out = [z.headline_zone || z.editorial_content_zone, z.agent_name_zone, z.agent_identity_zone].filter(Boolean);
  return out;
}
async function renderSceneCard(m, scene, canvas, headshotBuf, outPng, plateBuf, opts = {}) {
  const map = zones.COMPOSITION_LAYOUT[scene.composition];
  if (!map) throw new Error(`Scene ${scene.n}: no renderer for composition "${scene.composition}"`);
  const [kind, layout] = map;
  const cv = cards.CANVAS[canvas];
  const zopts = { side: (scene.layout_options || {}).side, headshot: !!headshotBuf };
  const lay = layout === "headline_focus" ? {} : { layout };
  const fn = { opening: cards.renderOpeningCard, closing: cards.renderClosingCard, stat: cards.renderStatCard, compare: cards.renderCompareCard, expert: cards.renderExpertCard }[kind];
  const tz = textZones(scene, canvas, zopts);
  let style = null, legibility = null, lockScrim = 0, textPlate = 0;
  const lockRegion = (kind === "opening" || kind === "closing") && cv.hs ? { x: cv.marginX - 30, y: Math.round(cv.lockupCy - cv.hs / 2 - 14), w: cv.maxW, h: cv.hs + 28 } : null;
  if (imageMode(m) && plateBuf) style = await styleMod.styleFor(plateBuf, cv, tz);
  // A headline that still runs past its zone at the smallest size must not fail the Reel: the opening and closing cards give up their
  // secondary lines first (closing: tagline, then support; opening: eyebrow), and only a headline that cannot fit alone is an error.
  const droppable = { closing: ["tagline", "support"], opening: ["eyebrow"] }[kind] || [];
  const dropped = [];
  const paramsNow = async () => {
    const params = { ...cardParams(m, scene, headshotBuf, style, canvas, opts.logoBuf), ...lay, ...(scene.layout_options || {}) };
    if (opts.bigHeadshot) params.bigHeadshot = true;
    if (opts.presenterBuf && (kind === "opening" || kind === "closing")) { params.presenter = true; params.presenterBuf = opts.presenterBuf; }
    if (lockScrim) params.lockScrim = lockScrim;
    if (textPlate) params.textPlate = textPlate;
    if (scene.data && scene.data.approvedText && (kind === "expert" || kind === "closing")) params.noShrink = true;
    dropped.forEach((k) => { params[k] = ""; });
    return params;
  };
  const draw = async () => {
    for (;;) {
      // (words a subscriber approved at their size, a review's overlays, are never shrunk or dropped: see paramsNow)
      const params = await paramsNow();
      const out = await fn(params, outPng, canvas);
      // A card whose text was approved at its size is never shrunk or trimmed: it fits as approved or the render stops (the text is never dropped silently).
      const next = out.fits || params.noShrink ? null : droppable.find((k) => !dropped.includes(k));
      if (!next) return out;
      dropped.push(next);
    }
  };
  let r;
  for (let attempt = 0; ; attempt++) {
    r = await draw();
    if (!r.fits) throw new Error(`Scene ${scene.n} (${scene.composition}) does not fit its zone on ${canvas}`);
    if (!style) break;
    // Measure what was actually drawn against the picture; if too much of the ink is under the floor, add scrim and draw again.
    // Opening and closing: judge the WHOLE text stack (the zone alone stopped above the lowest lines, which sat over a busy roofline unchecked).
    const stackRegion = kind === "opening" && r.textBottom ? { x: 0, y: cv.top, w: Math.min(cv.w, r.stackRight || cv.w), h: Math.min(cv.h - cv.top, Math.round(r.textBottom - cv.top + 20)) } : tz[0];
    legibility = { share: 0, ...(await styleMod.checkLegibility(outPng, plateBuf, cv, style.ink, stackRegion)) };
    // The agent lockup is white small text (the brokerage line is 20-24px): it is measured on its own against the picture, to the stricter small-text floor, and gets a dark plate when it falls short.
    let lockBad = false;
    const lockReg = r.lockRegion || lockRegion;
    if (lockReg && (scene.composition === "opening_headline_focus" || scene.composition === "closing_headline_focus")) {
      const barePng = outPng + ".bare.png";
      await fn({ ...(await paramsNow()), bareLockup: true }, barePng, canvas);
      const lg = await styleMod.checkLockup(outPng, barePng, plateBuf, cv, lockReg, 4.5);
      try { fs.unlinkSync(barePng); } catch (e) { /* temp file */ }
      legibility.lockup = lg.ratioOfInkPixels; lockBad = lg.samples > 0 && lg.ratioOfInkPixels > 0.08;
    }
    // The check has a noise floor of its own (ink beside the gold label counts as under-floor even on a plain white picture). Once the fades are at their limit, the
    // opening is judged by how far it is ABOVE that floor, measured on the card itself against a plain light (or dark) picture; only a real excess adds the plate.
    let judgedByExcess = false;
    if (kind === "opening" && style.scrim >= 1.6 && legibility.ratioOfInkPixels > 0.04) {
      const flat = await sharp({ create: { width: cv.w, height: cv.h, channels: 3, background: styleMod.hexLum(style.ink) < 0.5 ? "#ffffff" : "#000000" } }).jpeg().toBuffer();
      const floor = (await styleMod.checkLegibility(outPng, flat, cv, style.ink, stackRegion)).ratioOfInkPixels;
      legibility.noiseFloor = floor; legibility.ratioOfInkPixels = Math.max(0, Math.round((legibility.ratioOfInkPixels - floor) * 1000) / 1000); judgedByExcess = true;
    }
    const headBad = legibility.ratioOfInkPixels > (judgedByExcess ? 0.03 : 0.04);
    if ((!headBad && !lockBad) || attempt >= 5) break;
    let changed = false;
    if (lockBad && lockScrim < 0.7) { lockScrim = Math.min(0.7, lockScrim + 0.2); changed = true; }
    if (headBad && style.scrim < 1.6) { style = { ...style, scrim: Math.min(1.6, (style.scrim || 0) + 0.5) }; changed = true; }
    // After the fades are at their limit and the words are still hard to read over the picture, a soft plate goes behind the text stack (opening and closing only).
    else if (headBad && kind === "opening" && textPlate < 0.8) { textPlate = Math.min(0.8, textPlate + 0.35); changed = true; }
    if (!changed) break;
  }
  const verdict = await zones.checkCard(scene.composition, canvas, outPng, zopts);
  if (!verdict.ok) throw new Error(`Scene ${scene.n} (${scene.composition}) layout problem on ${canvas}: ${verdict.problems.join("; ")}`);
  // Opening and closing cards carry the disclosure inside their bottom source bar (drawn with the card); a middle card gets it as a footer line now,
  // after its layout has been checked, so the check keeps judging only the card's own text.
  const disclosure = disclosureFor(m, scene, canvas);
  if (disclosure && kind !== "opening" && kind !== "closing") await cards.applyDisclosure(outPng, canvas, disclosure, cardParams(m, scene, headshotBuf, style, canvas));
  // the article credit goes on after the disclosure, above it; the disclosure's fade (when there is one) already darkens the strip
  const creditText = creditFor(m, scene);
  const credit = creditText ? await cards.applySourceCredit(outPng, canvas, creditText, cardParams(m, scene, headshotBuf, style, canvas), { withFade: !disclosure }) : null;
  const warnings = [...(r.warnings || [])];
  if (dropped.length) warnings.push(`scene ${scene.n}: the ${dropped.join(" and ")} line${dropped.length > 1 ? "s were" : " was"} left off to fit the ${canvas} frame`);
  if (legibility && legibility.ratioOfInkPixels > (legibility.noiseFloor !== undefined ? 0.03 : 0.04)) warnings.push(`text over the picture is hard to read in ${Math.round(legibility.ratioOfInkPixels * 100)}% of the headline area`);
  return { png: outPng, headshot: r.headshot || null, disclosure: !!disclosure, credit: credit ? { text: creditText, size: credit.size, lines: credit.lines.length, band: credit.band } : null, warnings, style: style && { ink: style.ink, accent: style.accent, scrim: style.scrim }, legibility };
}

// ── after-the-fact checks ─────────────────────────────────────────────────────────────────────────────────────
/** Pull one frame from the finished video. */
async function frameAt(video, sec, outPng) {
  await run("ffmpeg", ["-y", "-ss", sec.toFixed(2), "-i", video, "-frames:v", "1", outPng]);
  return outPng;
}
/**
 * Compare the MetroList notice bar in a finished frame with the one the code drew. The bar is opaque ink with white text, so the same
 * pixels must show up in the video (within compression noise). Returns { ok, meanDiff, frame }.
 */
async function verifyNoticeInFrame(video, sec, cardPng, canvas, outDir, label) {
  const zone = zones.zonesFor("opening", canvas).disclosure_zone;
  const framePng = await frameAt(video, sec, path.join(outDir, `${label}.png`));
  const read = async (p) => sharp(p).removeAlpha().extract({ left: zone.x, top: zone.y, width: zone.w, height: zone.h }).raw().toBuffer();
  const [a, b] = await Promise.all([read(framePng), read(cardPng)]);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  const meanDiff = sum / a.length;
  return { ok: meanDiff < 12, meanDiff: Math.round(meanDiff * 100) / 100, frame: framePng, sec: Math.round(sec * 100) / 100, region: zone };
}

/**
 * Confirm the disclosure line is really in a finished frame. The card PNG tells exactly which pixels are the line (bright, opaque pixels in the
 * bottom band; a soft fade is never opaque), so the same pixels in the finished video frame must be bright too, whatever the picture behind them.
 */
async function verifyDisclosureInFrame(video, cardPng, sec, canvas, outDir, label) {
  const cv = cards.CANVAS[canvas], band = { left: Math.round(cv.w * 0.1), top: cv.h - (canvas === "portrait" ? 42 : 34), width: Math.round(cv.w * 0.8), height: canvas === "portrait" ? 36 : 30 }; // the line sits here on opening/closing bars and on middle-card footers
  const framePng = await frameAt(video, sec, path.join(outDir, `${label}.png`));
  const frame = await sharp(framePng).removeAlpha().extract(band).raw().toBuffer();
  const { data: card, info } = await sharp(cardPng).ensureAlpha().extract(band).raw().toBuffer({ resolveWithObject: true });
  let mask = 0, hit = 0;
  for (let i = 0; i < band.width * band.height; i++) {
    const c = i * info.channels, f = i * 3;
    if (card[c + 3] >= 200 && Math.min(card[c], card[c + 1], card[c + 2]) >= 170) {
      mask++;
      if (Math.min(frame[f], frame[f + 1], frame[f + 2]) >= 150) hit++;
    }
  }
  return { ok: mask >= 120 && hit / mask >= 0.8, linePixels: mask, shownInFrame: mask ? Math.round((100 * hit) / mask) / 100 : 0, frame: framePng, sec: Math.round(sec * 100) / 100 };
}

/**
 * Confirm the article credit is really in a finished frame: the card PNG's bright, opaque pixels in the credit's band are the credit's letters, so the same
 * pixels in the video frame must be bright too. The band sits above the disclosure line and below the caption band, so nothing else is in it.
 */
async function verifyCreditInFrame(video, cardPng, sec, band, outDir, label) {
  const framePng = await frameAt(video, sec, path.join(outDir, `${label}.png`));
  const frame = await sharp(framePng).removeAlpha().extract(band).raw().toBuffer();
  const { data: card, info } = await sharp(cardPng).ensureAlpha().extract(band).raw().toBuffer({ resolveWithObject: true });
  let mask = 0, hit = 0;
  for (let i = 0; i < band.width * band.height; i++) {
    const c = i * info.channels, f = i * 3;
    if (card[c + 3] >= 200 && Math.min(card[c], card[c + 1], card[c + 2]) >= 170) {
      mask++;
      if (Math.min(frame[f], frame[f + 1], frame[f + 2]) >= 150) hit++;
    }
  }
  return { ok: mask >= 300 && hit / mask >= 0.8, linePixels: mask, shownInFrame: mask ? Math.round((100 * hit) / mask) / 100 : 0, frame: framePng, sec: Math.round(sec * 100) / 100 };
}

// ── the render ────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * renderAgentMarketing(job, onStep, deps)
 *   job   { jobId, manifest, assets: { [key]: url }, outDir? }   manifest is the validated am-manifest-2 document
 *   deps  { fetchAsset(key) -> Buffer, getMusic(workDir, seconds, style) -> path, upload(localPath, key) -> key }  (all injectable for tests)
 * Returns { outputs: { "9x16": { key|path, ... } }, checks, warnings }.
 */
async function renderAgentMarketing(job, onStep = () => {}, deps = {}) {
  const m = job.manifest;
  if (!m || m.version !== "am-manifest-2") throw new Error("Not an Agent Marketing manifest (am-manifest-2)");
  const formats = (m.formats || []).filter((f) => FORMAT_CANVAS[f]);
  if (!formats.length) throw new Error("The manifest names no format to render");
  const fetchAsset = deps.fetchAsset || (async (key) => {
    const axios = require("axios");
    const url = job.assets && job.assets[key];
    if (!url) throw new Error(`No download link for asset "${key}"`);
    const r = await axios.get(url, { responseType: "arraybuffer", timeout: 60000 });
    return Buffer.from(r.data);
  });
  const getMusic = deps.getMusic || (async (workDir, seconds, style) => require("./musicGen").generateMusic({ durationSeconds: Math.ceil(seconds) + 1, musicStyle: style || "default", workDir }));
  const upload = deps.upload || (async (p, key) => require("./s3Upload").uploadReelDraft(p, key));

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `am-${job.jobId}-`));
  const warnings = [], outputs = {}, checks = {}, lipsyncReport = {};
  try {
    onStep("Fetching the prepared assets");
    const headshotBuf = m.brand && m.brand.headshot_key ? await fetchAsset(m.brand.headshot_key) : null;
    // Nov 29, 2026: the approved seated-at-desk pose (manifest.brand.presenter_key) fills the larger presenter frame on the opening and closing cards. Without it, or when it
    // cannot be read, the cards keep the circular headshot exactly as before.
    let presenterBuf = null;
    if (m.brand && m.brand.presenter_key) { try { presenterBuf = await fetchAsset(m.brand.presenter_key); await sharp(presenterBuf).metadata(); } catch (e) { presenterBuf = null; warnings.push("the approved pose could not be read; the headshot circle is shown"); } }
    // Nov 29, 2026 (Sam): the subscriber chooses per card. brand.presenter_roles lists the cards that show the seated frame ("opening", "closing"); the other keeps the headshot circle.
    const presenterRoles = Array.isArray(m.brand && m.brand.presenter_roles) ? m.brand.presenter_roles : ["opening", "closing"];
    // The subscriber's logo is optional: a missing or unreachable one only adds a warning; the Reel is made without it.
    let logoBuf = null;
    if (m.brand && m.brand.logo_key) {
      try { logoBuf = await fetchAsset(m.brand.logo_key); } catch (e) { warnings.push("The logo could not be downloaded, so the Reel was made without it."); }
    }
    const narrationPath = path.join(workDir, "narration.mp3");
    fs.writeFileSync(narrationPath, await fetchAsset(m.audio.narration_key));
    const total = m.scenes[m.scenes.length - 1].window.end;

    for (const format of formats) {
      const canvas = FORMAT_CANVAS[format], cv = cards.CANVAS[canvas], size = { w: cv.w, h: cv.h };
      const dir = path.join(workDir, format);
      fs.mkdirSync(dir, { recursive: true });

      onStep(`Rendering the ${format} backgrounds`);
      const clips = [];
      const sceneLip = {};   // scene n -> true when the scene's own picture is now the talking clip
      for (const sc of m.scenes) {
        const img = path.join(dir, `plate_${sc.n}`);
        fs.writeFileSync(img, await fetchAsset(sc.visual.image_keys[format]));
        const frames = Math.max(1, Math.round(sc.window.end * FPS) - Math.round(sc.window.start * FPS));
        clips.push(await backgroundClip(img, frames, sc.visual.motion || "push_in", size, path.join(dir, `clip_${sc.n}.mp4`)));
        // Nov 29, 2026 (Sam): "my scene image" on an opening or closing card. The subscriber's own Image of you for this scene is animated and fills the whole frame;
        // the card's words are drawn over it later like over any picture. The still plate plays for the first fraction of a second, then the clip takes over.
        const sreq = lipSync.requestFor(sc, format);
        if (sreq && sreq.mode === "scene") {
          const note = (status, reason, extra) => (lipsyncReport[format] = lipsyncReport[format] || []).push({ scene: sc.n, mode: "scene", status, ...(reason ? { reason } : {}), ...(extra || {}) });
          try {
            const cp = path.join(dir, `lip_${sc.n}.mp4`);
            fs.writeFileSync(cp, await fetchAsset(sreq.clipKey));
            const cd = await probeDuration(cp);
            if (!(cd > 0.5)) throw new Error("the clip has no usable video");
            let measured = null;
            try { measured = await lipAlign.measureLead(cp); } catch (e) { console.error("[lipsync] measurement failed:", String(e.message).slice(0, 160)); }
            const dl = lipSync.chooseDelay(sc, measured);
            const out = path.join(dir, `clip_${sc.n}_scene.mp4`);
            await lipSync.overlayClips(clips[clips.length - 1], [{ n: sc.n, clip: cp, start: dl.delaySec, end: frames / FPS, place: { x: 0, y: 0, w: size.w, h: size.h, shape: "rect", rx: 0 } }], out, dir);
            clips[clips.length - 1] = out; sceneLip[sc.n] = true;
            note("used", null, { delay_ms: Math.round(dl.delaySec * 1000), delay_source: dl.source, ...(measured ? { measured_lead_ms: Math.round(measured.leadSec * 1000), match: measured.corr } : {}) });
          } catch (e) {
            const why = String(e.message).slice(0, 120);
            warnings.push(`${format} scene ${sc.n}: no lip sync on the scene image (${why}); the still image is shown`);
            note("fallback", why);
          }
        }
      }
      const list = path.join(dir, "clips.txt");
      fs.writeFileSync(list, clips.map((c) => `file '${c}'`).join("\n"));
      const silent = path.join(dir, "silent.mp4");
      await run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-an", silent]);

      onStep(`Mixing the ${format} audio`);
      const music = await getMusic(workDir, total, job.musicStyle);
      const base = path.join(dir, "base.mp4");
      await run("ffmpeg", ["-y", "-i", silent, "-i", narrationPath, "-i", music, "-filter_complex",
        `[1:a]${voiceShapeFilter(m.audio && m.audio.voice_shape)}apad,atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS[v];` +
        `[2:a]atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS,volume=0.13,afade=t=in:st=0:d=0.5,afade=t=out:st=${Math.max(0, total - 1.2).toFixed(2)}:d=1.2[m];` +
        `[v][m]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[a]`,
        "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", base]);

      onStep(`Drawing the ${format} cards and captions`);
      const layers = [], noticeCards = [], disclosureCards = [], creditCards = [];
      const lipItems = [];
      for (let i = 0; i < m.scenes.length; i++) {
        const sc = m.scenes[i], last = i === m.scenes.length - 1;
        // Optional lip-sync clip for this scene (opening/closing): fetched first, so the card can draw the larger headshot only when a clip will use it.
        const lreq0 = lipSync.requestFor(sc, format);
        const lreq = lreq0 && lreq0.mode !== "scene" ? lreq0 : null;   // a scene-image clip is already part of the background (above)
        let clipPath = null, clipDur = 0, clipFail = null;
        if (lreq) {
          try {
            clipPath = path.join(dir, `lip_${sc.n}.mp4`);
            fs.writeFileSync(clipPath, await fetchAsset(lreq.clipKey));
            clipDur = await probeDuration(clipPath);
            if (!(clipDur > 0.5)) throw new Error("the clip has no usable video");
          } catch (e) { clipFail = String(e.message).slice(0, 120); clipPath = null; }
        }
        // With the scene's own picture talking, the card carries no headshot badge or seated frame: the person is the picture.
        const onScene = !!sceneLip[sc.n];
        const r = await renderSceneCard(m, onScene ? sceneCardText(sc) : sc, canvas, onScene ? null : headshotBuf, path.join(dir, `card_${sc.n}.png`), fs.readFileSync(path.join(dir, `plate_${sc.n}`)), { bigHeadshot: !!clipPath, logoBuf, presenterBuf: onScene ? null : presenterFor(presenterBuf, presenterRoles, i, last) });
        (checks.style = checks.style || {})[`${format}_${sc.n}`] = { style: r.style, legibility: r.legibility && r.legibility.ratioOfInkPixels };
        r.warnings.forEach((w) => warnings.push(`${format} scene ${sc.n}: ${w}`));
        // Anything that stops the clip from being used leaves the still headshot and is reported.
        if (lreq) {
          const note = (status, reason, extra) => (lipsyncReport[format] = lipsyncReport[format] || []).push({ scene: sc.n, status, ...(reason ? { reason } : {}), ...(extra || {}) });
          const place = clipPath ? lipSync.placement(r.headshot) : null;
          if (clipFail) { warnings.push(`${format} scene ${sc.n}: no lip sync (${clipFail}); the still headshot is shown`); note("fallback", clipFail); }
          else if (!place) { warnings.push(`${format} scene ${sc.n}: no lip sync (this layout has no headshot area); the still headshot is shown`); note("fallback", "no headshot area in this layout"); }
          else {
            // HeyGen's mouth runs ahead of its own audio by a small, clip-by-clip amount (75-95 ms on the pilot clips), so each clip is measured and started
            // that much later. A failed measurement keeps the 80 ms default; it never stops the Reel.
            let measured = null;
            try { measured = await lipAlign.measureLead(clipPath); } catch (e) { console.error("[lipsync] measurement failed:", String(e.message).slice(0, 160)); }
            const dl = lipSync.chooseDelay(sc, measured);
            lipItems.push({ n: sc.n, clip: clipPath, start: sc.window.start + dl.delaySec, end: sc.window.end, place, clipSec: clipDur });
            note("used", null, { delay_ms: Math.round(dl.delaySec * 1000), delay_source: dl.source, ...(measured ? { measured_lead_ms: Math.round(measured.leadSec * 1000), match: measured.corr } : {}) });
          }
        }
        // a figure card can be told to wait for the moment its number is spoken (card_start_sec); the picture and captions play meanwhile
        const start = Number.isFinite(sc.card_start_sec) && sc.card_start_sec > sc.window.start && sc.card_start_sec < sc.window.end - 1 ? sc.card_start_sec : sc.window.start + (i === 0 ? 0.2 : 0.15);
        const l = { png: r.png, startSec: start, fadeSec: 0.45 };
        if (!last) { l.endSec = sc.window.end - 0.02; l.fadeOutSec = 0.3; }
        layers.push(l);
        if (r.disclosure) disclosureCards.push({ n: sc.n, png: r.png, mid: Math.max(start + 0.6, Math.min(sc.window.end - 0.4, start + 1.6)) < sc.window.end - 0.35 ? Math.max(start + 0.6, Math.min(sc.window.end - 0.4, start + 1.6)) : (start + sc.window.end) / 2, label: `disclosure_scene${sc.n}` });
        if (r.credit) creditCards.push({ n: sc.n, png: r.png, band: r.credit.band, lines: r.credit.lines, mid: Math.max(start + 0.6, Math.min(sc.window.end - 0.4, start + 1.6)) < sc.window.end - 0.35 ? Math.max(start + 0.6, Math.min(sc.window.end - 0.4, start + 1.6)) : (start + sc.window.end) / 2, label: `credit_scene${sc.n}` });
        if (/^(opening|closing)_/.test(sc.composition) && !noSourceLine(m)) noticeCards.push({ png: r.png, mid: last ? Math.max(start + 0.55, Math.min(total - 0.6, start + 1.6)) : Math.min(start + 1.6, (start + 0.5 + sc.window.end - 0.32) / 2), label: `notice_scene${sc.n}` });
      }
      for (let k = 0; k < m.captions.length; k++) {
        const c = m.captions[k];
        const png = await captionLayer(c.text, canvas, imageMode(m) ? undefined : (m.brand && m.brand.font), path.join(dir, `cap_${k}.png`));
        layers.push({ png, startSec: c.start, endSec: Math.min(total, c.end), fadeSec: 0.12, fadeOutSec: 0.12 });
      }

      onStep(`Finishing the ${format} video`);
      const outMp4 = path.join(dir, `agent_marketing_${format}.mp4`);
      await compositeLayers(base, layers, outMp4);
      let finalMp4 = outMp4;
      if (lipItems.length) {
        onStep(`Adding the ${format} lip-sync clips`);
        try { finalMp4 = await lipSync.overlayClips(outMp4, lipItems, path.join(dir, `agent_marketing_${format}_lip.mp4`), dir); }
        catch (e) {
          warnings.push(`${format}: the lip-sync clips could not be added (${String(e.message).slice(0, 120)}); the still headshots are shown`);
          (lipsyncReport[format] || []).forEach((x) => { if (x.status === "used") { x.status = "fallback"; x.reason = "the clip could not be composited"; } });
          finalMp4 = outMp4;
        }
      }
      const dur = await probeDuration(finalMp4);

      onStep(`Checking the ${format} video`);
      const checkDir = job.outDir ? path.join(job.outDir, "checks", format) : path.join(dir, "checks");
      fs.mkdirSync(checkDir, { recursive: true });
      const notices = [];
      for (const nc of noticeCards) notices.push(await verifyNoticeInFrame(finalMp4, nc.mid, nc.png, canvas, checkDir, nc.label));
      const disclosures = [];
      for (const dc of disclosureCards) disclosures.push({ scene: dc.n, ...(await verifyDisclosureInFrame(finalMp4, dc.png, dc.mid, canvas, checkDir, dc.label)) });
      const credits = [];
      for (const cc of creditCards) credits.push({ scene: cc.n, lines: cc.lines, ...(await verifyCreditInFrame(finalMp4, cc.png, cc.mid, cc.band, checkDir, cc.label)) });
      const expectedCredit = m.notice_required !== false && m.source_credit && Array.isArray(m.source_credit.scenes) ? m.scenes.filter((x) => creditFor(m, x)).map((x) => x.n) : [];
      checks[format] = { durationSec: Math.round(dur * 100) / 100, notice: notices, noticeOk: noSourceLine(m) ? notices.length === 0 : notices.length > 0 && notices.every((n) => n.ok), disclosure: { expectedScenes: disclosureCards.map((d) => d.n), checked: disclosures, ok: disclosures.every((d) => d.ok) }, credit: { expectedScenes: expectedCredit, checked: credits, ok: credits.length === expectedCredit.length && credits.every((c) => c.ok) } };
      if (!checks[format].disclosure.ok) throw new Error(`The AI image disclosure could not be confirmed on every applicable scene of the finished ${format} video (scenes ${disclosures.filter((d) => !d.ok).map((d) => d.scene).join(", ")})`);
      if (!checks[format].credit.ok) throw new Error(`The article source credit could not be confirmed on every credited scene of the finished ${format} video (scenes ${expectedCredit.filter((n) => !credits.some((c) => c.scene === n && c.ok)).join(", ")})`);
      if (!checks[format].noticeOk) throw new Error(`The MetroList notice could not be confirmed in the finished ${format} video`);

      if (job.outDir) {
        const dest = path.join(job.outDir, `agent_marketing_${format}.mp4`);
        fs.mkdirSync(job.outDir, { recursive: true });
        fs.copyFileSync(finalMp4, dest);
        outputs[format] = { path: dest };
      } else {
        outputs[format] = { key: await upload(finalMp4, `smart-stage-reel-drafts/agent-marketing/${job.jobId}/${format}_${Date.now()}.mp4`) };
      }
    }
    const keys = {}; for (const f of Object.keys(outputs)) if (outputs[f].key) keys[f] = outputs[f].key;
    // the per-clip lip-sync numbers (delay used, measured lead) ride along in `checks`, which the job keeps, so they can be read after a render
    if (Object.keys(lipsyncReport).length) checks.lipsync = lipsyncReport;
    return { outputs, keys, checks, warnings, durationSec: total, ...(Object.keys(lipsyncReport).length ? { lipsync: lipsyncReport } : {}) };
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
}

// The seated frame is drawn only on the cards the subscriber chose it for (the first scene is the opening, the last is the closing).
// "My scene image" (Nov 29, 2026, Sam): the person fills the frame, so the card keeps only its title (opening) or its call to action with the agent's name and brokerage (closing).
// The statement line, report label, supporting line and tagline are left off so nothing sits across the face.
function sceneCardText(sc) {
  const comp = String(sc.composition || ""), data = { ...(sc.data || {}) };
  if (/^opening/.test(comp)) { data.headline = ""; data.eyebrow = ""; }
  else if (/^closing/.test(comp)) { data.support = ""; data.tagline = ""; }
  return { ...sc, data };
}
function presenterFor(buf, roles, i, last) {
  const role = i === 0 ? "opening" : last ? "closing" : "";
  return buf && role && Array.isArray(roles) && roles.includes(role) ? buf : null;
}

module.exports = { sceneCardText, presenterFor, noSourceLine, disclosureFor, creditFor, verifyDisclosureInFrame, verifyCreditInFrame, renderAgentMarketing, renderSceneCard, backgroundClip, captionLayer, verifyNoticeInFrame, motionExpr, FORMAT_CANVAS, voiceShapeFilter };
