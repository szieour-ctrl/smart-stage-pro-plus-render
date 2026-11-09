// agentMarketingCards.js — Agent Marketing (Local Market Insider) opening and closing cards.
//
// Oct 26, 2026. Part of the "editorial compositing" split: GPT Image 2 makes a TEXT-FREE
// background plate; everything with words, numbers, names or compliance wording is drawn here
// by code as a transparent PNG layer (sharp + SVG, same engine as reelOverlay.js) and placed by
// ffmpeg. Nothing in this file is wired into a render route yet.
//
// Two cards, two canvases each:
//   opening  — market name + "Market Update", the hook headline, eyebrow with the report period,
//              agent lockup (headshot circle, name, brokerage) and the MetroList notice bar.
//   closing  — CTA headline, supporting line, tagline, agent lockup, MetroList notice bar.
//              variant "headshot" (default): circular headshot lockup.
//              variant "portrait": the background plate already contains the agent (Appearance
//              Sheet, later); no circle is drawn, the name lockup moves beside the portrait zone.
//   canvas "portrait" = 1080x1920 (9:16), "landscape" = 1920x1080 (16:9).
//
// The MetroList notice and the period are built HERE from the report's date window (never typed
// by the planner or the model). Caption band: captions go in CAPTION_BAND[canvas], above the
// notice bar; no card puts anything inside it.
const fs = require("fs");
const sharp = require("sharp");
const { logoPlate } = require("./agentMarketingLogo");

const CANVAS = {
  portrait: {
    w: 1080, h: 1920, marginX: 105, maxW: 870,
    notice: { h: 150, size: 28, maxW: 960 },
    captionBand: { y: 1585, h: 180 },
    lockupCy: 1395, hs: 240,
    bottomLimit: 1235,
    title: 176, kind: 118, sub: 74, subMaxW: 700, eyebrow: 26, headline: 108, support: 66,
    top: 150,
    portraitZone: { x: 0, y: 960, w: 800, h: 780 },
  },
  landscape: {
    w: 1920, h: 1080, marginX: 130, maxW: 1000,
    notice: { h: 104, size: 26, maxW: 1700 },
    captionBand: { y: 860, h: 100 },
    lockupCy: 740, hs: 150,
    bottomLimit: 640,
    title: 150, kind: 100, sub: 52, subMaxW: 860, eyebrow: 22, headline: 84, support: 50,
    top: 96,
    portraitZone: { x: 1060, y: 120, w: 760, h: 820 },
  },
};
const isPortrait = (cv) => cv.w < cv.h;
// Lip-sync scenes draw a larger headshot (the talking clip fills it, so a small circle is hard to watch). The circle is centred on the same line,
// so its top edge rises by half the growth; the text above stops that much higher, and the text sizes itself to fit as usual.
const HEADSHOT_GROWTH = 1.4;
function withBigHeadshot(cv) {
  const hs = Math.round(cv.hs * HEADSHOT_GROWTH);
  return { ...cv, hs, bottomLimit: cv.bottomLimit - Math.round((hs - cv.hs) / 2) };
}
// Presenter frame (Nov 29, 2026, Sam): the opening and closing cards of a Reel whose subscriber has an approved seated-at-desk pose show that pose in a larger
// rounded frame instead of the small circular badge. 9:16: the frame sits where the big circle sat (same height, so the text above keeps exactly its old limit) with
// the name beside it. 16:9: the frame sits in the right column and the name under it; the text keeps the left column (narrower, taller). The lip-sync clip is
// placed over this same frame (shape "rect"), so the still and the clip are the same picture.
function withPresenter(cv) {
  if (isPortrait(cv)) {
    const big = withBigHeadshot(cv), h = big.hs, w = Math.round(h * 1.5);
    return { ...big, presenter: { x: cv.marginX, y: Math.round(cv.lockupCy - h / 2), w, h, rx: 30, nameX: cv.marginX + w + 40 + 26, nameCy: cv.lockupCy, nameMaxW: cv.maxW - w - 40 - 26 } };
  }
  const w = 720, h = 480, x = 1060, y = 150;
  return { ...cv, maxW: 880, subMaxW: 780, bottomLimit: 700, hs: h, lockupCy: y + h + 92, presenter: { x, y, w, h, rx: 30, nameX: x + 26, nameCy: y + h + 70, nameMaxW: w - 40 } };
}
/** The frame, the picture in it, and the name block beside or under it. Returns { svg, headshot, lockRegion }. */
async function presenterParts(cv, pal, buf, agent, bare) {
  const g = cv.presenter;
  // The picture is cropped exactly as the lip-sync overlay crops its clip (fill the frame, centred sideways, 15% down from the top), so the still and the talking
  // clip show the same part of the pose and nothing jumps when the clip starts.
  const rot = await sharp(buf).rotate().toBuffer(), meta = await sharp(rot).metadata();
  const k = Math.max(g.w / meta.width, g.h / meta.height), sw = Math.max(g.w, Math.round(meta.width * k)), sh = Math.max(g.h, Math.round(meta.height * k));
  const img = await sharp(rot).resize(sw, sh).extract({ left: Math.round((sw - g.w) / 2), top: Math.round((sh - g.h) * 0.15), width: g.w, height: g.h }).png().toBuffer();
  const svg = `<clipPath id="pres"><rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="${g.rx}"/></clipPath>
  <image href="${dataUri(img)}" x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" clip-path="url(#pres)" preserveAspectRatio="xMidYMid slice"/>
  <rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="${g.rx}" fill="none" stroke="${pal.gold}" stroke-width="5"/>`;
  const name = agent && agent.name ? await lockup(cv, pal, agent, null, { cx: g.nameX, cy: g.nameCy, circle: false, bare, maxW: g.nameMaxW }) : "";
  const lockRegion = { x: g.nameX - 56, y: Math.round(g.nameCy - 80), w: g.nameMaxW + 80, h: 160 };
  return { svg: svg + "\n  " + name, headshot: { x: g.x, y: g.y, w: g.w, h: g.h, shape: "rect", rx: g.rx }, lockRegion };
}
/** A soft light (or dark) plate behind the text stack; the render turns it on only when the picture still leaves the words hard to read after the fades. */
const textPlate = (cv, pal, p, X, top, bottom) => {
  const a = pal.image && Number(p.textPlate) > 0 ? Math.min(0.9, Number(p.textPlate)) : 0;
  if (!a) return "";
  const w = Math.min(cv.w - 2 * 30, cv.maxW + 88);
  return `<rect x="${Math.max(30, X - 44)}" y="${Math.round(top - 36)}" width="${w}" height="${Math.round(bottom - top + 66)}" rx="32" fill="${pal.scrimC}" fill-opacity="${a.toFixed(3)}"/>`;
};
const CAPTION_BAND = { portrait: CANVAS.portrait.captionBand, landscape: CANVAS.landscape.captionBand };
const PORTRAIT_ZONE = { portrait: CANVAS.portrait.portraitZone, landscape: CANVAS.landscape.portraitZone };

// Typefaces. Default look: Playfair Display headlines + Montserrat labels. A subscriber whose Brand DNA names one of the
// bundled open-license families (brand-themes.js on Netlify) gets that family for everything; the choice travels through
// AsyncLocalStorage so concurrent renders for different subscribers cannot see each other's font.
const { AsyncLocalStorage } = require("async_hooks");
const BRAND_FONTS = ["Montserrat", "Lato", "Open Sans", "Playfair Display", "Bodoni Moda", "Roboto", "Barlow", "Manrope"];
const DEFAULT_FONTS = { display: "Playfair Display", body: "Montserrat" };
const fontCtx = new AsyncLocalStorage();
const D = () => (fontCtx.getStore() || DEFAULT_FONTS).display;
const B = () => (fontCtx.getStore() || DEFAULT_FONTS).body;
function fontsFor(brand, style) {
  if (style && style.ink) return DEFAULT_FONTS; // image-aware mode: the editorial pair, never the subscriber font
  const f = brand && BRAND_FONTS.includes(brand.font) ? brand.font : null;
  return f ? { display: f, body: f } : DEFAULT_FONTS;
}
// params.disclosure (the approved AI-image disclosure, from the manifest) rides along in the same per-render context, so noticeBar() can draw it
// in the bottom source bar of the opening and closing cards without every layout having to pass it through.
const withBrandFont = (fn) => (params, ...rest) => fontCtx.run({ ...fontsFor(params && params.brand, params && params.style), disclosure: (params && params.disclosure) || "" }, () => fn(params, ...rest));

const typo = (s) => String(s ?? "").replace(/'/g, "\u2019");
const esc = (s) => typo(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const hex = (v, fb) => (/^#[0-9a-fA-F]{6}$/.test(String(v || "")) ? v : fb);
// WCAG contrast. readableOn(color, bg) keeps the brand colour when it reads on `bg`; otherwise it moves it toward white (on a dark
// surface) or black (on a light one) just far enough to reach 4.5:1, so a navy brand never disappears into a navy card.
const rgbOf = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const relLum = (h) => { const [r, g, b] = rgbOf(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const x = relLum(a), y = relLum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const toHex = (c) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
function readableOn(color, bg, min = 4.5) {
  if (contrast(color, bg) >= min) return color;
  const target = relLum(bg) < 0.4 ? [255, 255, 255] : [0, 0, 0], base = rgbOf(color);
  for (let t = 0.1; t <= 1.0001; t += 0.05) {
    const c = toHex(base.map((v, i) => v + (target[i] - v) * t));
    if (contrast(c, bg) >= min) return c;
  }
  return toHex(target);
}
const lum = (h) => { const n = parseInt(h.slice(1), 16); return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255; };

// ---------- MetroList notice + period (code-built; never typed) ----------
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const parseDay = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || "")); return m ? { y: +m[1], m: +m[2] - 1, d: +m[3] } : null; };
const longDate = (p) => `${MONTHS[p.m]} ${p.d}, ${p.y}`;
const lastDayOf = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

// "Based on information from MetroList Services, Inc. for the period September 1, 2026 through September 30, 2026."
function metroListNotice(period) {
  const a = parseDay(period && period.start), b = parseDay(period && period.end);
  if (!a || !b) return null;
  return `Based on information from MetroList Services, Inc. for the period ${longDate(a)} through ${longDate(b)}.`;
}
// "September 2026" for a whole calendar month; otherwise "Aug 2 – Oct 26, 2026".
function periodLabel(period) {
  const a = parseDay(period && period.start), b = parseDay(period && period.end);
  if (!a || !b) return "";
  if (a.y === b.y && a.m === b.m && a.d === 1 && b.d === lastDayOf(b.y, b.m)) return `${MONTHS[a.m]} ${a.y}`;
  const s = (p) => `${MONTHS[p.m].slice(0, 3)} ${p.d}`;
  return a.y === b.y ? `${s(a)} – ${s(b)}, ${b.y}` : `${s(a)}, ${a.y} – ${s(b)}, ${b.y}`;
}

// The notice is required whenever the piece uses MetroList-derived figures. A missing or invalid period
// must stop the render, never ship a card without it. Web-only pieces pass noNotice: true on purpose.
function needNotice(p) {
  if (p.noNotice === true) return null;
  const n = p.noticeText || metroListNotice(p.period);
  if (!n) throw new Error("MetroList notice required: report period is missing or invalid (pass period {start,end} as YYYY-MM-DD, or noNotice:true for a web-only piece)");
  return n;
}

// ---------- text measuring (pango, same engine librsvg uses) ----------
const measureCache = new Map();
async function measure(text, { family, weight, size, spacing = 0 }) {
  const key = [text, family, weight, size, spacing].join("|");
  if (measureCache.has(key)) return measureCache.get(key);
  const markup = `<span font_family="${esc(family)}" font_weight="${weight}" font_features="lnum" letter_spacing="${Math.round(spacing * 1024)}" size="${Math.round(size * 1024)}">${esc(text)}</span>`;
  const { info } = await sharp({ text: { text: markup, rgba: true, dpi: 72 } }).png().toBuffer({ resolveWithObject: true });
  measureCache.set(key, info.width);
  return info.width;
}
// Greedy wrap into lines no wider than maxW, then narrowed so the lines are balanced
// (same line count, no dangling one-word last line).
async function greedy(words, maxW, font) {
  const lines = []; let cur = "";
  for (const w of words) {
    const t = cur ? `${cur} ${w}` : w;
    if (!cur || (await measure(t, font)) <= maxW) cur = t; else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}
async function wrap(text, maxW, font) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  let best = await greedy(words, maxW, font);
  if (best.length < 2) return best;
  for (let w = maxW - 20; w > maxW * 0.5; w -= 20) {
    const l = await greedy(words, w, font);
    if (l.length !== best.length) break;
    best = l;
  }
  return best;
}
// Largest size <= start that fits one line in maxW (never below min).
async function fitSize(text, maxW, start, min, font) {
  let size = start;
  while (size > min && (await measure(text, { ...font, size })) > maxW) size -= 2;
  return size;
}

async function usableImage(buf) {
  if (!buf) return null;
  try { await sharp(buf).metadata(); return buf; } catch { return null; }
}
// A studio headshot often carries its own flat border (a white or grey band along an edge). Cropped to a circle that border shows as straight lines and corners
// inside the badge (Nov 29, 2026), so each edge band is trimmed first, from the top-left and again from the bottom-right. A trim that would remove more than a
// third of either side is not a border, so the picture is left whole.
async function trimBorders(buf) {
  const keep = async (b) => {
    const m0 = await sharp(b).metadata();
    try {
      const out = await sharp(b).trim({ threshold: 22 }).toBuffer();
      const m1 = await sharp(out).metadata();
      return m1.width >= m0.width * 0.67 && m1.height >= m0.height * 0.67 ? out : b;
    } catch (e) { return b; }
  };
  let b = await sharp(buf).rotate().toBuffer();
  b = await keep(b);
  b = await sharp(b).rotate(180).toBuffer();
  b = await keep(b);
  return sharp(b).rotate(180).toBuffer();
}
async function circleHeadshot(buf, d) {
  let src = buf;
  try { src = await trimBorders(buf); } catch (e) { src = buf; }
  return sharp(src).resize(d, d, { fit: "cover", position: "attention" }).png().toBuffer();
}

// palette(brand, style)
//   style given  (Agent Marketing, image-aware): the card's ink, accent and scrim come from the picture behind the words; the brand's
//                colours and font are not used. `panel` is the neutral dark used for solid surfaces (notice bar, dark data card).
//   no style     (legacy): the subscriber's Brand DNA colours drive everything, as before.
// scrimC / so(): the colour and opacity of the soft fades cards lay behind text; so(0.5) is the old fixed 0.5 white fade scaled by the
// amount the picture needs (0 = none).
function palette(brand = {}, style = null) {
  if (style && style.ink) {
    const panel = "#1D2023", dark = lum(style.ink) < 0.5;
    const k = Number.isFinite(style.scrim) ? Math.max(0, style.scrim) : 1;
    return { gold: hex(style.accent, "#B08D3F"), ink: hex(style.ink, panel), panel, ring: hex(style.accent, "#B08D3F"), scrimC: dark ? "#fff" : "#000", so: (v) => Math.min(0.92, v * k).toFixed(3), image: true };
  }
  const gold = hex(brand.primary, "#B08D3F");
  const sec = hex(brand.secondary, "#1D2023");
  const ink = lum(sec) < 0.35 ? sec : "#1D2023";
  return { gold, ink, panel: ink, ring: hex(brand.border, gold), scrimC: "#fff", so: (v) => String(v), image: false };
}
// Text colour for a solid colour behind it: white or the neutral dark, whichever contrasts more.
const onColor = (bg) => (lum(hex(bg, "#B08D3F")) >= 0.5 ? "#1D2023" : "#FFFFFF");

const T = (x, y, text, { size, weight = 400, family = D(), fill, anchor = "start", spacing = 0, opacity = 1 }) =>
  `<text x="${x}" y="${Math.round(y)}" text-anchor="${anchor}" font-family="${family}" font-weight="${weight}" font-size="${size}"${spacing ? ` letter-spacing="${spacing}"` : ""} fill="${fill}"${opacity < 1 ? ` fill-opacity="${opacity}"` : ""}>${esc(text)}</text>`;
const dataUri = (b) => `data:image/png;base64,${b.toString("base64")}`;

// Shared pieces ---------------------------------------------------------------
// The bottom bar carries the source notice (MetroList notice or the web source line) and, when the picture behind the card is AI-generated, the
// AI-image disclosure on its own last line (Sam, Oct 29, 2026). With a disclosure the notice may shrink (never below 20 px) to make room; without
// one the bar is exactly what it was.
async function noticeBar(cv, pal, noticeText) {
  const n = cv.notice, top = cv.h - n.h;
  const dis = String((fontCtx.getStore() || {}).disclosure || "").trim();
  if (!noticeText && !dis) return { svg: "", top: cv.h };
  let disSize = Math.round(n.size * 0.74);
  while (dis && disSize > 14 && (await measure(dis, { family: B(), weight: 500, size: disSize })) > n.maxW) disSize -= 1;
  const disH = dis ? Math.round(disSize * 1.7) : 0;
  let size = n.size, lines = [], lh = 0, block = 0;
  if (noticeText) {
    const floor = dis ? 20 : n.size;
    for (;;) {
      lines = await wrap(noticeText, n.maxW, { family: B(), weight: 500, size });
      lh = Math.round(size * 1.38); block = lines.length * lh;
      if (block <= n.h - disH - 20 || size <= floor) break;
      size -= 1;
    }
    if (block > n.h - disH - 20) throw new Error(`The notice or source line is too long for its bar (${lines.length} lines); shorten it rather than clip it`);
  }
  const y0 = top + Math.round((n.h - disH - block) / 2) + Math.round(size * 1.02);
  const svg = `<rect x="0" y="${top}" width="${cv.w}" height="${n.h}" fill="${pal.panel}"/>
  <rect x="0" y="${top}" width="${cv.w}" height="3" fill="${pal.gold}"/>
  ${lines.map((l, i) => T(cv.w / 2, y0 + i * lh, l, { size, weight: 500, family: B(), fill: "#FFFFFF", anchor: "middle", opacity: 0.95 })).join("\n  ")}
  ${dis ? T(cv.w / 2, top + n.h - Math.round(disSize * 0.75), dis, { size: disSize, weight: 500, family: B(), fill: "#FFFFFF", anchor: "middle", opacity: 0.9 }) : ""}`;
  return { svg, top };
}

/**
 * The AI-image disclosure on a middle card (stat, comparison, statement): a soft dark fade and one centred line in the bottom edge, below the
 * card's own source footer and clear of the caption band. Drawn onto the finished card PNG after its layout has been checked.
 */
async function applyDisclosure(pngPath, canvas, text, params) {
  const cv = CANVAS[canvas] || CANVAS.portrait, portrait = isPortrait(cv);
  const dis = String(text || "").trim();
  if (!dis) return pngPath;
  return fontCtx.run({ ...fontsFor(params && params.brand, params && params.style), disclosure: "" }, async () => {
    let size = portrait ? 21 : 18;
    while (size > 14 && (await measure(dis, { family: B(), weight: 500, size })) > cv.w - 2 * cv.marginX) size -= 1;
    const fade = portrait ? 150 : 110, base = cv.h - (portrait ? 24 : 18);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  <defs><linearGradient id="dz" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.55"/></linearGradient></defs>
  <rect x="0" y="${cv.h - fade}" width="${cv.w}" height="${fade}" fill="url(#dz)"/>
  ${T(cv.w / 2, base, dis, { size, weight: 500, family: B(), fill: "#FFFFFF", anchor: "middle", opacity: 0.92 })}
</svg>`;
    const buf = await sharp(pngPath).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer();
    await sharp(buf).toFile(pngPath + ".tmp.png");
    fs.renameSync(pngPath + ".tmp.png", pngPath);
    return pngPath;
  });
}

/**
 * Where the article credit sits on a middle card, per canvas (Nov 12, 2026): in the bottom strip, above the AI-image disclosure line and well below the caption band.
 * Portrait takes up to two lines, landscape one. Baselines are measured up from the bottom edge so they never reach the disclosure's baseline.
 */
function creditGeometry(canvas) {
  const cv = CANVAS[canvas] || CANVAS.portrait, portrait = isPortrait(cv);
  return { cv, portrait, maxW: cv.w - 2 * cv.marginX, maxLines: portrait ? 2 : 1, startSize: portrait ? 21 : 19, lastBaseline: cv.h - (portrait ? 60 : 46), fade: portrait ? 150 : 110,
    band: { left: Math.round(cv.w * 0.1), top: cv.h - (portrait ? 108 : 74), width: Math.round(cv.w * 0.8), height: portrait ? 62 : 40 } };
}
/**
 * The article's source credit on a middle card: one or two centred lines, drawn onto the finished card PNG after its layout has been checked (like the AI
 * disclosure). It is never narrated and never part of the captions. withFade: false when the disclosure's own fade is already on the card.
 * Throws (rather than clipping) if the credit cannot fit its lines at 15 px or more.
 */
async function applySourceCredit(pngPath, canvas, text, params, { withFade = true } = {}) {
  const credit = String(text || "").trim();
  if (!credit) return null;
  const g = creditGeometry(canvas), cv = g.cv;
  return fontCtx.run({ ...fontsFor(params && params.brand, params && params.style), disclosure: "" }, async () => {
    let size = g.startSize, lines;
    for (;; size--) {
      lines = await wrap(credit, g.maxW, { family: B(), weight: 500, size });
      if (lines.length <= g.maxLines || size <= 15) break;
    }
    if (lines.length > g.maxLines) throw new Error(`The article credit is too long for its line (${lines.length} lines); shorten it rather than clip it`);
    const lh = Math.round(size * 1.3), first = g.lastBaseline - (lines.length - 1) * lh;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  <defs><linearGradient id="cz" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.55"/></linearGradient></defs>
  ${withFade ? `<rect x="0" y="${cv.h - g.fade}" width="${cv.w}" height="${g.fade}" fill="url(#cz)"/>` : ""}
  ${lines.map((l, i) => T(cv.w / 2, first + i * lh, l, { size, weight: 500, family: B(), fill: "#FFFFFF", anchor: "middle", opacity: 0.92 })).join("\n  ")}
</svg>`;
    const buf = await sharp(pngPath).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer();
    await sharp(buf).toFile(pngPath + ".tmp.png");
    fs.renameSync(pngPath + ".tmp.png", pngPath);
    return { size, lines, band: g.band };
  });
}

async function lockup(cv, pal, agent, hsBuf, { cx, cy, align = "left", circle = true, bare = false, maxW, logo }) {
  const name = agent.name || "";
  const brokerage = String(agent.brokerage || "").toUpperCase();
  const r = cv.hs / 2;
  const textMaxW = maxW || (align === "right" ? 560 : cv.maxW - (circle ? cv.hs + 40 : 0));
  const nameSize = await fitSize(name, textMaxW, isPortrait(cv) ? 64 : 52, 34, { family: D(), weight: 600 });
  const brkSize = isPortrait(cv) ? 24 : 20, brkSpacing = 5;
  const brkFont = { family: B(), weight: 500, size: brkSize, spacing: brkSpacing };
  const brkLines = brokerage ? (await wrap(brokerage, textMaxW, brkFont)).slice(0, 2) : [];
  const nameW = await measure(name, { family: D(), weight: 600, size: nameSize });
  let brkW = 0;
  for (const l of brkLines) brkW = Math.max(brkW, await measure(l, brkFont));
  const textW = Math.max(nameW, brkW);
  let out = "", x;
  if (circle && hsBuf) {
    const hx = cx, hy = cy - r;
    out += `<clipPath id="hs"><circle cx="${hx + r}" cy="${cy}" r="${r}"/></clipPath>
  <image href="${dataUri(hsBuf)}" x="${hx}" y="${hy}" width="${cv.hs}" height="${cv.hs}" clip-path="url(#hs)" preserveAspectRatio="xMidYMid slice"/>
  <circle cx="${hx + r}" cy="${cy}" r="${r}" fill="none" stroke="${pal.gold}" stroke-width="5"/>`;
    x = hx + cv.hs + 40;
  } else x = align === "right" ? cx - textW - 30 : cx;
  const brkLH = brkSize + 14;
  const barH = nameSize + (brkLines.length ? 22 + brkLines.length * brkLH : 0) + 8, barTop = cy - barH / 2;
  out += `<rect x="${x - 26}" y="${Math.round(barTop)}" width="4" height="${Math.round(barH)}" fill="${pal.gold}"/>`;
  if (bare) return out;   // the same card without the lockup's words, drawn only to measure what is behind them
  out += T(x, barTop + nameSize * 0.86, name, { size: nameSize, weight: 600, fill: "#FFFFFF" });
  brkLines.forEach((l, i) => { out += T(x, barTop + nameSize + brkSize + 22 + i * brkLH, l, { size: brkSize, weight: 500, family: B(), fill: "#FFFFFF", spacing: brkSpacing, opacity: 0.95 }); });
  // The subscriber's logo, to the right of the name block in the same row (only beside the headshot lockup; see agentMarketingLogo.js).
  if (logo && logo.buf && circle && hsBuf && align === "left") {
    const lp = await logoPlate(logo.buf, { x0: x + textW + 48, x1: logo.x1, cy, maxH: Math.round(cv.hs * 0.6) });
    out += lp.svg;
    if (lp.warning && logo.warnings) logo.warnings.push(lp.warning);
  }
  return out;
}


// A soft dark plate behind the agent lockup (Nov 28, 2026). The lockup is white; on a mid-tone picture the light fade the card lays behind its dark words also washes out the
// lockup, so the render adds this plate when it measures the lockup under 4.5:1 against the picture. No hard edges: it is an ellipse that fades to nothing.
const lockPlate = (cv, pal, p, cy, cx) => {
  const a = pal.image && Number(p.lockScrim) > 0 ? Math.min(0.8, Number(p.lockScrim)) : 0;
  if (!a) return "";
  const rx = Math.round(cv.maxW * 0.62), ry = Math.round(cv.hs * 1.25), ex = Math.round(cx + rx * 0.5);
  return `<defs><radialGradient id="lkp" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#000" stop-opacity="${a.toFixed(3)}"/><stop offset="0.45" stop-color="#000" stop-opacity="${(a * 0.8).toFixed(3)}"/><stop offset="0.75" stop-color="#000" stop-opacity="${(a * 0.3).toFixed(3)}"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient></defs>
  <ellipse cx="${ex}" cy="${Math.round(cy)}" rx="${rx}" ry="${ry}" fill="url(#lkp)"/>`;
};

const scrims = (cv, lockTop, which, pal) => `<defs>
    <linearGradient id="lt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
    <linearGradient id="lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.6"/></linearGradient>
    <linearGradient id="ll" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
  </defs>
  ${isPortrait(cv) || which === "top" ? `<rect x="0" y="0" width="${cv.w}" height="${Math.round(cv.h * 0.58)}" fill="url(#lt)"/>` : `<rect x="0" y="0" width="${Math.round(cv.w * 0.62)}" height="${cv.h}" fill="url(#ll)"/>`}
  <rect x="0" y="${lockTop - 160}" width="${cv.w}" height="${cv.h - lockTop + 160}" fill="url(#lb)"/>`;

// Opening ---------------------------------------------------------------------
async function openingSvg(p, cv) {
  const presBuf = p.presenter && (await usableImage(p.presenterBuf));
  if (presBuf) cv = withPresenter(cv); else if (p.bigHeadshot) cv = withBigHeadshot(cv);
  const pal = palette(p.brand, p.style);
  const agent = p.agent || {};
  const hs = !presBuf && (await usableImage(p.headshotBuf)) ? await circleHeadshot(p.headshotBuf, cv.hs) : null;
  const notice = needNotice(p);
  const nb = await noticeBar(cv, pal, notice);
  const X = cv.marginX;
  const market = p.market || "", kind = p.kind || "Market Update", sub = p.headline || "";
  // A label that only repeats the title ("MY PROVEN PROCESS" under "My Proven Process") adds nothing and costs a line.
  const sameAsTitle = p.eyebrow && String(p.eyebrow).trim().toLowerCase() === String(market).trim().toLowerCase();
  const eyebrow = [sameAsTitle ? "" : p.eyebrow, periodLabel(p.period)].filter(Boolean).join("  ·  ").toUpperCase();

  // Fit the whole text stack above cv.bottomLimit by shrinking a scale factor.
  let scale = 1, layout;
  for (; scale >= (p.noShrink ? 0.999 : 0.62); scale -= 0.04) {
    // One line if it fits at >= 62% of the full size, otherwise up to two balanced lines at a smaller size.
    let ts = Math.round(cv.title * scale), marketLines = [market];
    if ((await measure(market, { family: D(), weight: 800, size: ts })) > cv.maxW) {
      ts = await fitSize(market, cv.maxW, ts, Math.round(cv.title * 0.62), { family: D(), weight: 800 });
      if ((await measure(market, { family: D(), weight: 800, size: ts })) > cv.maxW) {
        ts = Math.round(cv.title * 0.7 * scale);
        marketLines = await wrap(market, cv.maxW, { family: D(), weight: 800, size: ts });
        while (marketLines.length > 2 && ts > 56) { ts -= 4; marketLines = await wrap(market, cv.maxW, { family: D(), weight: 800, size: ts }); }
      }
    }
    const ks = await fitSize(kind, cv.maxW, Math.min(Math.round(cv.kind * scale), Math.round(ts * 0.68)), 40, { family: D(), weight: 600 });
    const ss = Math.round(cv.sub * scale);
    const subLines = await wrap(sub, cv.subMaxW, { family: D(), weight: 500, size: ss });
    const es = Math.round(cv.eyebrow * scale);
    const eyeLines = eyebrow ? await wrap(eyebrow, cv.maxW, { family: B(), weight: 500, size: es, spacing: 5 }) : [];
    let y = cv.top + 4;
    const rule1 = y; y += 40;
    const titleBase = y + ts * 0.8; y = titleBase + (marketLines.length - 1) * ts * 1.04 + Math.round(ts * 0.3);   // clear of the title's descenders, wrapped or not
    const kindBase = y + ks * 0.82; y = kindBase + 34;
    const rule2 = y; y += 52;
    const subBase = y + ss * 0.8; y += subLines.length * ss * 1.14 + 18;
    const eyeBase = y + es; y = eyeBase + (Math.max(1, eyeLines.length) - 1) * es * 1.5 + 30;
    const rule3 = y; y += 6;
    layout = { fontLines: [...marketLines.map((t) => ({ t, size: ts, family: D(), weight: 800, maxW: cv.maxW })), { t: kind, size: ks, family: D(), weight: 600, maxW: cv.maxW }, ...subLines.map((t) => ({ t, size: ss, family: D(), weight: 500, maxW: cv.subMaxW }))], eyeLines, rule1, ts, marketLines, titleBase, ks, kindBase, rule2, ss, subLines, subBase, es, eyeBase, rule3, bottom: y };
    if (y <= cv.bottomLimit) break;
  }
  const L = layout;
  const logoWarnings = [];
  const lockTop = nb.top - (isPortrait(cv) ? 0 : 0);
  const lockCy = cv.lockupCy;
  const pres = presBuf ? await presenterParts(cv, pal, presBuf, agent, !!p.bareLockup) : null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  ${scrims(cv, lockCy - cv.hs / 2 - 20, "both", pal)}
  ${textPlate(cv, pal, p, X, L.rule1, L.bottom)}
  <rect x="${X}" y="${L.rule1}" width="145" height="4" fill="${pal.gold}"/>
  ${L.marketLines.map((l, i) => T(X - 4, L.titleBase + i * L.ts * 1.04, l, { size: L.ts, weight: 800, fill: pal.ink })).join("\n  ")}
  ${T(X - 2, L.kindBase, kind, { size: L.ks, weight: 600, fill: pal.gold })}
  <rect x="${X}" y="${L.rule2}" width="110" height="3" fill="${pal.ink}"/>
  ${L.subLines.map((l, i) => T(X, L.subBase + i * L.ss * 1.14, l, { size: L.ss, weight: 500, fill: pal.ink })).join("\n  ")}
  ${L.eyeLines.map((l, i) => T(X, L.eyeBase + i * L.es * 1.5, l, { size: L.es, weight: 500, family: B(), fill: pal.ink, spacing: 5 })).join("\n  ")}
  <rect x="${X}" y="${L.rule3}" width="90" height="3" fill="${pal.gold}"/>
  ${pres ? pres.svg : agent.name ? lockPlate(cv, pal, p, lockCy, X) : ""}
  ${pres ? "" : agent.name ? await lockup(cv, pal, agent, hs, { cx: X, cy: lockCy, circle: true, bare: !!p.bareLockup, logo: { buf: p.logoBuf, x1: cv.w - X, warnings: logoWarnings } }) : ""}
  ${nb.svg}
</svg>`;
  const warned = [...(notice ? [] : ["no MetroList notice (noNotice was set)"]), ...logoWarnings.map((w) => "logo: " + w)];
  if (pres) return { svg, warnings: notice ? [] : ["no MetroList notice (noNotice was set)"], textBottom: L.bottom, limit: cv.bottomLimit, fits: L.bottom <= cv.bottomLimit, fontLines: L.fontLines, headLines: L.headLines, scale, labelGap: Math.round((L.kindBase - L.ks * 0.72) - (L.titleBase + (L.marketLines.length - 1) * L.ts * 1.04)), descender: Math.round(L.ts * 0.24), headshot: pres.headshot, lockRegion: pres.lockRegion, stackRight: X + cv.maxW + 44 };
  return { svg, warnings: warned, textBottom: L.bottom, limit: cv.bottomLimit, fits: L.bottom <= cv.bottomLimit, fontLines: L.fontLines, headLines: L.headLines, scale, labelGap: Math.round((L.kindBase - L.ks * 0.72) - (L.titleBase + (L.marketLines.length - 1) * L.ts * 1.04)), descender: Math.round(L.ts * 0.24), headshot: hs && agent.name ? { x: X, y: lockCy - cv.hs / 2, w: cv.hs, h: cv.hs, shape: "circle" } : null };
}

// Closing ---------------------------------------------------------------------
async function closingSvg(p, cv) {
  const variant = p.variant === "portrait" ? "portrait" : "headshot";
  const presBuf = variant === "headshot" && p.presenter && (await usableImage(p.presenterBuf));
  if (presBuf) cv = withPresenter(cv); else if (p.bigHeadshot) cv = withBigHeadshot(cv);
  const pal = palette(p.brand, p.style);
  const agent = p.agent || {};
  const hs = !presBuf && variant === "headshot" && (await usableImage(p.headshotBuf)) ? await circleHeadshot(p.headshotBuf, cv.hs) : null;
  const notice = needNotice(p);
  const nb = await noticeBar(cv, pal, notice);
  const X = cv.marginX;
  const dark = p.headline && p.headline[0] ? p.headline[0] : "", accent = p.headline && p.headline[1] ? p.headline[1] : "";
  const support = p.support || "", tagline = String(p.tagline || "").toUpperCase();

  let scale = 1, layout;
  for (; scale >= (p.noShrink ? 0.999 : 0.62); scale -= 0.04) {
    const hsz = Math.round(cv.headline * scale);
    const dl = await wrap(dark, cv.maxW, { family: D(), weight: 800, size: hsz });
    const al = await wrap(accent, cv.maxW, { family: D(), weight: 800, size: hsz });
    const ss = Math.round(cv.support * scale), es = Math.round(cv.eyebrow * scale);
    const sl = await wrap(support, cv.subMaxW, { family: D(), weight: 500, size: ss });
    const tagLines = tagline ? await wrap(tagline, cv.maxW, { family: B(), weight: 500, size: es, spacing: 5 }) : [];
    let y = cv.top + 4;
    const rule1 = y; y += 34;
    const hBase = y + hsz * 0.82; y = hBase + (dl.length + al.length - 1) * hsz * 1.14 + 30;
    const rule2 = y; y += 48;
    const sBase = y + ss * 0.8; y += sl.length * ss * 1.14 + 18;
    const eBase = tagline ? y + es : 0; if (tagline) y = eBase + (tagLines.length - 1) * es * 1.5 + 30;
    const rule3 = y; y += 6;
    layout = { fontLines: [...dl, ...al].map((t) => ({ t, size: hsz, family: D(), weight: 800, maxW: cv.maxW })).concat(sl.map((t) => ({ t, size: ss, family: D(), weight: 500, maxW: cv.subMaxW }))), headLines: dl.length + al.length, tagLines, rule1, hsz, dl, al, hBase, rule2, ss, sl, sBase, es, eBase, rule3, bottom: y };
    if (y <= cv.bottomLimit) break;
  }
  const L = layout;
  const headSvg = [...L.dl.map((l) => ({ l, c: pal.ink })), ...L.al.map((l) => ({ l, c: pal.gold }))]
    .map((r, i) => T(X - 4, L.hBase + i * L.hsz * 1.14, r.l, { size: L.hsz, weight: 800, fill: r.c })).join("\n  ");
  // Lockup: headshot variant sits bottom-left like the opening; portrait variant leaves the portrait zone clear
  // and puts the name block bottom-right.
  let lock = "";
  const logoWarnings = [];
  const pres = presBuf ? await presenterParts(cv, pal, presBuf, agent, !!p.bareLockup) : null;
  if (pres) lock = pres.svg;
  else if (agent.name) {
    // 9:16: portrait zone is bottom-left, so the name block goes bottom-right. 16:9: portrait zone is the
    // right half, so the name block stays bottom-left (no circle).
    if (variant !== "portrait") lock = await lockup(cv, pal, agent, hs, { cx: X, cy: cv.lockupCy, circle: true, bare: !!p.bareLockup, logo: { buf: p.logoBuf, x1: cv.w - X, warnings: logoWarnings } });
    else if (isPortrait(cv)) lock = await lockup(cv, pal, agent, null, { cx: cv.w - cv.marginX, cy: 1480, align: "right", circle: false });
    else lock = await lockup(cv, pal, agent, null, { cx: X + 26, cy: cv.lockupCy, circle: false });
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  ${scrims(cv, cv.lockupCy - cv.hs / 2 - 20, "both", pal)}
  ${agent.name && variant !== "portrait" && !pres ? lockPlate(cv, pal, p, cv.lockupCy, X) : ""}
  ${textPlate(cv, pal, p, X, L.rule1, L.bottom)}
  <rect x="${X}" y="${L.rule1}" width="145" height="4" fill="${pal.gold}"/>
  ${headSvg}
  <rect x="${X}" y="${L.rule2}" width="110" height="3" fill="${pal.gold}"/>
  ${L.sl.map((l, i) => T(X, L.sBase + i * L.ss * 1.14, l, { size: L.ss, weight: 500, fill: pal.ink })).join("\n  ")}
  ${L.tagLines.map((l, i) => T(X, L.eBase + i * L.es * 1.5, l, { size: L.es, weight: 500, family: B(), fill: pal.ink, spacing: 5 })).join("\n  ")}
  <rect x="${X}" y="${L.rule3}" width="90" height="3" fill="${pal.gold}"/>
  ${lock}
  ${nb.svg}
</svg>`;
  return { svg, warnings: [...(notice ? [] : ["no MetroList notice (noNotice was set)"]), ...logoWarnings.map((w) => "logo: " + w)], textBottom: L.bottom, limit: cv.bottomLimit, fits: L.bottom <= cv.bottomLimit, fontLines: L.fontLines, headLines: L.headLines, lockRegion: pres ? pres.lockRegion : undefined, headshot: pres ? pres.headshot : hs && agent.name && variant !== "portrait" ? { x: X, y: cv.lockupCy - cv.hs / 2, w: cv.hs, h: cv.hs, shape: "circle" } : null };
}

// Playfair's default figures are old-style (a "4" drops below the line). librsvg can't switch the font
// feature on from SVG, so big figures are drawn through pango markup (font_features="lnum") into a
// trimmed PNG and embedded. Returns the ink-only image plus its size; its bottom edge is the baseline.
async function liningFigure(text, size, color, weight = 800) {
  const parts = Array.isArray(text) ? text : [{ t: text }];
  const spans = parts.map((q) => `<span font_family="${D()}" font_weight="${weight}" font_features="lnum" foreground="${color}" size="${Math.round(size * (q.s || 1) * 1024)}">${esc(q.t)}</span>`).join("");
  const { data, info } = await sharp({ text: { text: spans, rgba: true, dpi: 72 } }).trim().png().toBuffer({ resolveWithObject: true });
  return { buf: data, w: info.width, h: info.height };
}

// Big-stat card ---------------------------------------------------------------
// Middle scene: lead-in line, one huge figure, trailing line, optional icon, and a short code-built
// source line ("METROLIST · SEPTEMBER 2026") at the bottom. Subtle branding: palette and type only
// (no headshot, no notice bar; the full notice lives on the opening and closing cards).
// params: { lead, value, unit?, prefix? ("$"), trail?, icon?: "calendar"|"none", sourceLabel?, period, brand }
// value MUST come from the verified data, never typed by the planner; lead/trail are script text.
function calendarIcon(cx, cy, r, pal) {
  const a = r * 0.46; // half-size of the calendar glyph
  return `<circle cx="${cx}" cy="${cy}" r="${r * 0.78}" fill="#F0E9D8"/>
  <path d="M ${cx - r * 0.1} ${cy - r * 1.08} A ${r * 1.1} ${r * 1.1} 0 1 1 ${cx + r * 0.95} ${cy + r * 0.55}" fill="none" stroke="${pal.gold}" stroke-width="${Math.max(6, r * 0.1)}" stroke-linecap="round"/>
  <g fill="none" stroke="${pal.gold}" stroke-width="${Math.max(4, r * 0.07)}" stroke-linejoin="round" stroke-linecap="round">
    <rect x="${cx - a}" y="${cy - a * 0.8}" width="${a * 2}" height="${a * 1.7}" rx="${a * 0.18}"/>
    <path d="M ${cx - a} ${cy - a * 0.2} H ${cx + a} M ${cx - a * 0.5} ${cy - a * 1.15} V ${cy - a * 0.55} M ${cx + a * 0.5} ${cy - a * 1.15} V ${cy - a * 0.55}"/>
  </g>
  <g fill="${pal.gold}">${[-0.55, 0, 0.55].flatMap((dx) => [0.25, 0.7].map((dy) => `<circle cx="${cx + a * dx}" cy="${cy + a * dy}" r="${Math.max(3, r * 0.05)}"/>`)).join("")}</g>`;
}

// How a verified value reads on the big-number card: "482000" -> "$482,000" (prefix "$"), "99" + "%" -> "99%" (no gap), "45" + "days" -> "45 DAYS".
function statText(p) {
  let v = String(p.value == null ? "" : p.value).trim();
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(v);
  if (m) v = m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (m[3] || "");
  const unit = p.unit ? String(p.unit).trim() : "";
  const pre = p.prefix ? String(p.prefix).trim() : "";
  return (pre + v + (unit === "%" ? "%" : unit ? ` ${unit}` : "")).toUpperCase();
}

async function statSvg(p, cv) {
  const pal = palette(p.brand, p.style);
  const portrait = isPortrait(cv);
  const X = cv.marginX;
  const text = statText(p);
  const label = (p.sourceLabel || "MetroList") + (periodLabel(p.period) ? `  ·  ${periodLabel(p.period)}` : "");
  const colW = portrait ? cv.maxW : 1000;
  const dir = p.direction === "down" || p.direction === "up" ? p.direction : null;
  const iconR = p.icon === "none" ? 0 : (portrait ? 70 : 64);
  let scale = 1, L;
  for (; scale >= 0.62; scale -= 0.04) {
    const ls = Math.round(cv.sub * scale);
    const leadLines = await wrap(p.lead || "", colW, { family: D(), weight: 500, size: ls });
    const arrowRoom = dir ? Math.round(Math.round((portrait ? 270 : 250) * scale) * 0.4) + 26 : 0;
    const vs = await fitSize(text, colW - arrowRoom, Math.round((portrait ? 270 : 250) * scale), 90, { family: D(), weight: 800 });
    const trailMax = iconR ? colW - iconR * 2 - 50 : colW;
    const trailLines = await wrap(p.trail || "", trailMax, { family: D(), weight: 500, size: ls });
    let y = cv.top + 4;
    const rule1 = y; y += 44;
    const leadBase = y + ls * 0.8; y += leadLines.length * ls * 1.14 + 10;
    const valBase = y + vs * 0.82; y = valBase + 40;
    const trailBase = y + ls * 0.8; y += trailLines.length * ls * 1.14 + 14;
    const rule2 = y; y += 6;
    L = { ls, leadLines, vs, trailLines, rule1, leadBase, valBase, trailBase, rule2, bottom: y, trailTop: trailBase - ls * 0.8 };
    if (y <= cv.bottomLimit + (portrait ? 250 : 120)) break;
  }
  const iconCx = portrait ? cv.w - cv.marginX - iconR - 10 : X + colW + iconR + 70;
  const iconCy = portrait ? L.trailTop + (L.trailLines.length * L.ls * 1.14) / 2 : L.valBase - L.vs * 0.36;
  const footY = portrait ? cv.h - 64 : cv.h - 46;
  const fig = await liningFigure(text, L.vs, pal.gold);
  let arrow = "";
  if (dir) {
    const aw = Math.round(fig.h * 0.62), ah = Math.round(fig.h * 0.9);
    const ax = X - 2 + fig.w + 26, ay = Math.round(L.valBase - fig.h + (fig.h - ah) / 2);
    const sw = Math.round(aw * 0.36), cx = ax + aw / 2, hh = Math.round(ah * 0.5);
    const d = dir === "down"
      ? `M${cx - sw / 2} ${ay} H${cx + sw / 2} V${ay + ah - hh} H${ax + aw} L${cx} ${ay + ah} L${ax} ${ay + ah - hh} H${cx - sw / 2} Z`
      : `M${cx - sw / 2} ${ay + ah} H${cx + sw / 2} V${ay + hh} H${ax + aw} L${cx} ${ay} L${ax} ${ay + hh} H${cx - sw / 2} Z`;
    arrow = `<path d="${d}" fill="${pal.gold}"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  <defs>
    <linearGradient id="lt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
    <linearGradient id="ll" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
    <linearGradient id="lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.45"/></linearGradient>
  </defs>
  ${portrait ? `<rect x="0" y="0" width="${cv.w}" height="${Math.round(cv.h * 0.6)}" fill="url(#lt)"/>` : `<rect x="0" y="0" width="${Math.round(cv.w * 0.66)}" height="${cv.h}" fill="url(#ll)"/>`}
  <rect x="0" y="${cv.h - 260}" width="${cv.w}" height="260" fill="url(#lb)"/>
  <rect x="${X}" y="${L.rule1}" width="145" height="4" fill="${pal.gold}"/>
  ${L.leadLines.map((l, i) => T(X, L.leadBase + i * L.ls * 1.14, l, { size: L.ls, weight: 500, fill: pal.ink })).join("\n  ")}
  <image href="${dataUri(fig.buf)}" x="${X - 2}" y="${Math.round(L.valBase - fig.h)}" width="${fig.w}" height="${fig.h}"/>
  ${arrow}
  ${L.trailLines.map((l, i) => T(X, L.trailBase + i * L.ls * 1.14, l, { size: L.ls, weight: 500, fill: pal.ink })).join("\n  ")}
  ${iconR ? calendarIcon(iconCx, iconCy, iconR, pal) : ""}
  <rect x="${X}" y="${L.rule2}" width="145" height="3" fill="${pal.gold}"/>
  ${p.hideFooter ? "" : T(X, footY, label.toUpperCase(), { size: portrait ? 24 : 20, weight: 500, family: B(), fill: "#FFFFFF", spacing: 5, opacity: 0.95 })}
</svg>`;
  return { svg, warnings: [], textBottom: L.bottom, limit: cv.bottomLimit + (portrait ? 250 : 120), fits: L.bottom <= cv.bottomLimit + (portrait ? 250 : 120) };
}
async function renderStatCard(params, outPng, canvas = "portrait") {
  const cv = CANVAS[canvas] || CANVAS.portrait;
  if (!params.value) throw new Error("renderStatCard: value is required (it must come from the verified data)");
  const r = await statSvg(params, cv);
  await sharp(Buffer.from(r.svg)).png().toFile(outPng);
  return { png: outPng, warnings: r.warnings, fits: r.fits, textBottom: r.textBottom, limit: r.limit };
}

// Comparison card -------------------------------------------------------------
// Two cards side by side: LEFT = a percentage (bar drawn from the number), RIGHT = "N of M" (M dots drawn,
// N highlighted). The pictures and the figures come from the same numbers, so they cannot disagree.
// params: { market, kind?, left:{ lead, percent, caption, icon? "sold" }, right:{ lead, highlighted, total, caption, icon? "reduced" },
//           period, brand }
function houseIcon(cx, cy, s, color, pal, badge) {
  const sw = Math.max(4, s * 0.075);
  let out = `<g fill="none" stroke="${color}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round">
    <path d="M ${cx - s * 0.95} ${cy + s * 0.05} L ${cx} ${cy - s * 0.85} L ${cx + s * 0.95} ${cy + s * 0.05}"/>
    <path d="M ${cx - s * 0.7} ${cy - s * 0.12} V ${cy + s * 0.85} H ${cx + s * 0.7} V ${cy - s * 0.12}"/></g>`;
  if (badge === "sold") {
    out += `<rect x="${cx - s * 0.62}" y="${cy + s * 0.5}" width="${s * 1.24}" height="${s * 0.5}" rx="${s * 0.08}" fill="${pal.gold}"/>
    <text x="${cx}" y="${cy + s * 0.5 + s * 0.35}" text-anchor="middle" font-family="${B()}" font-weight="700" font-size="${s * 0.3}" letter-spacing="${s * 0.03}" fill="#FFFFFF">SOLD</text>`;
  } else if (badge === "reduced") {
    const bx = cx + s * 0.78, by = cy + s * 0.7, r = s * 0.42;
    out += `<circle cx="${bx}" cy="${by}" r="${r}" fill="${pal.gold}"/>
    <path d="M ${bx} ${by - r * 0.5} V ${by + r * 0.45} M ${bx - r * 0.42} ${by + r * 0.05} L ${bx} ${by + r * 0.5} L ${bx + r * 0.42} ${by + r * 0.05}" fill="none" stroke="#FFFFFF" stroke-width="${Math.max(3, r * 0.2)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  return out;
}

async function compareSvg(p, cv) {
  const pal = palette(p.brand, p.style);
  const portrait = isPortrait(cv);
  const X = cv.marginX;
  const l = p.left || {}, r = p.right || {};
  const label = (p.sourceLabel || "MetroList") + (periodLabel(p.period) ? `  ·  ${periodLabel(p.period)}` : "");
  // figures derived from the numbers
  const pct = Number(l.percent);
  if (!(pct >= 0 && pct <= 200)) throw new Error("renderCompareCard: left.percent must be a number");
  const total = Number(r.total), hi = Number(r.highlighted);
  // The dot grid draws one dot per listing, so a bigger market (e.g. 56 active listings) shows the same share as a bar (see DOT_GRID_MAX).
  if (!Number.isInteger(total) || !Number.isInteger(hi) || total < 1 || total > 100000 || hi < 0 || hi > total) throw new Error("renderCompareCard: right.highlighted/total must be whole numbers with highlighted <= total");
  const leftParts = [{ t: `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%` }];
  const rightParts = [{ t: String(hi) }, { t: " of ", s: 0.55 }, { t: String(total) }];

  // geometry
  const gap = portrait ? 50 : 60, cardsX = portrait ? 60 : X;
  const cardW = Math.floor((cv.w - 2 * cardsX - gap) / 2);
  let cardTop = portrait ? 840 : 330;
  const cardH = portrait ? 740 : 520;
  const pad = portrait ? 34 : 40, innerW = cardW - 2 * pad;
  const titleMax = portrait ? cv.maxW : 1000;
  const ts = await fitSize(p.market || "", titleMax, portrait ? 150 : 96, 60, { family: D(), weight: 800 });
  const ks = await fitSize(p.kind || "Market Update", titleMax, Math.round(ts * 0.68), 40, { family: D(), weight: 600 });
  // Portrait: the cards follow the title block instead of sitting at a fixed low position, so the top of the frame is filled the
  // way the other scenes are and the picture shows below the cards.
  if (portrait) cardTop = Math.round(Math.max(520, Math.min(840, cv.top + 4 + 40 + ts * 0.8 + 10 + ks * 0.82 + ks * 0.35 + 90)));
  const cards = [{ d: l, x: cardsX, light: true }, { d: r, x: cardsX + cardW + gap, light: false }];
  let svg = "";
  for (const c of cards) {
    const ink = c.light ? pal.panel : "#FFFFFF", fill = c.light ? "#FBF8F1" : pal.panel;
    const cpal = { ...pal, gold: readableOn(pal.gold, fill, c.light ? 4.5 : 7) }; // brand colour, made readable on this card's own surface
    const leadS = portrait ? 42 : 40, capS = portrait ? 22 : 20;
    const leadLines = await wrap(c.d.lead || "", innerW, { family: D(), weight: 600, size: leadS });
    const capLines = await wrap(String(c.d.caption || "").toUpperCase(), innerW, { family: B(), weight: 600, size: capS, spacing: 4 });
    // Never drop script words silently: too-long text is an error so the planner can shorten and retry.
    if (leadLines.length > 3 || capLines.length > 4) throw new Error(`renderCompareCard: text too long for the card (lead ${leadLines.length} lines, caption ${capLines.length} lines; max 3 and 4)`);
    const vs = await fitSize(c.light ? leftParts[0].t : `${hi} of ${total}`, innerW, portrait ? 150 : 128, 70, { family: D(), weight: 800 });
    const fig = await liningFigure(c.light ? leftParts : rightParts, vs, cpal.gold);
    const figW = Math.min(fig.w, innerW);
    const cx = c.x + cardW / 2;
    let y = cardTop;
    svg += `<rect x="${c.x}" y="${cardTop}" width="${cardW}" height="${cardH}" rx="26" fill="${fill}" fill-opacity="0.96" stroke="${cpal.gold}" stroke-width="4"/>`;
    const iconS = portrait ? 52 : 40;
    svg += houseIcon(cx, cardTop + (portrait ? 112 : 84), iconS, ink, cpal, c.d.icon || (c.light ? "sold" : "reduced"));
    y = cardTop + (portrait ? 215 : 150);
    svg += `<rect x="${cx - 60}" y="${y}" width="120" height="3" fill="${cpal.gold}"/>`;
    y += portrait ? 34 : 24;
    leadLines.forEach((t, i) => { svg += T(cx, y + leadS * 0.85 + i * leadS * 1.15, t, { size: leadS, weight: 600, fill: ink, anchor: "middle" }); });
    y += leadLines.length * leadS * 1.15 + (portrait ? 22 : 18);
    svg += `<image href="${dataUri(fig.buf)}" x="${Math.round(cx - fig.w / 2)}" y="${Math.round(y)}" width="${fig.w}" height="${fig.h}"/>`;
    y += fig.h + (portrait ? 34 : 26);
    if (c.light) {
      // percentage bar: the filled share is the number itself (capped at the track)
      const bw = innerW - 20, bh = portrait ? 18 : 16, bx = cx - bw / 2;
      svg += `<rect x="${bx}" y="${y}" width="${bw}" height="${bh}" rx="${bh / 2}" fill="${pal.panel}" fill-opacity="0.14"/>
  <rect x="${bx}" y="${y}" width="${Math.max(bh, Math.round(bw * Math.min(pct, 100) / 100))}" height="${bh}" rx="${bh / 2}" fill="${cpal.gold}"/>`;
      y += bh + (portrait ? 30 : 24);
    } else if (total > (portrait ? DOT_GRID_MAX.portrait : DOT_GRID_MAX.landscape)) {
      // too many listings for one dot each: the highlighted share of the total as a bar, same look as the left card
      const bw = innerW - 20, bh = portrait ? 18 : 16, bx = cx - bw / 2, share = hi / total;
      svg += `<rect x="${bx}" y="${y}" width="${bw}" height="${bh}" rx="${bh / 2}" fill="#FFFFFF" fill-opacity="0.12" stroke="#FFFFFF" stroke-opacity="0.55" stroke-width="2"/>`;
      if (hi > 0) svg += `<rect x="${bx}" y="${y}" width="${Math.max(bh, Math.round(bw * share))}" height="${bh}" rx="${bh / 2}" fill="${cpal.gold}"/>`;
      y += bh + (portrait ? 30 : 24);
    } else {
      // dot grid: total dots, first `hi` highlighted; rows fill left to right
      const cols = total <= 14 ? 7 : Math.min(10, Math.ceil(total / 3)), rows = Math.ceil(total / cols);
      const dr = portrait ? 12 : 11, step = Math.min(portrait ? 40 : 38, Math.floor((innerW - 10) / cols));
      const gw = (cols - 1) * step, gx = cx - gw / 2;
      for (let i = 0; i < total; i++) {
        const dx = gx + (i % cols) * step, dy = y + dr + Math.floor(i / cols) * step;
        svg += i < hi
          ? `<circle cx="${dx}" cy="${dy}" r="${dr}" fill="${cpal.gold}"/>`
          : `<circle cx="${dx}" cy="${dy}" r="${dr - 1.5}" fill="#FFFFFF" fill-opacity="0.12" stroke="#FFFFFF" stroke-opacity="0.55" stroke-width="2"/>`;
      }
      y += rows * step + (portrait ? 14 : 10);
    }
    capLines.forEach((t, i) => { svg += T(cx, y + capS + i * capS * 1.5, t, { size: capS, weight: 600, family: B(), fill: ink, anchor: "middle", spacing: 4, opacity: 0.95 }); });
    c.bottom = y + capS + (capLines.length - 1) * capS * 1.5;
    c.fits = c.bottom <= cardTop + cardH - 18;
  }
  const footY = portrait ? cv.h - 64 : cv.h - 46;
  const body = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  <defs>
    <linearGradient id="lt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
    <linearGradient id="lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.45"/></linearGradient>
  </defs>
  <rect x="0" y="0" width="${cv.w}" height="${Math.round(cv.h * 0.5)}" fill="url(#lt)"/>
  <rect x="0" y="${cv.h - 260}" width="${cv.w}" height="260" fill="url(#lb)"/>
  <rect x="${X}" y="${cv.top + 4}" width="145" height="4" fill="${pal.gold}"/>
  ${T(X - 4, cv.top + 4 + 40 + ts * 0.8, p.market || "", { size: ts, weight: 800, fill: pal.ink })}
  ${T(X - 2, cv.top + 4 + 40 + ts * 0.8 + 10 + ks * 0.82, p.kind || "Market Update", { size: ks, weight: 600, fill: pal.gold })}
  ${svg}
  ${p.hideFooter ? "" : T(cv.w / 2, footY, label.toUpperCase(), { size: portrait ? 24 : 20, weight: 500, family: B(), fill: "#FFFFFF", spacing: 5, anchor: "middle", opacity: 0.95 })}
</svg>`;
  return { svg: body, warnings: [], fits: cards.every((c) => c.fits), textBottom: Math.max(...cards.map((c) => c.bottom)), limit: cardTop + cardH - 18 };
}
// One dot per listing only fits up to these totals (measured: 9:16 holds 30, 16:9 holds 14); a bigger market shows the same share as a bar.
const DOT_GRID_MAX = { portrait: 30, landscape: 14 };
async function renderCompareCard(params, outPng, canvas = "portrait") {
  const cv = CANVAS[canvas] || CANVAS.portrait;
  const r = await compareSvg(params, cv);
  await sharp(Buffer.from(r.svg)).png().toFile(outPng);
  return { png: outPng, warnings: r.warnings, fits: r.fits, textBottom: r.textBottom, limit: r.limit };
}

// Expert-takeaway card --------------------------------------------------------
// Editorial statement scene: two-tone headline, a statement, a supporting line, and 0-3 icon points
// ("Condition" / "Pricing" ...). All text is script or planner text and goes through the gate; no figures here.
// params: { headline:[dark, accent], statement, support?, points:[{ title, caption, icon }], period, brand }
// icon: "condition" | "pricing" | "timing" | "check"
function pointIcon(kind, cx, cy, r, pal) {
  const sw = Math.max(3.5, r * 0.07), g = `fill="none" stroke="${pal.gold}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"`;
  let glyph = "";
  if (kind === "condition") {
    const s = r * 0.5;
    glyph = `<path ${g} d="M ${cx - s * 1.05} ${cy + s * 0.1} L ${cx - s * 0.1} ${cy - s * 0.85} L ${cx + s * 0.85} ${cy + s * 0.1} M ${cx - s * 0.75} ${cy - s * 0.05} V ${cy + s * 0.95} H ${cx + s * 0.55} V ${cy - s * 0.05}"/>
    <path ${g} d="M ${cx + s * 0.8} ${cy - s * 1.05} v ${s * 0.5} M ${cx + s * 0.55} ${cy - s * 0.8} h ${s * 0.5}"/>`;
  } else if (kind === "pricing") {
    const s = r * 0.5;
    glyph = `<path ${g} d="M ${cx - s * 0.2} ${cy - s * 1.0} H ${cx + s * 0.95} V ${cy + s * 0.15} L ${cx - s * 0.1} ${cy + s * 1.0} L ${cx - s * 1.05} ${cy + s * 0.05} Z"/>
    <circle cx="${cx + s * 0.5}" cy="${cy - s * 0.5}" r="${s * 0.12}" fill="${pal.gold}"/>
    <text x="${cx - s * 0.1}" y="${cy + s * 0.32}" text-anchor="middle" font-family="${B()}" font-weight="700" font-size="${s * 0.9}" fill="${pal.gold}">$</text>`;
  } else if (kind === "timing") {
    const s = r * 0.52;
    glyph = `<circle cx="${cx}" cy="${cy}" r="${s}" ${g}/><path ${g} d="M ${cx} ${cy - s * 0.55} V ${cy} L ${cx + s * 0.4} ${cy + s * 0.25}"/>`;
  } else {
    const s = r * 0.5;
    glyph = `<path ${g} d="M ${cx - s * 0.8} ${cy} L ${cx - s * 0.2} ${cy + s * 0.65} L ${cx + s * 0.85} ${cy - s * 0.6}"/>`;
  }
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#F0E9D8"/>${glyph}`;
}

/** A five-point star as an SVG polygon (outer radius r). */
function starPolygon(cx, cy, r, fill) {
  const pts = [];
  for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r * 0.42 : r; pts.push(`${(cx + rr * Math.cos(a)).toFixed(1)},${(cy + rr * Math.sin(a)).toFixed(1)}`); }
  return `<polygon points="${pts.join(" ")}" fill="${fill}"/>`;
}
async function expertSvg(p, cv) {
  const pal = palette(p.brand, p.style);
  const portrait = isPortrait(cv);
  const X = cv.marginX;
  const pts = p.points || [];
  if (pts.length > 3) throw new Error("renderExpertCard: points must have 0 to 3 items");
  const dark = (p.headline && p.headline[0]) || "", accent = (p.headline && p.headline[1]) || "";
  const label = (p.sourceLabel || "MetroList") + (periodLabel(p.period) ? `  ·  ${periodLabel(p.period)}` : "");
  const colW = portrait ? cv.maxW : 1000;
  const limit = portrait ? 1540 : 840;
  let L;
  for (let scale = 1; scale >= (p.noShrink ? 0.999 : 0.6); scale -= 0.04) {
    const hs = Math.round((portrait ? 112 : 78) * scale), ss = Math.round((portrait ? 60 : 44) * scale), us = Math.round((portrait ? 36 : 27) * scale);
    const dl = await wrap(dark, colW, { family: D(), weight: 800, size: hs });
    const al = await wrap(accent, colW, { family: D(), weight: 800, size: hs });
    const stl = await wrap(p.statement || "", portrait ? 800 : 900, { family: D(), weight: 500, size: ss });
    const sul = p.support ? await wrap(p.support, portrait ? 760 : 900, { family: B(), weight: 500, size: us }) : [];
    let y = cv.top + 4;
    const rule1 = y; y += 40;
    const hBase = y + hs * 0.82; y = hBase + (dl.length + al.length - 1) * hs * 1.14 + 28;
    const rule2 = y; y += 44;
    const stBase = y + ss * 0.8; y += stl.length * ss * 1.14 + 16;
    // A published review's rating (Nov 28, 2026): the stars are drawn as shapes, never as a font glyph (the render image has no font with one). 1 to 5 only.
    const nStars = Math.max(0, Math.min(5, Math.round(Number(p.stars) || 0)));
    const starR = Math.round(us * 0.95), starTop = y;
    if (nStars) y += starR * 2 + 18;
    const suBase = y + us * 0.85; y += sul.length * us * 1.45 + (sul.length ? 20 : 0);
    // points: stacked rows (9:16) or side-by-side columns (16:9)
    const ir = portrait ? 56 : 46, rowH = portrait ? 150 : 0;
    const capS = portrait ? 22 : 19, ttS = portrait ? 44 : 36;
    const colWp = portrait ? colW : Math.floor((colW + 150 - 40 * (pts.length - 1)) / pts.length);
    const items = [];
    for (const q of pts) {
      const tw = portrait ? colW - ir * 2 - 70 : colWp - ir * 2 - 50;
      const capL = await wrap(String(q.caption || "").toUpperCase(), tw, { family: B(), weight: 600, size: capS, spacing: 3 });
      if (capL.length > 3) throw new Error("renderExpertCard: a point caption is too long (max 3 lines)");
      items.push({ q, capL, tw });
    }
    if (pts.length) y += 24;
    const ptsTop = y;
    const ptsH = !pts.length ? 0 : portrait ? pts.length * rowH : ir * 2 + 10;
    y += ptsH;
    L = { fontLines: [...dl, ...al].map((t) => ({ t, size: hs, family: D(), weight: 800, maxW: colW })).concat(sul.map((t) => ({ t, size: us, family: B(), weight: 500, maxW: portrait ? 760 : 900 }))), headLines: dl.length + al.length, nStars, starR, starTop, hs, dl, al, stl, ss, sul, us, rule1, hBase, rule2, stBase, suBase, ir, rowH, capS, ttS, items, ptsTop, colWp, bottom: y };
    if (y <= limit) break;
  }
  let svg = "";
  L.items.forEach((it, i) => {
    const q = it.q, ir = L.ir;
    const x0 = portrait ? X : X + i * (L.colWp + 40);
    const y0 = portrait ? L.ptsTop + i * L.rowH : L.ptsTop;
    const cy = y0 + ir + 4;
    svg += pointIcon(q.icon || "check", x0 + ir, cy, ir, pal);
    const tx = x0 + ir * 2 + 38;
    const barH = L.ttS + 14 + it.capL.length * L.capS * 1.45;
    svg += `<rect x="${tx - 20}" y="${Math.round(cy - barH / 2)}" width="4" height="${Math.round(barH)}" fill="${pal.gold}"/>`;
    const top = cy - barH / 2;
    svg += T(tx, top + L.ttS * 0.84, q.title || "", { size: L.ttS, weight: 600, fill: pal.ink });
    it.capL.forEach((t, k) => { svg += T(tx, top + L.ttS + 10 + L.capS + k * L.capS * 1.45, t, { size: L.capS, weight: 600, family: B(), fill: pal.ink, spacing: 3, opacity: 0.9 }); });
  });
  const footY = portrait ? cv.h - 64 : cv.h - 46;
  const body = `<svg xmlns="http://www.w3.org/2000/svg" width="${cv.w}" height="${cv.h}">
  <defs>
    <linearGradient id="lt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
    <linearGradient id="ll" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${pal.scrimC}" stop-opacity="${pal.so(0.5)}"/><stop offset="1" stop-color="${pal.scrimC}" stop-opacity="0"/></linearGradient>
    <linearGradient id="lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.45"/></linearGradient>
  </defs>
  ${portrait ? `<rect x="0" y="0" width="${cv.w}" height="${Math.round(cv.h * 0.7)}" fill="url(#lt)"/>` : `<rect x="0" y="0" width="${Math.round(cv.w * 0.7)}" height="${cv.h}" fill="url(#ll)"/>`}
  <rect x="0" y="${cv.h - 260}" width="${cv.w}" height="260" fill="url(#lb)"/>
  <rect x="${X}" y="${L.rule1}" width="145" height="4" fill="${pal.gold}"/>
  ${[...L.dl.map((l) => ({ l, c: pal.ink })), ...L.al.map((l) => ({ l, c: pal.gold }))].map((r, i) => T(X - 4, L.hBase + i * L.hs * 1.14, r.l, { size: L.hs, weight: 800, fill: r.c })).join("\n  ")}
  <rect x="${X}" y="${L.rule2}" width="110" height="3" fill="${pal.ink}"/>
  ${L.stl.map((l, i) => T(X, L.stBase + i * L.ss * 1.14, l, { size: L.ss, weight: 500, fill: pal.ink })).join("\n  ")}
  ${Array.from({ length: L.nStars }, (_, i) => starPolygon(X + L.starR + i * (L.starR * 2 + 10), L.starTop + L.starR, L.starR, pal.gold)).join("\n  ")}
  ${L.sul.map((l, i) => T(X, L.suBase + i * L.us * 1.45, l, { size: L.us, weight: 500, family: B(), fill: pal.ink, opacity: 0.9 })).join("\n  ")}
  ${svg}
  ${p.hideFooter ? "" : T(X, footY, label.toUpperCase(), { size: portrait ? 24 : 20, weight: 500, family: B(), fill: "#FFFFFF", spacing: 5, opacity: 0.95 })}
</svg>`;
  return { svg: body, warnings: [], fits: L.bottom <= limit, textBottom: L.bottom, limit, fontLines: L.fontLines, headLines: L.headLines };
}
async function renderExpertCard(params, outPng, canvas = "portrait") {
  const cv = CANVAS[canvas] || CANVAS.portrait;
  const r = await expertSvg(params, cv);
  await sharp(Buffer.from(r.svg)).png().toFile(outPng);
  return { png: outPng, warnings: r.warnings, fits: r.fits, textBottom: r.textBottom, limit: r.limit };
}

/**
 * measureCard(kind, params, canvas) → { ok, fits, reason, headLines, bottom, limit, widest, maxW }   (Nov 28, 2026)
 * Measures the card at its APPROVED font size (no shrinking) with the real layout code: the wrapped lines, the vertical space (stars, label, source line and
 * headline together) and the width of every wrapped line against the safe margins. kind: "opening" | "expert" | "closing". The lip-sync headshot size is assumed
 * for opening and closing (the stricter limit), so a card that fits here fits with or without a talking clip.
 */
const MAX_HEAD_LINES = 4;
// The measurement needs only the frame's size, never its picture: a 1-pixel image stands in for the pose.
const PLACEHOLDER_PRESENTER = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
async function measureCore(kind, params, canvas) {
  const cv = CANVAS[canvas];
  if (!cv) throw new Error(`Unknown canvas "${canvas}"`);
  const p = { ...params, noShrink: true, noNotice: true, hideFooter: true, agent: params.agent || { name: "Agent" } };
  if (kind !== "expert") { p.bigHeadshot = true; if (params.presenter) p.presenterBuf = PLACEHOLDER_PRESENTER; }
  // The opening card sizes its whole stack to fit. Its words are approved at the size the card has with an ordinary one-line hook: a hook that would make the
  // card shrink below that size does not fit.
  let base = null;
  if (kind === "opening") { const b = await openingSvg({ ...p, noShrink: false, headline: "Ready", bigHeadshot: true }, cv); base = b.scale; p.noShrink = false; }
  const r = kind === "opening" ? await openingSvg(p, cv) : kind === "closing" ? await closingSvg(p, cv) : await expertSvg(p, cv);
  if (kind === "opening" && r.scale < base - 0.001) r.fits = false;
  let widest = 0, maxW = 0, wide = null;
  for (const l of r.fontLines || []) {
    const w = await measure(l.t, { family: l.family, weight: l.weight, size: l.size });
    if (w > widest) widest = w;
    if (w > l.maxW + 0.5 && !wide) { wide = l; maxW = l.maxW; }
  }
  const tooMany = (r.headLines || 0) > MAX_HEAD_LINES;
  const ok = r.fits && !wide && !tooMany;
  const reason = ok ? null : wide ? "a word is wider than the safe area" : tooMany ? `more than ${MAX_HEAD_LINES} lines` : "too tall for its area";
  return { ok, fits: r.fits, reason, headLines: r.headLines || 0, bottom: Math.round(r.textBottom), limit: Math.round(r.limit), widest: Math.round(widest), maxW: Math.round(maxW) };
}

// Agent Marketing cards draw in the picture-aware look (no brand font), so the measurement does too.
const measureCard = (kind, params, canvas = "portrait") => withBrandFont((pp) => measureCore(kind, pp, canvas))({ ...params, style: params.style || { ink: "#1D2023", accent: "#B08D3F" } });

// Public API ------------------------------------------------------------------
// params (opening): { market, kind?, headline, eyebrow?, period:{start,end}, noticeText?, brand?, agent:{name,brokerage}, headshotBuf? }
// params (closing): { headline:[darkPart, accentPart], support, tagline?, variant?, period, ... same agent/brand }
// params.layout: "headline_focus" (default) | "editorial_portrait" | "news_brief"; params.side ("left"|"right") places the portrait panel.
const { LAYOUTS, GEOM } = require("./agentMarketingLayouts")({ sharp, CANVAS, palette, onColor, measure, wrap, fitSize, T, dataUri, usableImage, circleHeadshot, noticeBar, needNotice, periodLabel, D, B, esc });
const LAYOUT_NAMES = ["headline_focus", ...Object.keys(LAYOUTS)];
function pickLayout(kind, params, cv, base) {
  const name = params.layout || "headline_focus";
  if (!LAYOUT_NAMES.includes(name)) throw new Error(`Unknown ${kind} layout "${name}" (known: ${LAYOUT_NAMES.join(", ")})`);
  return name === "headline_focus" ? base(params, cv) : LAYOUTS[name](kind, params, cv);
}
async function renderOpeningCard(params, outPng, canvas = "portrait") {
  const cv = CANVAS[canvas] || CANVAS.portrait;
  const r = await pickLayout("opening", params, cv, openingSvg);
  await sharp(Buffer.from(r.svg)).png().toFile(outPng);
  return { png: outPng, warnings: r.warnings, fits: r.fits, textBottom: r.textBottom, limit: r.limit, headshot: r.headshot || null, labelGap: r.labelGap, descender: r.descender, lockRegion: r.lockRegion, stackRight: r.stackRight };
}
async function renderClosingCard(params, outPng, canvas = "portrait") {
  const cv = CANVAS[canvas] || CANVAS.portrait;
  const r = await pickLayout("closing", params, cv, closingSvg);
  await sharp(Buffer.from(r.svg)).png().toFile(outPng);
  return { png: outPng, warnings: r.warnings, fits: r.fits, textBottom: r.textBottom, limit: r.limit, headshot: r.headshot || null, lockRegion: r.lockRegion };
}

module.exports = {
  measureCard, withBigHeadshot, HEADSHOT_GROWTH, applyDisclosure, applySourceCredit, creditGeometry, statText, renderOpeningCard: withBrandFont(renderOpeningCard), renderClosingCard: withBrandFont(renderClosingCard), renderStatCard: withBrandFont(renderStatCard), renderCompareCard: withBrandFont(renderCompareCard), renderExpertCard: withBrandFont(renderExpertCard), readableOn, contrast, metroListNotice, periodLabel, palette, onColor, CAPTION_BAND, PORTRAIT_ZONE, CANVAS, BRAND_FONTS, LAYOUT_NAMES, GEOM };
